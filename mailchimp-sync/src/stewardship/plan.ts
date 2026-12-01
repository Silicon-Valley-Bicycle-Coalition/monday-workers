// The donor stewardship emails (docs/superpowers/specs/2026-11-29-stewardship-email-from-worker-design.md):
// two welcome emails and three renewal reminders, sent by this Worker. Once a day this decides which
// 🔒 Stewardship Email label each person on People should now carry, and so which email is due.
//
// The label is also the state: it records the last email set for this person, so a stage is set
// once and a missed day is caught up (within catchUpDays) without sending anything twice. A renewal
// label is cleared once the person renews, so next year's reminders start fresh.
//
// Pure: no I/O. Member Emails Off, Do Not Solicit and an address that bounces are checked here.
import { formatGiftAmount } from '../consumer/mapDonor';
import { daysUntil } from '../renewalDue/plan';
import type { StageKey } from './emails';

export interface StewardshipLabels {
  welcomeDayAfter: string;
  welcome3Weeks: string;
  renewal3Weeks: string;
  renewal1Week: string;
  renewalDayOf: string;
}

export interface StewardshipPerson {
  itemId: string;
  email: string;
  firstName: string; // '' when blank
  // The Member Emails Off checkbox: stops every welcome and renewal email.
  memberEmailsOff: boolean;
  // The Stewardship Email label now ('' when blank).
  label: string;
  membershipStatus: string;
  membershipTier: string;
  memberType: string;
  memberSince: string; // YYYY-MM-DD or ''
  memberUntil: string; // YYYY-MM-DD or ''
  hasActiveRecurringGift: boolean;
  doNotSolicit: boolean;
  // The number column's text, '' when blank.
  lastGiftAmount: string;
  // The Mailchimp consent label of the email column ('' when blank), kept by the consent sync.
  emailConsent: string;
}

export interface StewardshipPlanOptions {
  // Today in SVBC's time zone, YYYY-MM-DD.
  today: string;
  labels: StewardshipLabels;
  activeStatusValue: string;
  lifetimeTierValue: string;
  newMemberTypeValue: string;
  // How many days late a stage may still be set, after a failed or skipped run.
  catchUpDays: number;
  // Months to send the renewal reminders ahead of Member Until; 0 counts from Member Until itself.
  renewalMonthsEarly: number;
  // The consent label that means the address bounces (Mailchimp "cleaned"): nobody is emailed at one.
  undeliverableConsentValue: string;
}

// 'clear' blanks a renewal label after a renewal; it enrolls nothing.
export type StewardshipKind = 'welcome' | 'renewal' | 'clear';

export interface StewardshipWrite {
  itemId: string;
  email: string;
  label: string;
  kind: StewardshipKind;
  // Which email; null for a clear.
  stage: StageKey | null;
  // Member Since for a welcome, Member Until for a renewal; '' for a clear. With itemId and stage,
  // the key that keeps an email from going twice.
  cycleKey: string;
  // Raw column text from People, formatted for display where the email is rendered.
  firstName: string;
  lastGiftAmount: string;
  memberUntil: string; // '' for a clear
  // A clear only: the reminder the person last got before renewing (their label until now).
  renewedAfter?: StageKey;
}

export interface StewardshipPlan {
  writes: StewardshipWrite[];
  // People due a welcome or renewal email but left out because no gift is on record.
  skippedNoGift: number;
  // People due a welcome or renewal email but left out because Member Emails Off is ticked.
  skippedOptOut: number;
  // People due a welcome or renewal email but left out because their address bounces.
  skippedUndeliverable: number;
}

// Days before the reminder date (Member Until less renewalMonthsEarly) each renewal reminder goes,
// in sending order.
export const RENEWAL_DAYS = [21, 7, 0] as const;
// Days after Member Since each welcome email goes.
export const WELCOME_DAYS = [1, 21] as const;

// `date` (YYYY-MM-DD) less `months`, on the last day of the month when that month is shorter.
// Anything else passes through, for daysUntil to reject.
function monthsBefore(date: string, months: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - months, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 - months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

const RENEWAL_KEYS = ['renewal3Weeks', 'renewal1Week', 'renewalDayOf'] as const;

function renewalStages(labels: StewardshipLabels): string[] {
  return RENEWAL_KEYS.map((k) => labels[k]);
}

function write(p: StewardshipPerson, label: string, kind: StewardshipKind, stage: StageKey, cycleKey: string): StewardshipWrite {
  return { itemId: p.itemId, email: p.email, label, kind, stage, cycleKey, firstName: p.firstName, lastGiftAmount: p.lastGiftAmount, memberUntil: p.memberUntil };
}

function planRenewal(p: StewardshipPerson, o: StewardshipPlanOptions): StewardshipWrite | null {
  const stages = renewalStages(o.labels);
  const current = stages.indexOf(p.label);
  const days = daysUntil(monthsBefore(p.memberUntil, o.renewalMonthsEarly), o.today);
  if (Number.isNaN(days)) return null;
  // Renewed (the date moved past the first reminder): start the next cycle from a blank label.
  if (current >= 0 && days > RENEWAL_DAYS[0]) {
    return { itemId: p.itemId, email: p.email, label: '', kind: 'clear', stage: null, cycleKey: '', firstName: p.firstName, lastGiftAmount: p.lastGiftAmount, memberUntil: '', renewedAfter: RENEWAL_KEYS[current]! };
  }
  if (p.email === '' || p.doNotSolicit || p.hasActiveRecurringGift) return null;
  if (p.membershipStatus !== o.activeStatusValue || p.membershipTier === o.lifetimeTierValue) return null;
  for (let s = 0; s < RENEWAL_DAYS.length; s += 1) {
    const due = RENEWAL_DAYS[s]!;
    if (days <= due && days >= Math.max(0, due - o.catchUpDays)) {
      return s > current ? write(p, stages[s]!, 'renewal', RENEWAL_KEYS[s]!, p.memberUntil) : null;
    }
  }
  return null;
}

function planWelcome(p: StewardshipPerson, o: StewardshipPlanOptions): StewardshipWrite | null {
  if (p.email === '' || p.doNotSolicit || p.memberType !== o.newMemberTypeValue) return null;
  const since = -daysUntil(p.memberSince, o.today);
  if (Number.isNaN(since)) return null;
  const inWindow = (due: number) => since >= due && since <= due + o.catchUpDays;
  if (p.label === '' && inWindow(WELCOME_DAYS[0])) return write(p, o.labels.welcomeDayAfter, 'welcome', 'welcomeDayAfter', p.memberSince);
  // The second only follows the first: someone who joined before launch gets neither.
  if (p.label === o.labels.welcomeDayAfter && inWindow(WELCOME_DAYS[1])) return write(p, o.labels.welcome3Weeks, 'welcome', 'welcome3Weeks', p.memberSince);
  return null;
}

// Volunteering earns a membership too, and every email thanks the person for a gift or asks them to
// renew one. Unreadable text counts as no gift.
function hasGift(p: StewardshipPerson): boolean {
  return formatGiftAmount(p.lastGiftAmount) !== '';
}

export function planStewardship(people: readonly StewardshipPerson[], o: StewardshipPlanOptions): StewardshipPlan {
  const writes: StewardshipWrite[] = [];
  let skippedNoGift = 0;
  let skippedOptOut = 0;
  let skippedUndeliverable = 0;
  for (const p of people) {
    const planned = planRenewal(p, o) ?? planWelcome(p, o);
    if (planned === null) continue;
    // A clear sends nothing, so it needs no gift and ignores Member Emails Off.
    if (planned.kind === 'clear') writes.push(planned);
    else if (!hasGift(p)) skippedNoGift += 1;
    else if (p.memberEmailsOff) skippedOptOut += 1;
    else if (p.emailConsent === o.undeliverableConsentValue) skippedUndeliverable += 1;
    else writes.push(planned);
  }
  return { writes, skippedNoGift, skippedOptOut, skippedUndeliverable };
}
