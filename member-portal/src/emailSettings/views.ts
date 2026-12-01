// Pages for the email-settings link in SVBC's member emails (routes.ts beside this file).
import { PORTAL_TABS_JS_ASSET } from '../assets/static';
import type { Locale } from '../i18n/locales';
import { t, type TranslationKey } from '../i18n/t';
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

export interface EmailSettingsData {
  donorItemId: string;
  // 'unknown': mailchimp-sync couldn't read the setting. Turning off still works then.
  memberEmails: 'on' | 'off' | 'unknown';
  // 'unavailable': the person's record didn't load, the preference isn't configured, or the
  // portal's writes aren't on, so the newsletter choice is shown but can't be changed.
  newsletter: 'on' | 'off' | 'unavailable';
  // An email-link session: no signed-in chrome, and a way to sign in properly.
  limited: boolean;
}

// What the POST just did, shown above the form.
export interface EmailSettingsSaved {
  memberEmails?: 'off' | 'on' | 'held';
  newsletter?: boolean;
}

// One row of the settings table: what the emails are, then On and Off. Same markup as the Profile
// tab's preferences (changeRequestViews.ts prefRow), so the tab script saves a change as it's made
// and shows its wheel and check in the last cell.
function settingRow(name: 'memberEmails' | 'newsletter', label: TranslationKey, help: TranslationKey, value: 'on' | 'off', disabled: boolean, locale: Locale): string {
  const headerId = `email-setting-${name}`;
  const choice = (option: 'on' | 'off', key: TranslationKey) =>
    `<td><label><input type="radio" name="${name}" value="${option}" aria-describedby="${headerId}"${option === value ? ' checked' : ''}${disabled ? ' disabled' : ''} /> ${escapeHtml(t(locale, key))}</label></td>`;
  return `<tr><th scope="row" id="${headerId}">${escapeHtml(t(locale, label))}<br /><span class="setting-help">${escapeHtml(t(locale, help))}</span></th>${choice('on', 'emailSettings.on')}${choice('off', 'emailSettings.off')}<td class="pref-status" aria-live="polite"></td></tr>`;
}

// The page an email's unsubscribe link opens, and where the Profile tab's member-emails switch
// posts. It names nobody and shows no address: an email-link session proves only which person
// the email was for, and a forwarded email opens it too.
export function emailSettingsView(data: EmailSettingsData, locale: Locale, saved: EmailSettingsSaved = {}): string {
  const action = `/${locale}/portal/email-settings`;
  const donorField = `<input type="hidden" name="donorItemId" value="${escapeHtml(data.donorItemId)}" />`;
  const status: string[] = [];
  if (saved.memberEmails === 'off') status.push(t(locale, 'emailSettings.savedOff'));
  if (saved.memberEmails === 'on') status.push(t(locale, 'emailSettings.savedOn'));
  if (saved.memberEmails === 'held') status.push(t(locale, 'emailSettings.savedHeld'));
  if (saved.newsletter === true) status.push(t(locale, 'emailSettings.newsletterSaved'));

  const rows: string[] = [];
  if (data.memberEmails !== 'unknown') {
    rows.push(settingRow('memberEmails', 'emailSettings.memberEmailsLabel', 'emailSettings.memberEmailsHelp', data.memberEmails, false, locale));
  }
  rows.push(settingRow('newsletter', 'emailSettings.newsletterLabel', 'emailSettings.newsletterHelp', data.newsletter === 'off' ? 'off' : 'on', data.newsletter === 'unavailable', locale));

  // The setting couldn't be read: no switch to show, but an opt-out saves whatever Monday is
  // doing, so the one action someone came for is still here. Its own form, outside .prefs-form,
  // whose submit button the tab script's stylesheet hides.
  const unsubscribe =
    data.memberEmails === 'unknown'
      ? `<p>${escapeHtml(t(locale, 'emailSettings.stateUnknown'))}</p>
    <form class="email-unsubscribe-form" action="${action}" method="post">
      ${donorField}
      <button type="submit" name="memberEmails" value="off">${escapeHtml(t(locale, 'emailSettings.unsubscribeButton'))}</button>
    </form>`
      : '';

  return `
    <h1>${escapeHtml(t(locale, 'emailSettings.heading'))}</h1>
    <p>${escapeHtml(t(locale, 'emailSettings.intro'))}</p>
    ${status.length === 0 ? '' : `<p class="email-settings-status" role="status">${status.map(escapeHtml).join(' ')}</p>`}
    ${unsubscribe}
    <form class="prefs-form" action="${action}" method="post">
      ${donorField}
      <table class="prefs-table" data-saving="${escapeHtml(t(locale, 'changeRequest.prefsSaving'))}" data-saved="${escapeHtml(t(locale, 'changeRequest.prefsSaved'))}">
        <tbody>${rows.join('')}</tbody>
      </table>
      <p class="prefs-note">${escapeHtml(t(locale, data.newsletter === 'unavailable' ? 'emailSettings.newsletterUnavailable' : 'changeRequest.prefEmailConfirmNote'))}</p>
      <button type="submit">${escapeHtml(t(locale, 'emailSettings.save'))}</button>
    </form>
    ${data.limited ? `<p><a href="/?next=${encodeURIComponent(`/${locale}/portal/info`)}">${escapeHtml(t(locale, 'emailSettings.signIn'))}</a></p>` : `<p><a href="/${locale}/portal/info">${escapeHtml(t(locale, 'letters.backToPortal'))}</a></p>`}
    <script src="${PORTAL_TABS_JS_ASSET.path}" defer></script>
  `;
}
