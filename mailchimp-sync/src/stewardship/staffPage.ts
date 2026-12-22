// The staff page for the stewardship emails, on the unsubscribe page's hostname:
//
// - GET /stewardship/emails: every email, who gets it and when (from the plan and config, so it
//   can't drift from what the Worker does), its subject, preview line and copy version, and links
//   to the preview and to its Markdown copy file (to read, or propose a change).
// - GET /stewardship/emails/<slug>: the email as a member sees it, filled with sample values.
//
// Nothing about any person is on either page: only the copy, which every recipient sees anyway,
// and the rules. Both are noindex. Timeline entries on People link here (sendEntryContent).
import { Hono, type Context } from 'hono';
import type { StewardshipConfig } from '../types';
import { STEWARDSHIP_COPY } from './copy';
import { preheaderText, renderStewardshipEmail as render, STAGE_SAMPLE_VALUES, type StewardshipCopy } from './emails';
import { RENEWAL_DAYS, WELCOME_DAYS } from './plan';
import { withoutTrailingSlashes } from './trimSlashes';

export const STAFF_PAGE_PATH = '/stewardship/emails';

export function previewUrl(baseUrl: string, slug: string): string {
  return `${withoutTrailingSlashes(baseUrl)}${STAFF_PAGE_PATH}/${slug}`;
}

// The values the previews are filled with (with STAGE_SAMPLE_VALUES over them); the same as
// scripts/build-stewardship-emails.mjs.
const SAMPLE = { firstName: 'Jordan', lastGiftAmount: '$50.00', memberUntil: 'Jan 15, 2027', unsubscribeUrl: '#unsubscribe' };

const LOGO = 'https://member.bikesiliconvalley.org/email/logo.png';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";

const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

// When each email goes, in words. Days count in SVBC's time zone.
export function whenSent(copy: Pick<StewardshipCopy, 'key'>, settings: StewardshipConfig): string {
  const months = settings.plan.renewalMonthsEarly;
  const before = (n: number): string => (n === 0 ? 'Member Until' : `${plural(n, 'month')} before Member Until`);
  const change = settings.plan.termChange;
  const reminderDate = change
    ? `${before(months)}, or ${before(Math.max(0, months - (change.previousTermMonths - change.termMonths)))} for a ${change.termMonths}-month membership, which a gift or shift on or after ${change.fromISO} gives`
    : before(months);
  switch (copy.key) {
    case 'welcomeDayAfter': return `${plural(WELCOME_DAYS[0], 'day')} after Member Since, to people whose Member Type is ${settings.plan.newMemberTypeValue}. If late, it can still go up to ${plural(settings.plan.welcomeMaxDaysLate, 'day')} after Member Since.`;
    case 'welcome3Weeks': return `${plural(WELCOME_DAYS[1], 'day')} after Member Since, only to people who got the first welcome email on time, and never more than ${plural(settings.plan.catchUpDays, 'day')} late.`;
    case 'renewal3Weeks': return `${plural(RENEWAL_DAYS[0], 'day')} before the reminder date (${reminderDate}).`;
    case 'renewal1Week': return `${plural(RENEWAL_DAYS[1], 'day')} before the reminder date (${reminderDate}).`;
    case 'renewalDayOf': return `On the reminder date (${reminderDate}).`;
    case 'lapsed': return `${plural(settings.plan.lapsedDaysAfter, 'day')} after Member Until, to people whose Membership Status is ${settings.plan.lapsedStatusValue}, who aren't ${settings.plan.lifetimeTierValue}, and who have no active recurring gift, once per membership term. If late, it can still go up to ${plural(settings.plan.lapsedMaxDaysAfter, 'day')} after Member Until. Only for a Member Until on or after ${settings.plan.catchUpFrom}.`;
  }
}

function rules(settings: StewardshipConfig): string[] {
  const p = settings.plan;
  return [
    'The Worker checks People once a day, at 7 a.m. Pacific (8 a.m. in summer), and sends each email at most once a cycle. After a missed day or a pause the next run catches up, but each person gets only the latest email due, never one they have already moved past, so nobody gets a burst.',
    'Nobody is emailed who has Member Emails Off or Do Not Solicit ticked, has no Personal Email, or has no gift on record (a volunteer membership).',
    `Nobody is emailed at an address that bounces (Personal Email consent “${p.undeliverableConsentValue}”). When one of these emails bounces, the person's timeline gets “Not delivered” with the reason, and emails to that address stop until Personal Email is corrected on People; then they resume by themselves. Someone who reports an email as spam gets no more.`,
    `Renewal reminders go only to people whose Membership Status is ${p.activeStatusValue}, who aren't ${p.lifetimeTierValue}, and who have no active recurring gift, and only on or before Member Until. A late 3-week or 1-week reminder waits for the next one when that is due within ${plural(p.renewalMinGapDays, 'day')}, so nobody gets two reminders a day or two apart. Renewing (Member Until moves on) clears the reminder or lapsed label for next year and adds “Renewed after a reminder” to the person's timeline.`,
    `Someone whose first welcome email fell due before ${p.catchUpFrom}, when catching up started, gets no welcome email. Unsubscribing stops these emails only; the newsletter is separate.`,
    `Sending is ${settings.send ? 'on' : 'off'}.`,
  ];
}

function indexPage(settings: StewardshipConfig): string {
  const cards = STEWARDSHIP_COPY.map((copy) => {
    const file = `${withoutTrailingSlashes(settings.copySourceUrl)}/${copy.slug}.md`;
    return `<section>
<h2>${esc(copy.sequence)}</h2>
<p class="when">${esc(whenSent(copy, settings))}</p>
<dl>
<dt>Subject</dt><dd>${esc(copy.subject)}</dd>
<dt>Preview line</dt><dd>${esc(preheaderText(copy, null))}</dd>
<dt>Link tracking</dt><dd><code>utm_campaign=${esc(copy.campaign)}</code></dd>
<dt>Copy version</dt><dd><code>${esc(copy.version)}</code></dd>
</dl>
<p><a href="${STAFF_PAGE_PATH}/${copy.slug}">See the email</a> · <a href="${esc(file)}">Read or change the words</a></p>
</section>`;
  }).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Member emails · Silicon Valley Bicycle Coalition</title>
<style>
body { margin: 0; background: #F0EBE8; color: #303030; font-family: ${FONT}; font-size: 16px; line-height: 1.5; }
.wrap { max-width: 720px; margin: 0 auto; padding: 24px 16px; }
header { background: #000000; padding: 24px; text-align: center; border-radius: 8px 8px 0 0; }
header img { display: block; margin: 0 auto; max-width: 235px; width: 100%; height: auto; }
main { background: #FFFFFF; padding: 32px 24px; border-radius: 0 0 8px 8px; }
h1 { margin: 0 0 16px; font-size: 24px; line-height: 1.3; font-weight: 500; }
h2 { margin: 0 0 8px; font-size: 18px; }
section { background: #F0EBE8; border-radius: 8px; padding: 20px 24px; margin: 0 0 16px; }
.when { margin: 0 0 12px; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 4px 16px; margin: 0 0 12px; }
dt { font-weight: 700; }
dd { margin: 0; }
a { color: #303030; text-underline-offset: 0.2em; }
a:focus-visible { outline: 3px solid #000000; outline-offset: 2px; }
ul { padding-left: 20px; margin: 0 0 24px; }
</style>
</head>
<body>
<div class="wrap">
<header><img src="${LOGO}" width="235" height="90" alt="Silicon Valley Bicycle Coalition"></header>
<main>
<h1>Member emails</h1>
<p>The welcome, renewal and lapsed emails SVBC sends to members, from ${esc(settings.email.fromName)} &lt;${esc(settings.email.from)}&gt;. Replies go to ${esc(settings.email.replyTo)}. Each one sent is on the person's timeline in Monday, with the copy version it was sent with.</p>
<h2>Who gets them</h2>
<ul>${rules(settings).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
${cards}
<p>To change an email, open “Read or change the words” and use the pencil icon to propose an edit; the developer reviews it, and it goes out from the next day's run. The previews use sample values (Jordan, $50.00, Jan 15, 2027; the lapsed email, Nov 20, 2026).</p>
</main>
</div>
</body>
</html>`;
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; img-src https://member.bikesiliconvalley.org https://images.bikesiliconvalley.org; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

export function createStaffPageApp(settings: StewardshipConfig): Hono {
  const app = new Hono();
  const respond = (c: Context, html: string, status: 200 | 404 = 200) => c.body(html, status, HEADERS);
  app.get(STAFF_PAGE_PATH, (c) => respond(c, indexPage(settings)));
  app.get(`${STAFF_PAGE_PATH}/:slug`, (c) => {
    const copy = STEWARDSHIP_COPY.find((s) => s.slug === c.req.param('slug'));
    if (copy === undefined) return respond(c, '<!doctype html><title>Not found</title><p>No such email.</p>', 404);
    return respond(c, render(STEWARDSHIP_COPY, copy.key, { ...SAMPLE, ...STAGE_SAMPLE_VALUES[copy.key] }).html);
  });
  return app;
}
