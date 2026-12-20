// The membership activity rule, in Monday terms — spec 2026-10-09 "The rule, in Monday terms".
// Everything here is pure: the consumer feeds it the owner's gifts (from the ledger), their
// volunteer check-ins (from D1), the config and today's date, and writes back only what
// changed. Keep it that way; the idempotency argument depends on this module having no I/O.
import type { MembershipConfig, OwnerMembershipColumns, TermChange } from '../types';
import type { VolunteerActivityRow } from '../db/volunteerActivity';

export type Tier = 'member' | 'lifetime';
export type TermType = 'new' | 'continuing' | 'lapsedRenewal' | 'lifetime';
export type MemberType = 'new' | 'continuing' | 'lapsedRenewal';
export type ActivityKind = 'gift' | 'migrated-term' | 'volunteer';

export interface MembershipActivity { id: string; kind: ActivityKind; dateISO: string; lifetime: boolean }

export interface MembershipGift {
  id: string;
  dateISO: string;            // '' when unknown
  amountCents: number;
  status: string;
  giftType: string | null;
  termStart: string | null;   // migrated Term Start; null = not read, '' = read, blank
}

export interface Run { start: string; end: string; activities: number }

export interface OwnerMembershipState {
  since: string | null;
  currentTermStart: string | null;
  until: string | null;        // null for Lifetime
  tier: Tier | null;
  lapseCount: number;
  lastLapsed: string | null;
  memberType: MemberType | null;
}

export interface GiftTerm { start: string; end: string | null; type: TermType }

export interface DerivedMembership {
  state: OwnerMembershipState | null;   // null = no qualifying activity at all; leave the board alone
  terms: Map<string, GiftTerm>;         // post-fromISO gift item id -> its stamp
}

export interface BoardMembership {
  statusLabel: string | null; tierLabel: string | null; since: string | null; until: string | null;
  currentTermStart: string | null; memberTypeLabel: string | null; lapseCount: number | null; lastLapsed: string | null;
  name?: string;   // the owner item's name, for the Membership Terms board
  contact?: PersonContact;   // read only when the Membership Terms board is configured
}

export interface PersonContact { firstName: string; lastName: string; personalEmail: string; householdEmail: string }

const pad = (n: number): string => String(n).padStart(2, '0');

// Calendar month arithmetic on a plain ISO date. Day overflow rolls forward into the 1st of
// the next month, which for Feb 29 matches Salesforce's old OneYearFromClose formula.
export function addMonths(iso: string, months: number): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number) as [number, number, number];
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const month = (total % 12) + 1;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (d <= daysInMonth) return `${year}-${pad(month)}-${pad(d)}`;
  const next = new Date(Date.UTC(year, month, 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-01`;
}

// How long one activity's term lasts. A bare number is one term for every date (the rule before
// the 12-month change, and what the tests pass). With a termChange, an activity dated on or after
// termChange.fromISO gets termChange.termMonths, and an earlier one keeps termMonths, so no end
// date that was already earned moves earlier (spec "The Volunteer's Journey", automation 6).
export type TermRule = number | { termMonths: number; termChange?: TermChange | null };

export function termMonthsOn(rule: TermRule, dateISO: string): number {
  if (typeof rule === 'number') return rule;
  const change = rule.termChange;
  return change != null && dateISO.slice(0, 10) >= change.fromISO ? change.termMonths : rule.termMonths;
}

// The date one activity's term reaches.
export const reachOf = (rule: TermRule, dateISO: string): string => addMonths(dateISO, termMonthsOn(rule, dateISO));

const laterOf = (a: string, b: string): string => (a > b ? a : b);

const isISODate = (s: string): boolean => /^\d{4}-\d{2}-\d{2}/.test(s);

// "Given at least $1": Received, Gift Type in the list, amount at/over the floor, dated.
// No date gate — a qualifying gift counts whenever it happened; fromISO only decides stamping.
export function isQualifyingGift(g: MembershipGift, config: MembershipConfig, receivedStatusLabel: string): boolean {
  return g.status === receivedStatusLabel
    && g.giftType !== null && config.eligibleGiftTypes.includes(g.giftType)
    && g.amountCents >= config.minAmountCents
    && isISODate(g.dateISO);
}

const KIND_ORDER: Record<ActivityKind, number> = { gift: 0, 'migrated-term': 1, volunteer: 2 };
const byDateKindId = (a: MembershipActivity, b: MembershipActivity): number =>
  a.dateISO < b.dateISO ? -1 : a.dateISO > b.dateISO ? 1
  : KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function activitiesFor(
  gifts: MembershipGift[], volunteers: VolunteerActivityRow[], config: MembershipConfig, receivedStatusLabel: string,
): MembershipActivity[] {
  const out: MembershipActivity[] = [];
  for (const g of gifts) {
    if (isQualifyingGift(g, config, receivedStatusLabel)) {
      // Lifetime only from a gift on/after fromISO: pre-cutover large gifts were already judged
      // by the old process, and their outcome is the migrated Tier the board keeps (mergeWithBoard).
      const dateISO = g.dateISO.slice(0, 10);
      out.push({ id: g.id, kind: 'gift', dateISO, lifetime: g.amountCents >= config.lifetimeThresholdCents && dateISO >= config.fromISO });
    } else if (isISODate(g.dateISO) && g.dateISO.slice(0, 10) < config.fromISO && g.termStart !== null && isISODate(g.termStart)) {
      // Migrated history is trusted as stamped: comps and $0 membership terms were memberships.
      out.push({ id: g.id, kind: 'migrated-term', dateISO: g.termStart.slice(0, 10), lifetime: false });
    }
  }
  for (const v of volunteers) {
    if (v.qualifies && v.activityDateISO !== null && isISODate(v.activityDateISO)) {
      out.push({ id: v.registrationItemId, kind: 'volunteer', dateISO: v.activityDateISO.slice(0, 10), lifetime: false });
    }
  }
  return out.sort(byDateKindId);
}

// Each activity reaches its term ahead (termMonthsOn); one dated on or before the current run's
// end extends it, one dated after starts the next run. A run's end never moves earlier: a 12-month
// activity just after the change can reach less far than a 13-month one just before it.
// Input must already be sorted.
export function buildRuns(activities: MembershipActivity[], rule: TermRule): Run[] {
  const runs: Run[] = [];
  for (const a of activities) {
    const current = runs.at(-1);
    if (current !== undefined && a.dateISO <= current.end) {
      current.end = laterOf(current.end, reachOf(rule, a.dateISO));
      current.activities += 1;
    } else {
      runs.push({ start: a.dateISO, end: reachOf(rule, a.dateISO), activities: 1 });
    }
  }
  return runs;
}

// Continuing from the anniversary of the current run's start — and only if the run was
// re-qualified before then (its end is past the anniversary). Without the second condition a
// one-activity run would read Continuing on the single day it is past its anniversary and still
// Active (Until = anniversary). Otherwise New or Lapsed renewal by whether an earlier run exists.
// The anniversary is the run's start plus the term of the activity that started it.
export function memberTypeFor(run: Run, lapseCount: number, todayISO: string, rule: TermRule): MemberType {
  const anniversary = reachOf(rule, run.start);
  if (todayISO >= anniversary && run.end > anniversary) return 'continuing';
  return lapseCount === 0 ? 'new' : 'lapsedRenewal';
}

export function deriveMembership(
  gifts: MembershipGift[], volunteers: VolunteerActivityRow[], config: MembershipConfig, receivedStatusLabel: string, todayISO: string,
): DerivedMembership {
  const activities = activitiesFor(gifts, volunteers, config, receivedStatusLabel);
  const terms = new Map<string, GiftTerm>();
  if (activities.length === 0) return { state: null, terms };

  // Walk once: build runs and, for each post-fromISO gift, note whether it opened a run.
  const runs: Run[] = [];
  let lifetime = false;
  for (const a of activities) {
    const current = runs.at(-1);
    const opensRun = current === undefined || a.dateISO > current.end;
    const reach = reachOf(config, a.dateISO);
    if (opensRun) runs.push({ start: a.dateISO, end: reach, activities: 1 });
    else { current!.end = laterOf(current!.end, reach); current!.activities += 1; }

    if (a.kind === 'gift' && a.dateISO >= config.fromISO && !lifetime) {
      if (a.lifetime) terms.set(a.id, { start: a.dateISO, end: null, type: 'lifetime' });
      else {
        const type: TermType = opensRun ? (runs.length === 1 ? 'new' : 'lapsedRenewal') : 'continuing';
        terms.set(a.id, { start: a.dateISO, end: reach, type });
      }
    }
    if (a.lifetime) lifetime = true;
  }

  const current = runs.at(-1)!;
  const lapseCount = runs.length - 1;
  return {
    state: {
      since: runs[0]!.start,
      currentTermStart: current.start,
      until: lifetime ? null : current.end,
      tier: lifetime ? 'lifetime' : 'member',
      lapseCount,
      lastLapsed: lapseCount > 0 ? runs[lapseCount - 1]!.end : null,
      memberType: memberTypeFor(current, lapseCount, todayISO, config),
    },
    terms,
  };
}

const minDate = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : a < b ? a : b);
const maxDate = (a: string | null, b: string | null): string | null => (a === null ? b : b === null ? a : a > b ? a : b);

// Since only ever earlier, Until only ever later, Tier never down; the rest are derived facts
// the board does not get a vote on (spec "Merge with the board").
export function mergeWithBoard(
  derived: OwnerMembershipState, board: { since: string | null; until: string | null; tier: Tier | null },
): OwnerMembershipState {
  const tier: Tier | null = derived.tier === 'lifetime' || board.tier === 'lifetime' ? 'lifetime' : derived.tier ?? board.tier;
  return {
    ...derived,
    since: minDate(derived.since, board.since),
    until: tier === 'lifetime' ? null : maxDate(derived.until, board.until),
    tier,
  };
}

export type MembershipStatus = 'active' | 'lapsed' | 'pending';

export function statusFor(state: OwnerMembershipState, todayISO: string): 'active' | 'lapsed' {
  if (state.tier === 'lifetime') return 'active';
  return state.until !== null && state.until >= todayISO ? 'active' : 'lapsed';
}

export function tierFromLabel(label: string | null, config: MembershipConfig): Tier | null {
  if (label === null || label === '') return null;
  return label === config.tierLabels.lifetime ? 'lifetime' : 'member';
}

const dateCol = (iso: string | null): unknown => (iso === null ? null : { date: iso });

// Pending (Volunteer's Journey spec, automation 6): a person with a volunteer sign-up still to come
// who is not a current member. Only ever replaces Lapsed (someone who was a member and is coming
// back); an Active or Lifetime member keeps Active. Off when statusLabels.pending is not set.
export function withPending(status: 'active' | 'lapsed', hasPendingSignUp: boolean, config: MembershipConfig): MembershipStatus {
  return status === 'lapsed' && hasPendingSignUp && config.statusLabels.pending !== undefined ? 'pending' : status;
}

// Status for someone with no qualifying activity at all, whose other membership columns the
// recompute never writes (they are People's own, from Salesforce or staff). Returns the Status
// value to write, or undefined to leave it: Pending over a blank or Lapsed Status while they have a
// sign-up still to come; cleared back to blank when the sign-up ends without a shift (the date
// passed, or it was canceled), because Pending is only ever written here. Active is never touched.
export function noActivityStatusValue(
  hasPendingSignUp: boolean, boardStatusLabel: string | null, config: MembershipConfig,
): { label: string } | null | undefined {
  const pending = config.statusLabels.pending;
  if (pending === undefined) return undefined;
  if (hasPendingSignUp) {
    return boardStatusLabel === null || boardStatusLabel === config.statusLabels.lapsed ? { label: pending } : undefined;
  }
  return boardStatusLabel === pending ? null : undefined;
}

export function membershipColumnValues(
  merged: OwnerMembershipState, status: MembershipStatus, board: BoardMembership,
  columns: OwnerMembershipColumns, config: MembershipConfig,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const statusLabel = config.statusLabels[status] ?? config.statusLabels.lapsed;
  if (statusLabel !== board.statusLabel) out[columns.status] = { label: statusLabel };
  if (merged.tier !== null && config.tierLabels[merged.tier] !== board.tierLabel) out[columns.tier] = { label: config.tierLabels[merged.tier] };
  if (merged.since !== board.since) out[columns.since] = dateCol(merged.since);
  if (merged.until !== board.until) out[columns.until] = dateCol(merged.until);
  if (merged.currentTermStart !== board.currentTermStart) out[columns.currentTermStart] = dateCol(merged.currentTermStart);
  if (merged.memberType !== null && config.typeLabels[merged.memberType] !== board.memberTypeLabel) {
    out[columns.memberType] = { label: config.typeLabels[merged.memberType] };
  }
  if (merged.lapseCount !== board.lapseCount) out[columns.lapseCount] = String(merged.lapseCount);
  if (merged.lastLapsed !== board.lastLapsed) out[columns.lastLapsed] = dateCol(merged.lastLapsed);
  return out;
}

export function termColumnValues(
  term: GiftTerm | undefined,
  current: { termStart: string | null; termEnd: string | null; membershipType: string | null },
  columns: { termStart: string; termEnd: string; membershipType: string },
  config: MembershipConfig,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (term === undefined) return out;
  if (term.start !== current.termStart) out[columns.termStart] = dateCol(term.start);
  if (term.end !== current.termEnd) out[columns.termEnd] = dateCol(term.end);
  const typeLabel = config.typeLabels[term.type];
  if (typeLabel !== current.membershipType) out[columns.membershipType] = typeLabel;
  return out;
}

// Every run, kept (plan "Membership on any date"): what membership_runs and the Membership Terms
// board hold. end null = Lifetime.
// fromPeople: the person has no qualifying activity, so the run is People's own dates.
export type RunKind = 'new' | 'lapsedRenewal' | 'lifetime' | 'fromPeople';
export interface MembershipRun { start: string; end: string | null; kind: RunKind; activities: number }

// The derived runs, folded with the People board the way the owner columns are (mergeWithBoard),
// so the last run always agrees with People:
// - A Member Since earlier than any activity is history the ledger doesn't hold (a Salesforce
//   membership paid as a non-qualifying gift type, say). It counts as one activity on that date:
//   one term, joined to the first run only if it reaches it.
// - A Member Until later than the last run's end extends that run (Until only ever moves later).
// - Lifetime never ends, and later runs fold into it. It starts at the run holding the lifetime
//   gift. When only the board knows the person is Lifetime (Salesforce or staff granted it, so the
//   date is unknown), it starts at the last run that began on or before the cutover (fromISO):
//   Salesforce's Lifetime members were Lifetime at the cutover, whatever their gifts since. Both
//   can apply (a migrated Lifetime who gives $1,000 again); the earlier start wins, because the
//   board can't tell whether Salesforce made them Lifetime first. Checked against the Nov 16, 2026
//   board election list: this rule gives the same 1,682 people.
// Pure; [] when there is no qualifying activity.
export function runsWithBoard(
  activities: MembershipActivity[], rule: TermRule, cutoverISO: string, merged: OwnerMembershipState,
): MembershipRun[] {
  if (activities.length === 0) return [];
  const boardSince = merged.since !== null && merged.since < activities[0]!.dateISO ? merged.since : null;
  const withSince: MembershipActivity[] = boardSince === null ? activities
    : [{ id: 'board-since', kind: 'migrated-term', dateISO: boardSince, lifetime: false }, ...activities];
  const runs: MembershipRun[] = buildRuns(withSince, rule)
    .map((r, i) => ({ start: r.start, end: r.end, kind: i === 0 ? 'new' : 'lapsedRenewal', activities: r.activities }));
  if (boardSince !== null) runs[0]!.activities -= 1;

  if (merged.tier === 'lifetime') {
    const giftAt = activities.find((a) => a.lifetime)?.dateISO;
    const atGift = giftAt === undefined ? -1 : runs.findIndex((r) => r.start <= giftAt && giftAt <= r.end!);
    let atCutover = -1;
    for (let j = 0; j < runs.length; j++) if (runs[j]!.start <= cutoverISO) atCutover = j;
    const i = atCutover >= 0 && (atGift < 0 || atCutover < atGift) ? atCutover : atGift >= 0 ? atGift : runs.length - 1;
    const folded = runs.splice(i + 1);
    const run = runs[i]!;
    run.end = null;
    run.kind = 'lifetime';
    run.activities += folded.reduce((n, r) => n + r.activities, 0);
  } else {
    const last = runs.at(-1)!;
    if (merged.until !== null && merged.until > last.end!) last.end = merged.until;
  }
  return runs;
}

// A Lifetime member whose Member Since is empty was a member on every date (the fallback rule the
// Nov 16, 2026 list used), so their run starts before any date staff will ask about.
export const LIFETIME_UNKNOWN_START = '1900-01-01';

// The one run of a person with no qualifying activity (plan "Membership on any date", board-only
// way): People's Member Since to Member Until, or Since onward for Lifetime. Without it these
// people (135 of the 1,682 on Nov 16, 2026) are members only by People's dates, which a Terms board
// filter can't see. No run when the dates don't make a period: a non-Lifetime person needs both
// dates, in order. Pure.
export function runsFromPeople(board: { since: string | null; until: string | null; tier: Tier | null }): MembershipRun[] {
  if (board.tier === 'lifetime') {
    return [{ start: board.since ?? LIFETIME_UNKNOWN_START, end: null, kind: 'fromPeople', activities: 0 }];
  }
  if (board.since === null || board.until === null || board.until < board.since) return [];
  return [{ start: board.since, end: board.until, kind: 'fromPeople', activities: 0 }];
}
