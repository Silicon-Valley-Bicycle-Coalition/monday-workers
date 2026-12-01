// The email-settings link in SVBC's member emails (mailchimp-sync builds it: stewardship
// emailSettingsUrl). Design: docs/superpowers/specs/2026-11-30-unsubscribe-link-portal-session-design.md.
//
// - GET /email-settings?t=<token>&e=<email slug>&lang=<locale> shows a form holding the token and
//   posts it. It never checks the token, opens a session or changes anything: mail scanners and
//   link previews fetch links.
// - POST /email-settings asks mailchimp-sync whose token it is, then opens an 'email'-scope
//   session for that one person: good for the email-settings page alone (routes.ts getSessionInfo
//   answers null for it everywhere else), because the token never expires and is in every email.
//   A browser already signed in to a full session covering the person keeps it instead.
// - The token rides in the query string, not the fragment as the sign-in link's does (GL#61), so
//   the page works without scripts; it opens email settings only.
// - Logs carry the item id, stage and outcome: never the token.
import type { Context, Hono } from 'hono';
import { clientIpKey } from '../clientIp';
import { sha256Base64, sha256Hex } from '../crypto/hash';
import { generateToken } from '../crypto/token';
import type { SessionInfo } from '../db/sessions';
import { detectLocale } from '../i18n/detectLocale';
import { isLocale, type Locale } from '../i18n/locales';
import { t } from '../i18n/t';
import type { AppDeps } from '../routes';
import { DEFAULT_CSP } from '../securityHeaders';
import { errorView, page } from '../views';
import { isTokenShaped, stageSlug } from './memberEmails';
import { EMAIL_LINK_SCRIPT, emailLinkErrorView, emailLinkView } from './views';

// What these routes borrow from routes.ts, passed in so this file imports only types from it.
export interface EmailSettingsHelpers {
  getEmailSession(c: Context, deps: AppDeps): Promise<SessionInfo | null>;
  setSessionCookie(c: Context, sessionToken: string, deps: AppDeps, ttlHours?: number): void;
}

const NO_STORE = 'private, no-store, max-age=0';

// Hashed once per isolate: the input is a constant.
let scriptHash: Promise<string> | null = null;
const emailLinkScriptHash = (): Promise<string> => (scriptHash ??= sha256Base64(EMAIL_LINK_SCRIPT).then((b64) => `sha256-${b64}`));

export function mountEmailSettings(app: Hono, deps: AppDeps, helpers: EmailSettingsHelpers): void {
  const log = (level: 'log' | 'warn' | 'error', outcome: string, extra: Record<string, unknown> = {}) =>
    console[level](JSON.stringify({ worker: 'member-portal', event: 'email-link', outcome, ...extra }));
  const title = (locale: Locale) => `${t(locale, 'title.emailSettings')} — ${t(locale, 'site.title')}`;
  const linkError = (c: Context, locale: Locale, key: 'emailLink.invalid' | 'emailLink.failed', status: 400 | 503) =>
    c.html(page(title(locale), emailLinkErrorView(key, locale), locale), status);
  const linkLocale = (c: Context, raw: unknown): { lang: Locale | null; locale: Locale } => {
    const lang = typeof raw === 'string' && isLocale(raw) ? raw : null;
    return { lang, locale: lang ?? detectLocale(c) };
  };

  app.get('/email-settings', async (c) => {
    if (deps.memberEmails === undefined) return c.notFound();
    const { lang, locale } = linkLocale(c, c.req.query('lang'));
    c.header('Cache-Control', NO_STORE);
    c.header('X-Robots-Tag', 'noindex');
    // This page's URL carries the token: no Referer cross-origin, while the page's own POST still
    // sends the Origin the CSRF check needs (as on /auth/callback).
    c.header('Referrer-Policy', 'same-origin');
    const token = c.req.query('t');
    // Not token-shaped: can't be valid, and nothing of it goes into a page.
    if (!isTokenShaped(token)) return linkError(c, locale, 'emailLink.invalid', 400);
    c.header('Content-Security-Policy', `${DEFAULT_CSP}; script-src '${await emailLinkScriptHash()}'`);
    // No footer language picker: this page's CSP blocks its inline handler (as on /auth/callback).
    return c.html(page(title(locale), emailLinkView(token, stageSlug(c.req.query('e')), lang, locale), locale, { languagePicker: false }));
  });

  // Covered by the app-wide CSRF check: a cross-site page can't swap a victim's session for one
  // of a token it holds.
  app.post('/email-settings', async (c) => {
    const memberEmails = deps.memberEmails;
    if (memberEmails === undefined) return c.notFound();
    const body = await c.req.parseBody();
    const { lang, locale } = linkLocale(c, body.lang);
    c.header('Cache-Control', NO_STORE);

    const limit = await deps.ipLimiter.limit(`email-link:${clientIpKey(c.req.header('cf-connecting-ip'))}`);
    if (!limit.success) return c.html(page(t(locale, 'title.error') + ' — ' + t(locale, 'site.title'), errorView('error.rateLimited', locale), locale), 429);

    const token = body.t;
    const stage = stageSlug(body.e);
    if (!isTokenShaped(token)) {
      log('warn', 'invalid-token');
      return linkError(c, locale, 'emailLink.invalid', 400);
    }
    let itemId: string | null;
    try {
      itemId = await memberEmails.verify(token);
    } catch (err) {
      log('error', 'verify-failed', { error: err instanceof Error ? err.name : 'UnknownError' });
      return linkError(c, locale, 'emailLink.failed', 503);
    }
    if (itemId === null) {
      log('warn', 'invalid-token');
      return linkError(c, locale, 'emailLink.invalid', 400);
    }

    // Already signed in, to a session that covers this person: keep it. Anything else in the
    // browser (another person's session, an older email session) is replaced, never merged.
    const current = await helpers.getEmailSession(c, deps);
    if (current !== null && current.scope === 'full' && current.donorItemIds.includes(itemId)) {
      log('log', 'kept-full-session', { itemId, stage });
      return c.redirect(`/${lang ?? locale}/portal/info#email-settings`, 303);
    }

    const ttlHours = deps.config.auth.emailSessionTtlHours;
    const sessionToken = generateToken();
    await deps.sessionStore.createSession({
      sessionHash: await sha256Hex(sessionToken),
      donorItemIds: [itemId],
      expiresAt: new Date(deps.now().getTime() + ttlHours * 3_600_000).toISOString(),
      // No address: the link proves which person, not which inbox, so the session shows none.
      emailHash: null,
      orgGrants: [],
      scope: 'email',
      linkStage: stage,
    });
    helpers.setSessionCookie(c, sessionToken, deps, ttlHours);
    log('log', 'email-session', { itemId, stage });
    return c.redirect(`/${lang ?? locale}/portal/email-settings`, 303);
  });
}
