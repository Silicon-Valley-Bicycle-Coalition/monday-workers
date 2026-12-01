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
// - GET/POST /:locale/portal/email-settings is the page itself: Member emails (mailchimp-sync's
//   Member Emails Off, through the MEMBER_EMAILS binding) and Newsletter (the same change-request
//   path as the Profile tab's email preference). The only portal routes an 'email' session
//   reaches; a full session may use them too. It names nobody and shows no address.
// - An 'email' session can only opt out. Its link never expires and travels with a forwarded
//   email, and today's unsubscribe link can do no more than unsubscribe; turning member emails or
//   the newsletter back on takes a sign-in (403, "To turn emails back on, sign in.").
// - Turning member emails off always saves (mailchimp-sync records it first, whatever its write
//   switch or Monday is doing). Turning them back on, and the newsletter, can answer "try later".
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
import type { WriteMode } from '../flags';
import { changeRequestsEnabled, configuredPrefFields } from '../config';
import { submitPreferences } from '../changeRequests/submitPreferences';
import type { SubmitDeps } from '../changeRequests/submitChangeRequest';
import { withPendingPreferences } from '../doors/info';
import { errorText } from '../logSafe';
import { isTokenShaped, stageSlug } from './memberEmails';
import { EMAIL_LINK_SCRIPT, emailLinkErrorView, emailLinkView, emailSettingsView, type EmailSettingsData, type EmailSettingsSaved } from './views';

// What these routes borrow from routes.ts, passed in so this file imports only types from it.
export interface EmailSettingsHelpers {
  getEmailSession(c: Context, deps: AppDeps): Promise<SessionInfo | null>;
  setSessionCookie(c: Context, sessionToken: string, deps: AppDeps, ttlHours?: number): void;
  // The raw session cookie, for the per-session rate-limit key.
  sessionToken(c: Context): string | undefined;
  signInRedirect(c: Context): Response;
  resolvePathLocale(c: Context): Locale;
  // The change-request store and queue for these people (routes.ts changeSinks).
  changeSinks(donorItemIds: string[], mode: WriteMode): Pick<SubmitDeps, 'store' | 'queue'>;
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

  // The newsletter choice, or 'unavailable' when it can't be shown or changed: change requests
  // off, the preference's column not configured, the portal's writes not on, or the person's
  // record unreadable. Reads the same effective state as the Profile tab (a choice saved a moment
  // ago shows at once, before Mailchimp and Monday catch up).
  const newsletterEnabled = (): boolean => changeRequestsEnabled(deps.config) && configuredPrefFields(deps.config).includes('emailOptOut');
  async function newsletterState(donorItemId: string, mode: WriteMode): Promise<EmailSettingsData['newsletter']> {
    if (!newsletterEnabled() || mode !== 'on') return 'unavailable';
    try {
      const [contact] = await withPendingPreferences([await deps.monday.getDonorContactInfo(donorItemId)], deps);
      if (contact === undefined || contact.emailOptOut === null) return 'unavailable';
      return contact.emailOptOut === true ? 'off' : 'on';
    } catch (err) {
      console.error(`member-portal email settings newsletter read failed for donor "${donorItemId}": ${errorText(err)}`);
      return 'unavailable';
    }
  }
  async function memberEmailsState(memberEmails: NonNullable<AppDeps['memberEmails']>, donorItemId: string): Promise<EmailSettingsData['memberEmails']> {
    try {
      return (await memberEmails.state(donorItemId)).off ? 'off' : 'on';
    } catch (err) {
      console.error(`member-portal email settings member-emails read failed for donor "${donorItemId}": ${errorText(err)}`);
      return 'unknown';
    }
  }
  const settingsPage = (c: Context, locale: Locale, data: EmailSettingsData, saved: EmailSettingsSaved = {}, status: 200 | 400 | 403 | 503 = 200) =>
    c.html(page(title(locale), emailSettingsView(data, locale, saved), locale, { authenticated: !data.limited }), status);

  app.get('/:locale/portal/email-settings', async (c) => {
    const memberEmails = deps.memberEmails;
    if (memberEmails === undefined) return c.notFound();
    const locale = helpers.resolvePathLocale(c);
    const session = await helpers.getEmailSession(c, deps);
    if (session === null) return helpers.signInRedirect(c);
    c.header('Cache-Control', NO_STORE);
    // A household (or an organization-only session) has the switch per person on the Profile tab.
    if (session.donorItemIds.length !== 1) return c.redirect(session.donorItemIds.length === 0 ? `/${locale}/portal` : `/${locale}/portal/info#email-settings`);
    const donorItemId = session.donorItemIds[0]!;
    const { mode } = await deps.writeGate();
    const [members, newsletter] = await Promise.all([memberEmailsState(memberEmails, donorItemId), newsletterState(donorItemId, mode)]);
    return settingsPage(c, locale, { donorItemId, memberEmails: members, newsletter, limited: session.scope === 'email' });
  });

  app.post('/:locale/portal/email-settings', async (c) => {
    const memberEmails = deps.memberEmails;
    if (memberEmails === undefined) return c.notFound();
    const locale = helpers.resolvePathLocale(c);
    const session = await helpers.getEmailSession(c, deps);
    if (session === null) return helpers.signInRedirect(c);
    c.header('Cache-Control', NO_STORE);
    const limited = session.scope === 'email';
    const rateLimited = () => c.html(page(t(locale, 'title.error') + ' — ' + t(locale, 'site.title'), errorView('error.rateLimited', locale), locale, { authenticated: !limited }), 429);

    // The preference forms' abuse budget (routes.ts): per IP and per session.
    if (!(await deps.ipLimiter.limit(`change:${clientIpKey(c.req.header('cf-connecting-ip'))}`)).success) return rateLimited();
    if (!(await deps.ipLimiter.limit(`change:s:${await sha256Hex(helpers.sessionToken(c) ?? '')}`)).success) return rateLimited();

    const body = await c.req.parseBody();
    const wantsJson = (c.req.header('Accept') ?? '').includes('application/json');
    const donorItemId = typeof body.donorItemId === 'string' ? body.donorItemId : '';
    if (!session.donorItemIds.includes(donorItemId)) {
      return wantsJson ? c.json({ error: 'invalid' }, 400) : c.html(page(title(locale), emailLinkErrorView('emailLink.failed', locale), locale, { authenticated: !limited }), 400);
    }
    const choice = (value: unknown): 'on' | 'off' | null => (value === 'on' || value === 'off' ? value : null);
    const wantMembers = choice(body.memberEmails);
    const wantNewsletter = choice(body.newsletter);

    // Member emails. Off is carried out at once, with no read first: mailchimp-sync saves the
    // opt-out before it touches Monday, and nothing here may delay that. On is read first, since
    // an email session may not turn it on, and a repeat would add a second timeline entry.
    const saved: EmailSettingsSaved = {};
    let members: EmailSettingsData['memberEmails'] | null = null;
    let membersResult: 'off' | 'on' | 'held' | 'sign-in' | undefined;
    if (wantMembers === 'off') {
      try {
        await memberEmails.turnOff(donorItemId, limited ? session.linkStage : null, limited ? 'link' : 'portal');
      } catch (err) {
        console.error(`member-portal email settings opt-out failed for donor "${donorItemId}": ${errorText(err)}`);
        return wantsJson ? c.json({ error: 'failed' }, 503) : c.html(page(title(locale), emailLinkErrorView('emailLink.failed', locale), locale, { authenticated: !limited }), 503);
      }
      membersResult = saved.memberEmails = members = 'off';
    } else if (wantMembers === 'on') {
      members = await memberEmailsState(memberEmails, donorItemId);
      if (members === 'on') {
        membersResult = 'on';
      } else if (limited) {
        // Also when the state is unknown: only a setting known to be on already is left alone.
        membersResult = 'sign-in';
        saved.signIn = true;
      } else {
        let result: 'on' | 'held';
        try {
          result = await memberEmails.turnOn(donorItemId);
        } catch (err) {
          console.error(`member-portal email settings opt-in failed for donor "${donorItemId}": ${errorText(err)}`);
          result = 'held';
        }
        membersResult = saved.memberEmails = result;
        if (result === 'on') members = 'on';
      }
    }
    if (membersResult !== undefined) {
      log(membersResult === 'held' || membersResult === 'sign-in' ? 'warn' : 'log', 'member-emails', { itemId: donorItemId, result: membersResult, changed: saved.memberEmails !== undefined, scope: session.scope });
    }

    // Newsletter: the Profile tab's email preference, and nothing else from the body. A failure
    // here (Monday down) is the newsletter's alone: the member-emails result above still stands.
    const { mode } = await deps.writeGate();
    let newsletterResult: string | undefined;
    if (wantNewsletter !== null) {
      if (!newsletterEnabled() || mode !== 'on') {
        newsletterResult = 'unavailable';
      } else if (wantNewsletter === 'on' && limited) {
        const current = await newsletterState(donorItemId, mode);
        if (current === 'off') saved.signIn = true;
        newsletterResult = current === 'on' ? 'noChanges' : current === 'off' ? 'sign-in' : 'unavailable';
      } else {
        try {
          const result = await submitPreferences(session.donorItemIds, { donorItemId, prefs: { emailOptOut: wantNewsletter === 'off' } }, {
            monday: deps.monday,
            ...helpers.changeSinks(session.donorItemIds, mode),
            dedupeWindowHours: deps.config.changeRequests.dedupeWindowHours,
            now: deps.now,
          });
          newsletterResult = result.kind;
          if (result.kind === 'submitted') saved.newsletter = true;
        } catch (err) {
          console.error(`member-portal email settings newsletter change failed for donor "${donorItemId}": ${errorText(err)}`);
          newsletterResult = 'unavailable';
        }
      }
    }

    // Anything not saved is not a success: the tab script shows "Saved" for any JSON 2xx, and
    // otherwise submits the form for real, so the page can say why.
    const status = saved.signIn === true ? 403 : newsletterResult === 'invalid' ? 400 : membersResult === 'held' || newsletterResult === 'unavailable' ? 503 : 200;
    if (wantsJson) {
      return c.json({ ...(membersResult === undefined ? {} : { memberEmails: membersResult }), ...(newsletterResult === undefined ? {} : { newsletter: newsletterResult }) }, status);
    }
    const [membersNow, newsletterNow] = await Promise.all([
      members ?? memberEmailsState(memberEmails, donorItemId),
      newsletterState(donorItemId, mode),
    ]);
    return settingsPage(c, locale, { donorItemId, memberEmails: membersNow, newsletter: newsletterNow, limited }, saved, status);
  });
}
