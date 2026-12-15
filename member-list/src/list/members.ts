// Who was a member on date D, and the two files staff get for it. Pure: the consumer
// (src/consumer/buildList.ts) reads People and membership_runs and hands them in here.
//
// The rule (plan "Membership on any date", checked against the Nov 16, 2026 list: 1,682 people):
//   - a person with membership periods in donation-rollups' membership_runs table is a member on D
//     when one of those periods covers D (start <= D, and no end or end >= D);
//   - a person with none (no gift, migrated term or check-in on record) falls back to the People
//     board: Lifetime tier with no Member Since or Since <= D, or Since <= D <= Member Until.

export interface Person {
  itemId: string;
  boardId: string;
  /** The item name, which is what staff see on People. */
  name: string;
  firstName: string;
  lastName: string;
  personalEmail: string;
  householdEmail: string;
  tier: string;
  /** ISO dates, '' when empty. */
  since: string;
  until: string;
}

export interface Period {
  start: string;
  /** null = Lifetime. */
  end: string | null;
}

export interface Member {
  person: Person;
  /** Personal Email, else Household Email, else ''. */
  email: string;
  /** The end of the period that covers D: an ISO date, or 'Lifetime'. */
  memberUntil: string;
  /** 'periods' when membership_runs decided it, 'board' when People's own dates did. */
  source: 'periods' | 'board';
}

export function covers(period: Period, date: string): boolean {
  return period.start <= date && (period.end === null || period.end >= date);
}

/** The member's entry for `date`, or null when they were not a member that day. */
export function memberOn(person: Person, periods: readonly Period[] | undefined, date: string, lifetimeLabel: string): Member | null {
  const email = (person.personalEmail || person.householdEmail).trim();
  if (periods !== undefined && periods.length > 0) {
    const hit = periods.find((p) => covers(p, date));
    return hit ? { person, email, memberUntil: hit.end ?? 'Lifetime', source: 'periods' } : null;
  }
  const started = person.since !== '' && person.since <= date;
  if (person.tier === lifetimeLabel && (person.since === '' || started)) {
    return { person, email, memberUntil: 'Lifetime', source: 'board' };
  }
  if (started && person.until !== '' && person.until >= date) {
    return { person, email, memberUntil: person.until, source: 'board' };
  }
  return null;
}

/** Everyone who was a member on `date`, one entry per People item. */
export function membersOn(people: readonly Person[], periodsByOwner: ReadonlyMap<string, Period[]>, date: string, lifetimeLabel: string): Member[] {
  const out: Member[] = [];
  const seen = new Set<string>();
  for (const person of people) {
    if (seen.has(person.itemId)) continue;
    seen.add(person.itemId);
    const member = memberOn(person, periodsByOwner.get(person.itemId), date, lifetimeLabel);
    if (member) out.push(member);
  }
  return out;
}

const collator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/** Last name, then first name, then the item name; an empty last name sorts by the item name. */
export function byLastName(a: Member, b: Member): number {
  const key = (m: Member): [string, string, string] => [m.person.lastName.trim() || m.person.name.trim(), m.person.firstName.trim(), m.person.name.trim()];
  const [a1, a2, a3] = key(a);
  const [b1, b2, b3] = key(b);
  return collator.compare(a1, b1) || collator.compare(a2, b2) || collator.compare(a3, b3) || a.person.itemId.localeCompare(b.person.itemId);
}

/** One CSV cell: quoted when it holds a comma, quote or line break; a leading = + - @ is defused. */
export function csvCell(value: string): string {
  let v = value.replace(/\r?\n|\r/g, ' ');
  // A spreadsheet would run a cell starting with these as a formula.
  if (/^[=+\-@\t]/.test(v)) v = `'${v}`;
  return /[",]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

const row = (cells: string[]): string => cells.map(csvCell).join(',');

/** Election Runner's voter import header, exactly as its import guide asks for it. */
export const ELECTION_RUNNER_HEADER = 'name,voter_identifier,voter_key,email,vote_weight';
export const NO_EMAIL_HEADER = 'name,monday_item_id,member_until';

/**
 * The voter file: members with an email. voter_identifier and voter_key are left blank so Election
 * Runner makes a random pair for each voter; vote_weight is blank for one vote each.
 */
export function electionRunnerCsv(members: readonly Member[]): string {
  const lines = [ELECTION_RUNNER_HEADER];
  for (const m of members) if (m.email !== '') lines.push(row([m.person.name.trim(), '', '', m.email, '']));
  return `${lines.join('\r\n')}\r\n`;
}

/** Members with no email at all, for staff to reach another way. */
export function noEmailCsv(members: readonly Member[]): string {
  const lines = [NO_EMAIL_HEADER];
  for (const m of members) if (m.email === '') lines.push(row([m.person.name.trim(), m.person.itemId, m.memberUntil]));
  return `${lines.join('\r\n')}\r\n`;
}

const EMAIL = /^[^\s@",]+@[^\s@",]+\.[^\s@",]+$/;

/**
 * The checks a list must pass before staff get it. Each problem is a sentence for the request's
 * Note, naming People items by id, never by name or email.
 */
export function listProblems(members: readonly Member[]): string[] {
  const problems: string[] = [];
  const byEmail = new Map<string, string[]>();
  const badEmail: string[] = [];
  const noName: string[] = [];
  for (const m of members) {
    if (m.person.name.trim() === '') noName.push(m.person.itemId);
    if (m.email === '') continue;
    if (!EMAIL.test(m.email)) badEmail.push(m.person.itemId);
    const key = m.email.toLowerCase();
    byEmail.set(key, [...(byEmail.get(key) ?? []), m.person.itemId]);
  }
  const shared = [...byEmail.values()].filter((ids) => ids.length > 1);
  const list = (ids: string[]): string => (ids.length > 20 ? `${ids.slice(0, 20).join(', ')} and ${ids.length - 20} more` : ids.join(', '));
  if (shared.length > 0) {
    problems.push(`${shared.length} email ${shared.length === 1 ? 'address is' : 'addresses are'} shared by more than one member, and Election Runner allows one voter per email. People items: ${list(shared.flat())}.`);
  }
  if (badEmail.length > 0) problems.push(`${badEmail.length} member ${badEmail.length === 1 ? 'email does' : 'emails do'} not look like an email address. People items: ${list(badEmail)}.`);
  if (noName.length > 0) problems.push(`${noName.length} ${noName.length === 1 ? 'member has' : 'members have'} no name on People. People items: ${list(noName)}.`);
  return problems;
}
