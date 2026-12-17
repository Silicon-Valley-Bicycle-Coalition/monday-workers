// The post-gift matching email. The copy here is what config.outreach.wordingApprovedOn approves:
// change a sentence and the approval is stale (README, "Post-gift email").
// Most sentences are word for word from the initial emails of the Double the Donation streams SVBC's
// staff already approved (Match Eligible for `known`, Identification in Progress for `ask`), as they
// stood on 2026-12-16. The steps, the deadline line, the buttons, "Tell us where you work" and the
// footer are this email's own, since it has none of DTD's links.
import type { OutreachConfig } from '../config';
import { escapeHtml } from '../email/escapeHtml';
import { renderEmailLayout } from '../email/layout';
import type { PromptVariant } from './employers';

export interface PromptEmailInput { variant: PromptVariant; firstName: string; amount: number; giftDate: string }
export interface PromptEmail { subject: string; html: string; text: string }

const ASK_SUBJECT = 'Could your gift go further with a company match?';
const ORGANIZATION = 'Silicon Valley Bicycle Coalition';
const SIGNER = ['Clarrissa Cabansagan', `${ORGANIZATION}, Executive Director`] as const;

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const longDate = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' });

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const paragraph = (html: string): string => `<p>${html}</p>`;
const button = (label: string, url: string): string =>
  `<p style="margin:24px 0;"><a href="${escapeHtml(url)}" style="display:inline-block; background:#FFC20E; color:#000000; padding:12px 20.8px; border-radius:300px; text-decoration:none; font-size:16px;">${escapeHtml(label)}</a></p>`;

/** Throws for an `ask` email while employerFormUrl is null: there is nowhere to send the donor. */
export function renderPromptEmail(input: PromptEmailInput, cfg: OutreachConfig): PromptEmail {
  const name = oneLine(input.firstName);
  const greeting = `Hi ${name === '' ? 'there' : name},`;
  const amount = money.format(input.amount);
  const date = longDate.format(new Date(`${input.giftDate}T00:00:00Z`));

  const html: string[] = [paragraph(escapeHtml(greeting))];
  const text: string[] = [greeting];
  let subject: string;
  let thanks: string;

  if (input.variant.kind === 'known') {
    const { employer } = input.variant;
    subject = `Can ${oneLine(employer.name)} match your gift?`;

    const grateful = "We're so thankful for your recent donation to our organization! Your generosity is already making a difference.";
    text.push(grateful);
    html.push(paragraph(escapeHtml(grateful)));

    const chance = 'You have a unique opportunity to make your gift go twice as far.';
    const offers = `Your employer, ${employer.name}, offers a matching gift program, meaning they'll match employee donations to organizations like ours!`;
    text.push(`${chance} ${offers}`);
    html.push(paragraph(`${escapeHtml(chance)} <strong>${escapeHtml(offers)}</strong>`));

    const ask = `Would you take 5 minutes to double the impact of your recent ${amount} gift at no extra cost to you?`;
    text.push(ask);
    html.push(paragraph(`<strong>${escapeHtml(ask)}</strong>`));

    // steps: 'benevity-off-platform', the only template so far.
    const steps = [
      `Sign in to ${employer.name}'s giving portal and choose to request a match for a donation made elsewhere.`,
      `Search for ${ORGANIZATION} (EIN ${cfg.ein}).`,
      `Enter ${amount}, dated ${date}, and attach this email or your receipt.`,
    ];
    text.push(steps.map((s, i) => `${i + 1}. ${s}`).join('\n'));
    html.push(`<ol>${steps.map((s) => `<li>${escapeHtml(s).replace(ORGANIZATION, `<strong>${ORGANIZATION}</strong>`)}</li>`).join('')}</ol>`);

    if (employer.deadlineNote !== null) {
      const deadline = `${employer.name} accepts requests ${employer.deadlineNote}.`;
      text.push(deadline);
      html.push(paragraph(escapeHtml(deadline)));
    }
    if (employer.requestUrl !== null) {
      text.push(`Request your match: ${employer.requestUrl}`);
      html.push(button('Request your match', employer.requestUrl));
    }
    thanks = 'Thank you again for your incredible support.';
  } else {
    if (cfg.employerFormUrl === null) throw new Error('renderPromptEmail: outreach.employerFormUrl is null');
    subject = ASK_SUBJECT;

    const opening = `We're so thankful for your recent donation to our organization! I am reaching out because you might have an opportunity to double the impact of your ${amount} gift without spending another cent.`;
    text.push(opening);
    html.push(paragraph(escapeHtml(opening)));

    const lead = "Many people don't realize that thousands of companies, large and small, will match donations made by their employees as an employee benefit.";
    const more = "It's extra money set aside specifically to be allocated to causes of your choosing! Even if you are retired, or if your spouse/partner is currently working, your gift could be eligible for a match.";
    text.push(`${lead} ${more}`);
    html.push(paragraph(`<strong>${escapeHtml(lead)}</strong> ${escapeHtml(more)}`));

    const look = 'Will you take a quick look to see if your gift can be doubled?';
    text.push(look);
    html.push(paragraph(`<strong>${escapeHtml(look)}</strong>`));

    const tell = "Tell us where you work, and we'll let you know if your company matches.";
    text.push(tell, `Tell us where you work: ${cfg.employerFormUrl}`);
    html.push(paragraph(escapeHtml(tell)), button('Tell us where you work', cfg.employerFormUrl));
    thanks = 'Thank you for everything you do. We truly appreciate your support!';
  }

  text.push(thanks, 'Gratefully,', SIGNER.join('\n'));
  html.push(paragraph(escapeHtml(thanks)), paragraph('Gratefully,'), paragraph(SIGNER.map(escapeHtml).join('<br>')));

  const why = `You're getting this because you gave to SVBC on ${date}. Reply to this email to stop matching-gift emails.`;
  text.push(`${why}\n${cfg.postalAddress}`);
  html.push(`<p class="em-muted" style="color:#666666; font-size:12px;">${escapeHtml(why)}<br>${escapeHtml(cfg.postalAddress)}</p>`);

  const body = renderEmailLayout({ bodyHtml: html.join('\n'), bodyText: text.join('\n\n'), logoUrl: cfg.logoUrl });
  return { subject, html: body.html, text: body.text };
}
