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
  // An email-link session asked to turn something back on: it can only opt out.
  signIn?: boolean;
}

// One row of the settings table: what the emails are, then On and Off. Same markup as the Profile
// tab's preferences (changeRequestViews.ts prefRow), so the tab script saves a change as it's made
// and shows its wheel and check in the last cell.
// `idSuffix` keeps the row header's id unique where a page has one row per person.
// `disabled` is 'all' (the setting can't be changed now), 'on' (an email-link session can't turn
// a switch back on) or false.
function settingRow(name: 'memberEmails' | 'newsletter', label: TranslationKey, help: TranslationKey, value: 'on' | 'off', disabled: 'all' | 'on' | false, locale: Locale, idSuffix = ''): string {
  const headerId = escapeHtml(`email-setting-${name}${idSuffix}`);
  const choice = (option: 'on' | 'off', key: TranslationKey) =>
    `<td><label><input type="radio" name="${name}" value="${option}" aria-describedby="${headerId}"${option === value ? ' checked' : ''}${disabled === 'all' || disabled === option ? ' disabled' : ''} /> ${escapeHtml(t(locale, key))}</label></td>`;
  return `<tr><th scope="row" id="${headerId}">${escapeHtml(t(locale, label))}<br /><span class="setting-help">${escapeHtml(t(locale, help))}</span></th>${choice('on', 'emailSettings.on')}${choice('off', 'emailSettings.off')}<td class="pref-status" aria-live="polite"></td></tr>`;
}

function unsubscribeForm(donorItemId: string, locale: Locale): string {
  return `<p>${escapeHtml(t(locale, 'emailSettings.stateUnknown'))}</p>
    <form class="email-unsubscribe-form" action="/${locale}/portal/email-settings" method="post">
      <input type="hidden" name="donorItemId" value="${escapeHtml(donorItemId)}" />
      <button type="submit" name="memberEmails" value="off">${escapeHtml(t(locale, 'emailSettings.unsubscribeButton'))}</button>
    </form>`;
}

// One person's Member emails switch for the Profile tab (changeRequestViews.ts), posting to the
// email-settings route. The newsletter isn't here: it is the tab's own Email preference.
// `lockOn`: an email-link session, which can't turn the emails back on.
export function memberEmailsForm(donorItemId: string, state: 'on' | 'off' | 'unknown', locale: Locale, lockOn = false): string {
  if (state === 'unknown') return unsubscribeForm(donorItemId, locale);
  return `<form class="prefs-form" action="/${locale}/portal/email-settings" method="post">
        <input type="hidden" name="donorItemId" value="${escapeHtml(donorItemId)}" />
        <table class="prefs-table" data-saving="${escapeHtml(t(locale, 'changeRequest.prefsSaving'))}" data-saved="${escapeHtml(t(locale, 'changeRequest.prefsSaved'))}">
          <tbody>${settingRow('memberEmails', 'emailSettings.memberEmailsLabel', 'emailSettings.memberEmailsHelp', state, lockOn && state === 'off' ? 'on' : false, locale, `-${donorItemId}`)}</tbody>
        </table>
        <button type="submit">${escapeHtml(t(locale, 'emailSettings.save'))}</button>
      </form>`;
}

// The page an email's unsubscribe link opens, and where the Profile tab's member-emails switch
// posts. It names nobody and shows no address: an email-link session proves only which person
// the email was for, and a forwarded email opens it too. For the same reason such a session can
// only opt out: a switch that is off has its On disabled, with a line saying to sign in.
export function emailSettingsView(data: EmailSettingsData, locale: Locale, saved: EmailSettingsSaved = {}): string {
  const action = `/${locale}/portal/email-settings`;
  const donorField = `<input type="hidden" name="donorItemId" value="${escapeHtml(data.donorItemId)}" />`;
  const status: string[] = [];
  if (saved.memberEmails === 'off') status.push(t(locale, 'emailSettings.savedOff'));
  if (saved.memberEmails === 'on') status.push(t(locale, 'emailSettings.savedOn'));
  if (saved.memberEmails === 'held') status.push(t(locale, 'emailSettings.savedHeld'));
  if (saved.newsletter === true) status.push(t(locale, 'emailSettings.newsletterSaved'));
  if (saved.signIn === true) status.push(t(locale, 'emailSettings.signInToTurnOn'));
  const newsletterValue = data.newsletter === 'off' ? 'off' : 'on';
  const newsletterLock = data.newsletter === 'unavailable' ? 'all' : data.limited && newsletterValue === 'off' ? 'on' : false;
  // Under the newsletter: why it can't be changed, or (signed in) that turning it back on is
  // confirmed by email.
  const newsletterNote = data.newsletter === 'unavailable' ? 'emailSettings.newsletterUnavailable' : data.limited ? null : 'changeRequest.prefEmailConfirmNote';
  const signInNote = data.limited && (data.memberEmails === 'off' || data.newsletter === 'off');
  const tableAttrs = `class="prefs-table" data-saving="${escapeHtml(t(locale, 'changeRequest.prefsSaving'))}" data-saved="${escapeHtml(t(locale, 'changeRequest.prefsSaved'))}"`;

  // One form per switch, so a change posts that switch alone: a tab left open can't re-send a
  // stale value for the other one. With the member-emails setting unreadable there is no switch
  // to show, but an opt-out saves whatever Monday is doing, so the one action someone came for
  // is still here (memberEmailsForm renders the Unsubscribe button).
  return `
    <h1>${escapeHtml(t(locale, 'emailSettings.heading'))}</h1>
    <p>${escapeHtml(t(locale, 'emailSettings.intro'))}</p>
    ${status.length === 0 ? '' : `<p class="email-settings-status" role="status">${status.map(escapeHtml).join(' ')}</p>`}
    ${memberEmailsForm(data.donorItemId, data.memberEmails, locale, data.limited)}
    <form class="prefs-form" action="${action}" method="post">
      ${donorField}
      <table ${tableAttrs}>
        <tbody>${settingRow('newsletter', 'emailSettings.newsletterLabel', 'emailSettings.newsletterHelp', newsletterValue, newsletterLock, locale)}</tbody>
      </table>
      ${newsletterNote === null ? '' : `<p class="prefs-note">${escapeHtml(t(locale, newsletterNote))}</p>`}
      <button type="submit">${escapeHtml(t(locale, 'emailSettings.save'))}</button>
    </form>
    ${signInNote ? `<p class="prefs-note">${escapeHtml(t(locale, 'emailSettings.signInToTurnOn'))}</p>` : ''}
    ${data.limited ? `<p><a href="/?next=${encodeURIComponent(`/${locale}/portal/info`)}">${escapeHtml(t(locale, 'emailSettings.signIn'))}</a></p>` : `<p><a href="/${locale}/portal/info">${escapeHtml(t(locale, 'letters.backToPortal'))}</a></p>`}
    <script src="${PORTAL_TABS_JS_ASSET.path}" defer></script>
  `;
}
