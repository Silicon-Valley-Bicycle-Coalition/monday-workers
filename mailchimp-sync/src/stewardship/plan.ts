// The donor stewardship emails (docs/superpowers/specs/2026-11-29-stewardship-email-from-worker-design.md):
// two welcome emails, three renewal reminders and one after a membership lapses, sent by this
// Worker. Once a day this decides which 🔒 Stewardship Email label each person on People should
// now carry, and so which email is due.
//
// The label is also the state: it records the last email set for this person, so a stage is set
// once and never twice. A run looks back over a window of due dates (`from` through today; see
// windowFrom and docs/superpowers/specs/2026-11-30-stewardship-catch-up-and-lapsed-design.md) and
// sends only the latest stage due in it, so a run after a gap catches up with one email, not a
// burst. The lapsed email ignores the window: it is due from lapsedDaysAfter to lapsedMaxDaysAfter
// after Member Until. A renewal or lapsed label is cleared once the person renews, so next year's
// reminders start fresh.
//
// Pure: no I/O. Member Emails Off, Do Not Solicit and an address that bounces are checked here.
// Type imports only: a Node script imports this file under type stripping.
import { isPlausibleEmail } from '../email/plausibleEmail';
import { monthsShorter, type TermChange } from '../membershipTerm';
import type { StageKey } from './emails';

export interface StewardshipLabels {
  welcomeDayAfter: string;
  welcome3Weeks: string;
  renewal3Weeks: string;
  renewal1Week: string;
  renewalDayOf: string;
  lapsed: string;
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
  // YYYY-MM-DD or '' (also '' when columns.lastGiftDate isn't configured). Tells a new term from an
  // old one where Member Until can't (../membershipTerm.ts).
  lastGiftDate: string;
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
  // A normal day's window, in days before today, and welcome 2's window, which `from` never widens.
  catchUpDays: number;
  // Months to send the renewal reminders ahead of Member Until; 0 counts from Member Until itself.
  // A term that termChange made shorter is sent that many months less ahead.
  renewalMonthsEarly: number;
  // When memberships got shorter; null or absent = every term is the same length.
  termChange?: TermChange | null;
  // A late 3-week or 1-week reminder is held (nothing sent) when the next one falls due within this
  // many days of today; it goes on its own date instead. 0 holds nothing.
  renewalMinGapDays: number;
  // The window's first day, YYYY-MM-DD (windowFrom): a stage due from then through today may go.
  from: string;
  // How many days after Member Since welcome 1 may still go.
  welcomeMaxDaysLate: number;
  // `${itemId}:${memberSince}` of each person whose welcome 1 was claimed late: they get no welcome 2.
  lateWelcomes: ReadonlySet<string>;
  // Membership Status of someone whose membership ended; only they get the lapsed email.
  lapsedStatusValue: string;
  // Days after Member Until the lapsed email falls due, and the last day after it that it may go.
  lapsedDaysAfter: number;
  lapsedMaxDaysAfter: number;
  // The migration date, YYYY-MM-DD: the lapsed email goes only to people whose Member Until is on or
  // after it (David, 2026-11-30), so the launch reaches those who lapsed since the migration.
  catchUpFrom: string;
  // The consent label that means the address bounces (Mailchimp "cleaned"): nobody is emailed at one.
  undeliverableConsentValue: string;
}

// 'clear' blanks a renewal or lapsed label after a renewal; it sends nothing. A lapsed email is a
// 'renewal': it asks the person to renew and names Member Until.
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
  // The stage's due date, YYYY-MM-DD; '' for a clear.
  due: string;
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
  // Due an email but the Personal Email is not one usable address, so left out of `writes`.
  skippedBadAddress: number;
}

// Days before the reminder date (Member Until less renewalMonthsEarly, for the person's term) each renewal reminder goes,
// in sending order.
export const RENEWAL_DAYS = [21, 7, 0] as const;
// Days after Member Since each welcome email goes.
export const WELCOME_DAYS = [1, 21] as const;

const DAY_MS = 86_400_000;

// A real calendar date, YYYY-MM-DD (not 2026-02-30).
export function isDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === text;
}

// `date` (YYYY-MM-DD) plus `days` (negative for earlier). Throws on anything but a real date.
export function addDays(date: string, days: number): string {
  if (!isDate(date)) throw new Error(`stewardship: not a date: ${date}`);
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

// Copy of daysUntil in ../renewalDue/plan.ts, kept here so this file's imports stay type-only:
// whole days from `today` to `date`, NaN when either isn't YYYY-MM-DD.
function daysUntil(date: string, today: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return Number.NaN;
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
}

// The window's first day: the day after the last good run (`lastGoodDay`, the D1 cursor; null or not
// a date means no run yet, so `catchUpFrom` itself), but never later than today less catchUpDays, so
// a normal day looks back as far as it always did.
export function windowFrom(lastGoodDay: string | null, catchUpFrom: string, today: string, catchUpDays: number): string {
  const start = lastGoodDay !== null && isDate(lastGoodDay) ? addDays(lastGoodDay, 1) : catchUpFrom;
  const normal = addDays(today, -catchUpDays);
  return start < normal ? start : normal;
}

// `date` (YYYY-MM-DD) less `months`, on the last day of the month when that month is shorter.
function monthsBefore(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m - months, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 - months, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

const RENEWAL_KEYS = ['renewal3Weeks', 'renewal1Week', 'renewalDayOf'] as const;

function renewalStages(labels: StewardshipLabels): string[] {
  return RENEWAL_KEYS.map((k) => labels[k]);
}

function write(p: StewardshipPerson, label: string, kind: StewardshipKind, stage: StageKey, cycleKey: string, due: string): StewardshipWrite {
  return { itemId: p.itemId, email: p.email, label, kind, stage, cycleKey, due, firstName: p.firstName, lastGiftAmount: p.lastGiftAmount, memberUntil: p.memberUntil };
}

const inRange = (date: string, from: string, to: string): boolean => date >= from && date <= to;

function planRenewal(p: StewardshipPerson, o: StewardshipPlanOptions): StewardshipWrite | null {
  if (!isDate(p.memberUntil)) return null;
  const stages = renewalStages(o.labels);
  const current = stages.indexOf(p.label);
  const reminder = monthsBefore(p.memberUntil, Math.max(0, o.renewalMonthsEarly - monthsShorter(p.memberUntil, p.lastGiftDate, o.termChange)));
  // Renewed (the date moved past the first reminder): start the next cycle from a blank label.
  if ((current >= 0 || p.label === o.labels.lapsed) && daysUntil(reminder, o.today) > RENEWAL_DAYS[0]) {
    const renewedAfter: StageKey = current >= 0 ? RENEWAL_KEYS[current]! : 'lapsed';
    return { itemId: p.itemId, email: p.email, label: '', kind: 'clear', stage: null, cycleKey: '', due: '', firstName: p.firstName, lastGiftAmount: p.lastGiftAmount, memberUntil: '', renewedAfter };
  }
  if (p.email === '' || p.doNotSolicit || p.hasActiveRecurringGift) return null;
  if (p.membershipStatus !== o.activeStatusValue || p.membershipTier === o.lifetimeTierValue) return null;
  // Every reminder tells the person their membership is still active: none goes after Member Until.
  if (o.today > p.memberUntil) return null;
  // Only the latest stage due in the window, and only if it comes after the label: never backwards,
  // and each stage's lateness ends where the next one falls due.
  for (let s = RENEWAL_DAYS.length - 1; s >= 0; s -= 1) {
    const due = addDays(reminder, -RENEWAL_DAYS[s]!);
    if (!inRange(due, o.from, o.today)) continue;
    if (s <= current) return null;
    // No two reminders a day or two apart: a late one whose successor is only days away waits for
    // it. Day-of has no successor here; an on-time one is always 7 days from the next.
    if (s < RENEWAL_DAYS.length - 1 && due < addDays(o.today, -o.catchUpDays)) {
      const gap = daysUntil(addDays(reminder, -RENEWAL_DAYS[s + 1]!), o.today);
      if (gap > 0 && gap <= o.renewalMinGapDays) return null;
    }
    return write(p, stages[s]!, 'renewal', RENEWAL_KEYS[s]!, p.memberUntil, due);
  }
  return null;
}

// Unlike the other stages, not bounded by `from`: due from M + lapsedDaysAfter through
// M + lapsedMaxDaysAfter whatever the window (but never for a Member Until before catchUpFrom), and
// once a term (the label, and the ledger's cycleKey).
function planLapsed(p: StewardshipPerson, o: StewardshipPlanOptions): StewardshipWrite | null {
  if (p.membershipStatus !== o.lapsedStatusValue || p.label === o.labels.lapsed || !isDate(p.memberUntil)) return null;
  if (p.memberUntil < o.catchUpFrom) return null;
  if (p.email === '' || p.doNotSolicit || p.hasActiveRecurringGift || p.membershipTier === o.lifetimeTierValue) return null;
  const due = addDays(p.memberUntil, o.lapsedDaysAfter);
  if (!inRange(o.today, due, addDays(p.memberUntil, o.lapsedMaxDaysAfter))) return null;
  return write(p, o.labels.lapsed, 'renewal', 'lapsed', p.memberUntil, due);
}

function planWelcome(p: StewardshipPerson, o: StewardshipPlanOptions): StewardshipWrite | null {
  if (p.email === '' || p.doNotSolicit || p.memberType !== o.newMemberTypeValue) return null;
  if (!isDate(p.memberSince)) return null;
  if (p.label === '') {
    const due = addDays(p.memberSince, WELCOME_DAYS[0]);
    if (!inRange(due, o.from, o.today) || o.today > addDays(p.memberSince, o.welcomeMaxDaysLate)) return null;
    return write(p, o.labels.welcomeDayAfter, 'welcome', 'welcomeDayAfter', p.memberSince, due);
  }
  // The second only follows a first sent on time, within catchUpDays of its own date (never widened
  // by `from`): someone who joined before launch, or was welcomed late, gets no second.
  if (p.label === o.labels.welcomeDayAfter && !o.lateWelcomes.has(`${p.itemId}:${p.memberSince}`)) {
    const due = addDays(p.memberSince, WELCOME_DAYS[1]);
    if (inRange(due, addDays(o.today, -o.catchUpDays), o.today)) return write(p, o.labels.welcome3Weeks, 'welcome', 'welcome3Weeks', p.memberSince, due);
  }
  return null;
}

// The order sends go in when maxSendsPerRun can't take them all: on-time sends (due on or after
// today less catchUpDays) first, so a backlog can't push them late, then late ones by the soonest
// day they stop going (a renewal reminder at Member Until, the lapsed email lapsedMaxDaysAfter days
// after it, welcome 1 welcomeMaxDaysLate days after Member Since, any other on its due date). Clears
// count as on time. Stable otherwise; a sorted copy.
export function sendOrder(
  writes: readonly StewardshipWrite[],
  o: Pick<StewardshipPlanOptions, 'today' | 'catchUpDays' | 'welcomeMaxDaysLate' | 'lapsedMaxDaysAfter'>,
): StewardshipWrite[] {
  const normalFrom = addDays(o.today, -o.catchUpDays);
  const limit = (w: StewardshipWrite): string => {
    if (w.kind === 'clear' || w.due >= normalFrom) return '';
    if (w.stage === 'lapsed') return addDays(w.cycleKey, o.lapsedMaxDaysAfter);
    if (w.kind === 'renewal') return w.cycleKey;
    if (w.stage === 'welcomeDayAfter') return addDays(w.cycleKey, o.welcomeMaxDaysLate);
    return w.due;
  };
  return writes
    .map((w) => ({ w, key: limit(w) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ w }) => w);
}

// The `formatGiftAmount(text) !== ''` rule of ../consumer/mapDonor.ts, copied to keep this file's
// imports type-only; plan.test.ts holds the two in agreement. Unreadable text counts as no gift.
export function hasGiftAmount(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  const amount = Number(trimmed.replace(/[$,]/g, ''));
  return Number.isFinite(amount) && amount > 0;
}

// An opt-out is the person's, so it covers the address, not one People item: someone with two
// items on the same Personal Email who unsubscribes from one must not keep getting mail through
// the other. Returns the people with Member Emails Off set on every item that shares an address
// with one that has it. Addresses compare trimmed and lowercased; a blank address matches nothing.
export function spreadOptOutsByAddress(people: readonly StewardshipPerson[]): StewardshipPerson[] {
  const key = (p: StewardshipPerson) => p.email.trim().toLowerCase();
  const off = new Set(people.filter((p) => p.memberEmailsOff && key(p) !== '').map(key));
  if (off.size === 0) return [...people];
  return people.map((p) => (!p.memberEmailsOff && off.has(key(p)) ? { ...p, memberEmailsOff: true } : p));
}

export function planStewardship(people: readonly StewardshipPerson[], o: StewardshipPlanOptions): StewardshipPlan {
  const writes: StewardshipWrite[] = [];
  let skippedNoGift = 0;
  let skippedOptOut = 0;
  let skippedUndeliverable = 0;
  let skippedBadAddress = 0;
  for (const p of people) {
    // A Lapsed status is never Active, so at most one of renewal and lapsed applies.
    const planned = planRenewal(p, o) ?? planLapsed(p, o) ?? planWelcome(p, o);
    if (planned === null) continue;
    // A clear sends nothing, so it needs no gift and ignores Member Emails Off. Volunteering earns a
    // membership too, and every email thanks the person for a gift or asks them to renew one.
    if (planned.kind === 'clear') writes.push(planned);
    else if (!hasGiftAmount(p.lastGiftAmount)) skippedNoGift += 1;
    else if (p.memberEmailsOff) skippedOptOut += 1;
    else if (p.emailConsent === o.undeliverableConsentValue) skippedUndeliverable += 1;
    // Not one deliverable address (two addresses in the cell, a name, a stray space): never
    // handed to the email service.
    else if (!isPlausibleEmail(p.email)) skippedBadAddress += 1;
    else writes.push(planned);
  }
  return { writes, skippedNoGift, skippedOptOut, skippedUndeliverable, skippedBadAddress };
}
