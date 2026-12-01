// Pages for the email-settings link in SVBC's member emails (routes.ts beside this file).
import type { Locale } from '../i18n/locales';
import { t } from '../i18n/t';
import { escapeHtml } from '../views';

// GET /email-settings' one script: drops the token from the address bar and history, then posts
// the form, so the person lands on their settings without a second click. Unlike the sign-in
// link's page (views.ts CONFIRM_LOGIN_SCRIPT) this one may submit by itself: the token isn't
// single-use, and a mail scanner that runs it only gets a session in its own cookie jar; nothing
// is changed until someone uses the settings page. Served under a CSP pinning this text by hash.
export const EMAIL_LINK_SCRIPT = `(function () {
  history.replaceState(null, '', location.pathname);
  document.getElementById('email-link').submit();
})();`;

// `token` is token-shaped and `stage` a slug (memberEmails.ts), so neither can carry markup; they
// are escaped all the same. Without scripts the person presses the button.
export function emailLinkView(token: string, stage: string | null, lang: Locale | null, locale: Locale): string {
  const stageField = stage === null ? '' : `\n      <input type="hidden" name="e" value="${escapeHtml(stage)}" />`;
  const langField = lang === null ? '' : `\n      <input type="hidden" name="lang" value="${escapeHtml(lang)}" />`;
  return `
    <h1>${escapeHtml(t(locale, 'emailLink.heading'))}</h1>
    <p>${escapeHtml(t(locale, 'emailLink.body'))}</p>
    <form id="email-link" action="/email-settings" method="post">
      <input type="hidden" name="t" value="${escapeHtml(token)}" />${stageField}${langField}
      <button type="submit">${escapeHtml(t(locale, 'emailLink.continue'))}</button>
    </form>
    <script>${EMAIL_LINK_SCRIPT}</script>
  `;
}

// A link that isn't valid ('emailLink.invalid') or couldn't be checked ('emailLink.failed'). No
// "request a new link" as on the sign-in error page: the fix is replying to the email.
export function emailLinkErrorView(messageKey: 'emailLink.invalid' | 'emailLink.failed', locale: Locale): string {
  return `
    <h1>${escapeHtml(t(locale, 'error.heading'))}</h1>
    <p>${escapeHtml(t(locale, messageKey))}</p>
  `;
}
