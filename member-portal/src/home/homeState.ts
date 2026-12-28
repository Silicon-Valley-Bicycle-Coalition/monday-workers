// Which "state" a member's home page is in. Pure: no I/O, no Monday or D1 imports. Dates are
// YYYY-MM-DD calendar dates, compared as such (never as local-time instants), and "today" is the
// America/Los_Angeles calendar date.

export interface HomeConfig {
  newMemberDays: number;
  renewalWarningDays: number;
  // MM-DD: the last day (inclusive) a tax letter outranks every other state.
  taxLetterUntil: string;
  // Show Pending (signed up to volunteer, no Completed shift yet) as its own state. Off: a Pending
  // person with no tier reads as never a member, as before.
  pendingState?: boolean;
  // Badge each tab with activity in the last this-many days (recentActivity.ts). Unset = no badges.
  recentActivityDays?: number;
}

export interface LetterSummary {
  year: number;
  // Acknowledged gifts only (LetterData.gifts), matching the letter's total; separately listed
  // gifts are not counted.
  giftCount: number;
  totalFormatted: string;
}

export interface HomePerson {
  id: string;
  firstName: string;
  status: string;
  tier: string;
  until: string;
  since: string;
  memberType: string;
  letter: LetterSummary | null;
}

export type PersonState =
  | { kind: 'taxLetter'; letter: LetterSummary }
  | { kind: 'renew'; reason: 'due' | 'lapsed' | 'never'; date: string | null }
  | { kind: 'pending' }
  | { kind: 'newMember' }
  | { kind: 'default' };

// Highest priority first.
export const STATE_RANK: PersonState['kind'][] = ['taxLetter', 'renew', 'pending', 'newMember', 'default'];

export interface PageState {
  kind: PersonState['kind'];
  // Everyone holding the winning kind.
  personIds: string[];
}

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// Whole calendar days from `from` to `to` (negative when `to` is earlier), or null if either
// isn't a YYYY-MM-DD date.
function daysBetween(from: string, to: string): number | null {
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / DAY_MS);
}

// A membership that has ended: Lapsed, or a Member Until already past (Monday's status can lag the
// date). Never for Lifetime. Shared with the card widgets, so "Ended MM/YYYY" follows the same rule.
// donation-rollups' Membership Status label for a volunteer sign-up with no membership yet.
export const PENDING_STATUS = 'Pending';

export function membershipEnded(p: Pick<HomePerson, 'status' | 'tier' | 'until'>, today: string): boolean {
  if (p.tier === 'Lifetime') return false;
  if (p.status === 'Lapsed') return true;
  const daysLeft = daysBetween(today, p.until.trim());
  return daysLeft !== null && daysLeft < 0;
}

// donation-rollups' Membership Status label for a membership in force.
export const ACTIVE_STATUS = 'Active';

// Whether member-only information (the Policy Advisory Committee's meeting details) may be shown.
// An allowlist: only Active, and not past Member Until. Pending, Lapsed, blank and any label added
// later are not current.
export function isCurrentMember(p: Pick<HomePerson, 'status' | 'tier' | 'until'>, today: string): boolean {
  return p.status === ACTIVE_STATUS && !membershipEnded(p, today);
}

export function personState(p: HomePerson, today: string, cfg: HomeConfig): PersonState {
  if (p.letter !== null && today.slice(5) <= cfg.taxLetterUntil) {
    return { kind: 'taxLetter', letter: p.letter };
  }

  // Lifetime first: a Lifetime member never gets the renew state, whatever the status says.
  if (p.tier !== 'Lifetime') {
    const until = p.until.trim();
    // Pending (donation-rollups: signed up to volunteer, first shift still to come). donation-rollups
    // writes it only over a blank or Lapsed status, so a lapsed member who signs up again is Pending
    // too: their membership comes back with the shift, so they get no renew push meanwhile.
    if (cfg.pendingState === true && p.status === PENDING_STATUS) {
      return { kind: 'pending' };
    }
    if ((p.status === '' || p.status === PENDING_STATUS) && p.tier === '') {
      return { kind: 'renew', reason: 'never', date: null };
    }
    if (membershipEnded(p, today)) {
      return { kind: 'renew', reason: 'lapsed', date: until === '' ? null : until };
    }
    const daysLeft = until === '' ? null : daysBetween(today, until);
    if (daysLeft !== null && daysLeft <= cfg.renewalWarningDays) {
      return { kind: 'renew', reason: 'due', date: until };
    }
  }

  if (p.memberType === 'New') {
    const age = daysBetween(p.since.trim(), today);
    if (age !== null && age <= cfg.newMemberDays) return { kind: 'newMember' };
  }

  return { kind: 'default' };
}

export function pageState(people: { person: HomePerson; state: PersonState }[]): PageState {
  const kind = STATE_RANK.find((k) => people.some((e) => e.state.kind === k)) ?? 'default';
  return { kind, personIds: people.filter((e) => e.state.kind === kind).map((e) => e.person.id) };
}
