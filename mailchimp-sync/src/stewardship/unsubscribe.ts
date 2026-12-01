// The public member-emails unsubscribe page that every stewardship email links to (footer link and
// List-Unsubscribe header). It ticks Member Emails Off on the person's People item.
//
// - The link carries a token, `<item id>.<HMAC-SHA256 of the id, base64url>`, signed with
//   STEWARDSHIP_UNSUBSCRIBE_SECRET. A forged or altered token changes nothing (400).
// - GET only shows a confirm form: mail scanners and link previews fetch links, so a GET never
//   unsubscribes. The form, and a mail app's RFC 8058 one-click POST (body
//   `List-Unsubscribe=One-Click`), POST to the same path; the token comes from the query or the form.
// - Saved first: a POST records the opt-out in D1 (db/stewardshipUnsubscribes.ts) and only then
//   tries Monday. Once the row exists the person is unsubscribed: a mail provider's one-click POST
//   is not obliged to retry, so a hold or a failed Monday write never turns into an error page. The
//   daily run ticks Member Emails Off for rows still open, and treats them as opted out meanwhile.
// - Write switch: `hold`/`unknown` save the row and leave Monday to the daily run; `on` and `off`
//   both tick the box at once, so an opt-out is never dropped because sending is off.
// - `e=<slug>` on the link names the email it came from, for the timeline entry. It isn't signed:
//   it only labels the record, and an unknown value is ignored.
// - No secret configured: every request is a 503 (fails closed).
// - Logs carry the item id, stage and outcome only, never the token or an address.
import { Hono, type Context } from 'hono';
import type { WriteMode } from '../flags';
import { STEWARDSHIP_STAGES, type StageKey } from './emails';

export const UNSUBSCRIBE_PATH = '/stewardship/unsubscribe';

// Version-tagged so a future change of what is signed can't be confused with this one.
const SIGNED_PREFIX = 'stewardship-unsubscribe:v1:';
const ITEM_ID = /^[0-9]{1,20}$/;
// 32 HMAC bytes in unpadded base64url.
const TOKEN = /^([0-9]{1,20})\.([A-Za-z0-9_-]{43})$/;

async function mac(secret: string, itemId: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${SIGNED_PREFIX}${itemId}`)));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function unsubscribeToken(secret: string, itemId: string): Promise<string> {
  if (secret === '') throw new Error('stewardship unsubscribe: the signing secret is empty');
  if (!ITEM_ID.test(itemId)) throw new Error('stewardship unsubscribe: can only sign a Monday item id');
  return `${itemId}.${await mac(secret, itemId)}`;
}

// The item id the token was issued for, or null for anything else. The macs are compared over
// their full, fixed length with an XOR fold, so timing says nothing about where they differ.
export async function verifyUnsubscribeToken(secret: string, token: string): Promise<string | null> {
  if (secret === '') return null;
  const match = TOKEN.exec(token);
  if (match === null) return null;
  const itemId = match[1]!;
  const presented = match[2]!;
  const expected = await mac(secret, itemId);
  let diff = presented.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0 ? itemId : null;
}

// `stage` names the email the link is in (its slug goes in `e`), for the record only.
export function unsubscribeUrl(baseUrl: string, token: string, stage?: StageKey): string {
  const slug = stage === undefined ? undefined : STEWARDSHIP_STAGES.find((s) => s.key === stage)?.slug;
  return `${baseUrl.replace(/\/+$/, '')}${UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}${slug === undefined ? '' : `&e=${slug}`}`;
}

// The stage a link's `e` names; null for none or anything unknown.
export function stageFromSlug(slug: string | undefined): StageKey | null {
  return STEWARDSHIP_STAGES.find((s) => s.slug === slug)?.key ?? null;
}

export interface UnsubscribeDeps {
  // STEWARDSHIP_UNSUBSCRIBE_SECRET; unset or empty fails closed.
  secret: string | undefined;
  setMemberEmailsOff(itemId: string): Promise<void>;
  // D1: save the opt-out (before Monday is tried), then mark it applied once the box is ticked.
  recordUnsubscribe(itemId: string, stage: StageKey | null): Promise<void>;
  markApplied(itemId: string): Promise<void>;
  // Read once per POST.
  writeMode: () => Promise<WriteMode>;
  environment?: string;
}

const LOGO = 'https://member.bikesiliconvalley.org/email/logo.png';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif";

const COPY = {
  confirmHeading: 'Unsubscribe from member emails',
  confirmText: "You'll stop getting SVBC's membership emails, like welcome notes and renewal reminders. The newsletter isn't affected.",
  button: 'Unsubscribe',
  doneHeading: "You're unsubscribed",
  doneText: "You won't get member emails from SVBC. You'll still get the newsletter if you're subscribed.",
  invalidHeading: 'Link not valid',
  invalidText: "This unsubscribe link isn't valid. Reply to the email and we'll take you off the list.",
  failedHeading: 'Not unsubscribed yet',
  failedText: 'Something went wrong. Please try again in a few minutes.',
};

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Standalone, in the design-system look of the stewardship emails: sand wrap, black header band
// with the email logo, white card, #303030 text, gold pill button. System fonts, no scripts.
function page(heading: string, text: string, form = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>${heading} · Silicon Valley Bicycle Coalition</title>
<style>
body { margin: 0; background: #F0EBE8; color: #303030; font-family: ${FONT}; font-size: 16px; line-height: 1.5; }
.wrap { padding: 24px 16px; }
.card { max-width: 560px; margin: 0 auto; background: #FFFFFF; border-radius: 8px; overflow: hidden; }
.head { background: #000000; padding: 24px; text-align: center; }
.head img { display: block; margin: 0 auto; max-width: 235px; width: 100%; height: auto; }
.body { padding: 32px 24px; }
h1 { margin: 0 0 16px; font-size: 24px; line-height: 1.3; font-weight: 500; }
p { margin: 0 0 24px; }
button { background: #FFC20E; color: #000000; border: 0; border-radius: 300px; padding: 16px 24px; font: inherit; cursor: pointer; }
button:focus-visible { outline: 3px solid #000000; outline-offset: 2px; }
</style>
</head>
<body>
<div class="wrap"><main class="card">
<div class="head"><img src="${LOGO}" width="235" height="90" alt="Silicon Valley Bicycle Coalition"></div>
<div class="body"><h1>${heading}</h1><p>${text}</p>${form}</div>
</main></div>
</body>
</html>`;
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; img-src https://member.bikesiliconvalley.org; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

type Status = 200 | 400 | 503;
const respond = (c: Context, status: Status, html: string) => c.body(html, status, HEADERS);

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'UnknownError');

export function createUnsubscribeApp(deps: UnsubscribeDeps): Hono {
  const app = new Hono();
  const log = (level: 'log' | 'warn' | 'error', outcome: string, extra: Record<string, unknown> = {}) =>
    console[level](JSON.stringify({ worker: 'mailchimp-sync', event: 'stewardship-unsubscribe', environment: deps.environment, outcome, ...extra }));

  const failed = (c: Context) => respond(c, 503, page(COPY.failedHeading, COPY.failedText));
  const invalid = (c: Context) => respond(c, 400, page(COPY.invalidHeading, COPY.invalidText));
  const missingSecret = (c: Context) => {
    console.error('mailchimp-sync stewardship unsubscribe: STEWARDSHIP_UNSUBSCRIBE_SECRET is not set; refusing the request');
    return failed(c);
  };

  app.get(UNSUBSCRIBE_PATH, async (c) => {
    const secret = deps.secret;
    if (secret === undefined || secret === '') return missingSecret(c);
    const token = c.req.query('t') ?? '';
    const itemId = await verifyUnsubscribeToken(secret, token);
    if (itemId === null) {
      log('warn', 'invalid-token', { method: 'GET' });
      return invalid(c);
    }
    // The token goes in the form body, not the action URL, so the POST doesn't repeat it in a URL.
    const form = `<form method="post" action="${UNSUBSCRIBE_PATH}"><input type="hidden" name="t" value="${escapeHtml(token)}"><button type="submit">${COPY.button}</button></form>`;
    return respond(c, 200, page(COPY.confirmHeading, COPY.confirmText, form));
  });

  app.post(UNSUBSCRIBE_PATH, async (c) => {
    const secret = deps.secret;
    if (secret === undefined || secret === '') return missingSecret(c);
    let token = c.req.query('t');
    if (token === undefined) {
      try {
        const body = await c.req.parseBody();
        token = typeof body.t === 'string' ? body.t : undefined;
      } catch {
        token = undefined;
      }
    }
    const itemId = await verifyUnsubscribeToken(secret, token ?? '');
    if (itemId === null) {
      log('warn', 'invalid-token', { method: 'POST' });
      return invalid(c);
    }
    const stage = stageFromSlug(c.req.query('e'));
    try {
      await deps.recordUnsubscribe(itemId, stage);
    } catch (err) {
      // Nothing saved: the one case the person must try again.
      log('error', 'record-failed', { itemId, stage, error: errName(err) });
      return failed(c);
    }
    const done = () => respond(c, 200, page(COPY.doneHeading, COPY.doneText));
    const mode = await deps.writeMode();
    if (mode === 'hold' || mode === 'unknown') {
      log('warn', 'saved-held', { itemId, stage, mode });
      return done();
    }
    try {
      await deps.setMemberEmailsOff(itemId);
    } catch (err) {
      log('warn', 'saved-write-deferred', { itemId, stage, mode, error: errName(err) });
      return done();
    }
    // A failure here only means the daily run ticks the box again (harmless) before logging it.
    await deps.markApplied(itemId).catch((err: unknown) => log('warn', 'mark-applied-failed', { itemId, error: errName(err) }));
    log('log', 'unsubscribed', { itemId, stage, mode });
    return done();
  });

  return app;
}
