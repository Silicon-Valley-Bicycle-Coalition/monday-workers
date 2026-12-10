// Decides who gets each event email and when a send must be refused. Pure: no I/O, no logging.
// Labels are compared exactly as Monday spells them.
import type { ClassEmailKind, ClassEmailRow } from '../db/classEmails';
import type { HourValue } from '../mapping/rowShift';

export interface RosterEntry {
  registrationId: string;
  attendance: string;
  role: string;
  email: string;
  firstName: string;
  name: string;
  // The volunteer Shift (ticket type) and the row's own times; '' and null off the Volunteers board.
  shift: string;
  start: HourValue | null;
  end: HourValue | null;
}

export type AudienceRole = 'Participant' | 'Volunteer';

export interface ClassFacts {
  startsAt: string | null;
  endsAt: string | null;
  eventbriteStatus: string | null;
  // Who the event's emails are for: Volunteer on a volunteer event (a program in
  // attendeeSync.volunteerPrograms), else Participant. Defaults to Participant.
  audienceRole?: AudienceRole;
  // Limits the audience, checked-in count and ledger to one volunteer Shift.
  shift?: string;
  // Set when that Shift's rows disagree on their times: the refusal text, and nobody is planned.
  shiftConflict?: string | null;
}

export interface Recipient {
  registrationId: string;
  email: string;
  firstName: string;
  name: string;
}

export interface UnresolvedRecipient extends Recipient {
  status: 'claimed' | 'failed';
}

export interface KindPlan {
  refusal: string | null;
  recipients: Recipient[];
  sent: number;
  // People on the roster who are checked in (see isCheckedIn), for the preview to show.
  checkedIn: number;
  unresolved: UnresolvedRecipient[];
}

// An allowlist: draft, a missing status and anything Eventbrite adds later all refuse until listed.
const SENDABLE_EVENT_STATUSES = ['live', 'started', 'ended', 'completed'];
const ELIGIBLE_ATTENDANCE: Record<ClassEmailKind, string[]> = {
  reminder: ['Registered'],
  'thank-you': ['Attended'],
  'missed-you': ['Registered', 'No Show'],
  update: ['Registered'],
};

const normalize = (email: string): string => email.trim().toLowerCase();

// Checked in, on a row that counts: someone outside the audience (a volunteer at a class, a
// participant on a volunteer shift) or a row with no address proves nothing about the event,
// whether for the check-in guard or for "this address already came".
const isCheckedIn = (role: AudienceRole) => (e: RosterEntry): boolean =>
  e.attendance === 'Attended' && e.role === role && normalize(e.email) !== '';

function toRecipient(e: RosterEntry): Recipient {
  return { registrationId: e.registrationId, email: e.email, firstName: e.firstName, name: e.name };
}

function statusRefusal(status: string | null): string | null {
  if (status === null || status === '') return 'This event has no Eventbrite status yet, so no emails can be sent.';
  if (SENDABLE_EVENT_STATUSES.includes(status)) return null;
  if (status === 'canceled' || status === 'deleted') return `This event is ${status} on Eventbrite, so no emails can be sent.`;
  return `This event has the Eventbrite status "${status}", so no emails can be sent.`;
}

function refusalFor(kind: ClassEmailKind, facts: ClassFacts, roster: RosterEntry[], now: Date): string | null {
  const refused = statusRefusal(facts.eventbriteStatus);
  if (refused !== null) return refused;
  // A per-Shift send is timed by the Shift (its times, else the listing's) and counts its own check-ins.
  const what = facts.shift === undefined ? 'event' : 'shift';
  if (kind === 'update') {
    // Unlike the reminder, an update can still go out once the event has started ("we've moved
    // under the shelter"), until it ends.
    const endsAt = facts.endsAt === null ? NaN : Date.parse(facts.endsAt);
    if (Number.isNaN(endsAt)) return 'This event has no end time, so an update cannot be sent.';
    if (now.getTime() >= endsAt) return `This ${what} has ended, so an update can no longer be sent.`;
    return null;
  }
  if (kind === 'reminder') {
    const startsAt = facts.startsAt === null ? NaN : Date.parse(facts.startsAt);
    if (Number.isNaN(startsAt)) return 'This event has no start time, so the reminder cannot be sent.';
    if (now.getTime() >= startsAt) return `This ${what} has already started, so the reminder can no longer be sent.`;
    return null;
  }
  const endsAt = facts.endsAt === null ? NaN : Date.parse(facts.endsAt);
  if (Number.isNaN(endsAt)) return 'This event has no end time, so this email cannot be sent.';
  if (now.getTime() < endsAt) return `This ${what} has not ended yet, so this email cannot be sent.`;
  if (!roster.some(isCheckedIn(facts.audienceRole ?? 'Participant'))) {
    return `Nobody has been checked in for this ${what}, so this email cannot be sent.`;
  }
  return null;
}

// The number of the event's latest update, 0 when none has been started.
export function latestUpdate(ledger: ClassEmailRow[]): number {
  return ledger.reduce((latest, r) => (r.kind === 'update' && r.round > latest ? r.round : latest), 0);
}

// `round` is the event update's number for kind `update`, 0 for every other kind.
export function planKind(kind: ClassEmailKind, facts: ClassFacts, fullRoster: RosterEntry[], ledger: ClassEmailRow[], now: Date, round = 0): KindPlan {
  const role = facts.audienceRole ?? 'Participant';
  const checkedInRow = isCheckedIn(role);
  // One Shift's people, when a Shift is named; ledger rows of other Shifts are not this send's business.
  const roster = facts.shift === undefined ? fullRoster : fullRoster.filter((e) => e.shift === facts.shift);
  const byId = new Map(roster.map((e) => [e.registrationId, e]));
  const kindRows = ledger.filter((r) => r.kind === kind && r.round === round);
  const rows = facts.shift === undefined ? kindRows : kindRows.filter((r) => byId.has(r.registrationId));

  const sent = rows.filter((r) => r.status === 'sent').length;

  const checkedIn = roster.filter(checkedInRow).length;

  const unresolved: UnresolvedRecipient[] = [];
  const seenUnresolved = new Set<string>();
  for (const r of rows) {
    if (r.status === 'sent' || seenUnresolved.has(r.registrationId)) continue;
    seenUnresolved.add(r.registrationId);
    const e = byId.get(r.registrationId);
    unresolved.push({ ...(e ? toRecipient(e) : { registrationId: r.registrationId, email: '', firstName: '', name: '' }), status: r.status });
  }

  const refusal = facts.shiftConflict ?? refusalFor(kind, facts, roster, now);
  if (refusal !== null) return { refusal, recipients: [], sent, checkedIn, unresolved };

  // Addresses already handled by any ledger row for this kind, whatever its status, are off limits.
  const taken = new Set<string>();
  for (const r of rows) {
    const e = byId.get(r.registrationId);
    if (e && normalize(e.email) !== '') taken.add(normalize(e.email));
  }
  // A person who attended on any registration of an address is not told they were missed.
  const attendedAddresses = new Set(fullRoster.filter(checkedInRow).map((e) => normalize(e.email)));
  const claimedIds = new Set(rows.map((r) => r.registrationId));
  // An update is for the people already told: an address with a sent reminder, on any of its
  // registrations.
  const remindedIds = new Set(ledger.filter((r) => r.kind === 'reminder' && r.status === 'sent').map((r) => r.registrationId));
  const remindedAddresses = new Set(roster.filter((e) => remindedIds.has(e.registrationId)).map((e) => normalize(e.email)));

  const recipients: Recipient[] = [];
  for (const e of roster) {
    const address = normalize(e.email);
    if (address === '') continue;
    if (e.role !== role) continue;
    if (!ELIGIBLE_ATTENDANCE[kind].includes(e.attendance)) continue;
    if (claimedIds.has(e.registrationId) || taken.has(address)) continue;
    if (kind === 'missed-you' && attendedAddresses.has(address)) continue;
    if (kind === 'update' && !remindedAddresses.has(address)) continue;
    taken.add(address);
    recipients.push(toRecipient(e));
  }

  return { refusal: null, recipients, sent, checkedIn, unresolved };
}
