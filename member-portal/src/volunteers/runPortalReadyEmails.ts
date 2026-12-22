import type { MondayClient } from '../monday/client';
import type { PortalReadySendStore } from '../db/portalReadySends';
import type { PortalReadyEmailSender } from '../email/types';
import type { Config } from '../types';
import { runDisposition, type WriteMode } from '../flags';
import { PENDING_STATUS } from '../home/homeState';
import { localeFromMondayLabel, DEFAULT_LOCALE } from '../i18n/locales';
import { isPlausibleEmail } from '../email/plausibleEmail';
import { errorText } from '../logSafe';

// "Your Portal is ready" (Volunteer's Journey plan PR 5, spec automation 3). donation-rollups sets
// Membership Status = Pending on a person's first volunteer sign-up (no qualifying activity yet);
// this daily run emails each Pending person once, pointing them to the portal's Volunteering tab.
// A lapsed member who signs up again is Pending too, and gets it once if they never had it.
//
// Once per person, ever: the portal_ready_sends row (migration 0012) is claimed before the send.
// A person with any row is never emailed again, whatever their status does later.
export type RunPortalReadyResult =
  | { kind: 'skipped'; reason: 'unconfigured' | 'write-switch' }
  // A Monday failure reading the Pending list. Reported, never thrown: tomorrow's run retries.
  | { kind: 'error'; message: string }
  | {
      kind: 'ran';
      // dry-run: the write switch is off, so nothing was sent or recorded.
      dryRun: boolean;
      pending: number; // People with Membership Status = Pending
      alreadyHandled: number; // had a row already
      sent: number; // emailed this run (in a dry run: would be emailed)
      skipped: number; // no usable address, or opted out of email
      failed: number; // send or read failed; retried tomorrow
      deferred: number; // over maxPerRun; next run
    };

// Personal Email Consent labels that mean "send nothing": the person unsubscribed, or Mailchimp
// cleaned the address after it bounced.
export const NO_EMAIL_CONSENT_LABELS: readonly string[] = ['Unsubscribed', 'Cleaned'];

export interface RunPortalReadyDeps {
  monday: Pick<MondayClient, 'findPeopleIdsByMembershipStatus' | 'getDonorContactInfo'>;
  store: PortalReadySendStore;
  emailSender: PortalReadyEmailSender;
  config: Pick<Config, 'portalReadyEmail' | 'auth'>;
  now: () => Date;
  mode: WriteMode;
}

export async function runPortalReadyEmails(deps: RunPortalReadyDeps): Promise<RunPortalReadyResult> {
  const settings = deps.config.portalReadyEmail;
  if (settings === undefined || deps.monday.findPeopleIdsByMembershipStatus === undefined) {
    return { kind: 'skipped', reason: 'unconfigured' };
  }
  const disposition = runDisposition(deps.mode);
  if (disposition === 'skip') {
    return { kind: 'skipped', reason: 'write-switch' };
  }
  const dryRun = disposition === 'dry-run';

  let pendingIds: string[];
  let handled: Set<string>;
  try {
    pendingIds = await deps.monday.findPeopleIdsByMembershipStatus(PENDING_STATUS);
    handled = await deps.store.listPersonItemIds();
  } catch (err) {
    const message = errorText(err);
    console.error(`member-portal portal-ready: run failed (retried tomorrow): ${message}`);
    return { kind: 'error', message };
  }

  const todo = pendingIds.filter((id) => !handled.has(id));
  const batch = todo.slice(0, settings.maxPerRun);
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  // Sequential on purpose: one contact read per person, kept gentle on Monday's API budget.
  for (const personItemId of batch) {
    try {
      const outcome = await sendOne(personItemId, deps, dryRun);
      if (outcome === 'sent') sent++;
      else if (outcome === 'skipped') skipped++;
    } catch (err) {
      failed++;
      console.error(`member-portal portal-ready: person "${personItemId}" failed (retried tomorrow): ${errorText(err)}`);
    }
  }

  return {
    kind: 'ran',
    dryRun,
    pending: pendingIds.length,
    alreadyHandled: pendingIds.length - todo.length,
    sent,
    skipped,
    failed,
    deferred: todo.length - batch.length,
  };
}

async function sendOne(personItemId: string, deps: RunPortalReadyDeps, dryRun: boolean): Promise<'sent' | 'skipped' | 'raced'> {
  const contact = await deps.monday.getDonorContactInfo(personItemId);
  const recipient = contact.email.trim();
  // Personal Email Consent is the newsletter status, so blank or "Not in Mailchimp" (most new
  // volunteers) still gets this welcome. Only someone who unsubscribed, or whose address bounced
  // (Cleaned), is skipped. No address means nobody to send to. None of these is transient, so a
  // skipped row stops the daily retry. The address is never logged.
  const skip = !isPlausibleEmail(recipient) || NO_EMAIL_CONSENT_LABELS.includes(contact.emailConsentLabel ?? '');
  if (dryRun) return skip ? 'skipped' : 'sent';

  const nowISO = deps.now().toISOString();
  if (!(await deps.store.claim(personItemId, nowISO))) {
    return 'raced'; // another run got there first
  }
  if (skip) {
    await deps.store.markSkipped(personItemId, nowISO);
    return 'skipped';
  }

  const locale = localeFromMondayLabel(contact.preferredLanguage) ?? DEFAULT_LOCALE;
  try {
    await deps.emailSender.sendPortalReadyEmail({
      to: recipient,
      name: contact.name,
      portalUrl: `${deps.config.auth.portalBaseUrl}/${locale}/portal/volunteering`,
      locale,
    });
  } catch (sendErr) {
    // Nothing went out, so hand the person back for tomorrow. A failed release leaves the row
    // 'sending', which blocks a resend: the safe side.
    try {
      await deps.store.release(personItemId);
    } catch (releaseErr) {
      console.error(`member-portal portal-ready: person "${personItemId}" send failed and the claim stays: ${errorText(releaseErr)}`);
    }
    throw sendErr;
  }
  try {
    await deps.store.markSent(personItemId, deps.now().toISOString());
  } catch (err) {
    // The email is out and the 'sending' row already blocks a resend.
    console.error(`member-portal portal-ready: person "${personItemId}" was emailed but not marked sent: ${errorText(err)}`);
  }
  return 'sent';
}
