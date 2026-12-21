import { PLACEHOLDER_COLUMN_ID } from '../config';
import type { EventbriteAttendee } from '../eventbrite/client';
import { realEmail, realName } from '../eventbrite/placeholder';
import type { EventbriteSyncConfig } from '../types';
import { attendeePhone, type EventFacts } from './attendee';
import { fallbackItemName } from './fallbackName';
import { shiftTime } from './shiftTime';
import { toVolunteerStatus } from './volunteerStatus';

export { toAttendance, toVolunteerStatus, type VolunteerStatus } from './volunteerStatus';

// Event, Eventbrite Listing and Volunteer are links the consumer sets, so they are never written here.
export function mapVolunteer(
  a: EventbriteAttendee,
  facts: EventFacts & { startsAt: string | null; endsAt: string | null },
  config: EventbriteSyncConfig,
  attendance: string
): { itemName: string; columnValues: Record<string, unknown> } {
  const cols = config.attendeeSync.volunteers;
  const name = realName(a.profile?.name);
  const email = realEmail(a.profile?.email);

  const columnValues: Record<string, unknown> = {
    [cols.attendeeIdColumn]: a.id,
    [cols.statusColumn]: toVolunteerStatus(attendance),
    [cols.jobColumn]: facts.eventName,
    [cols.historicalColumn]: { checked: 'false' },
  };
  if (facts.classDate !== null) columnValues[cols.dateColumn] = { date: facts.classDate };
  if (name !== null) columnValues[cols.attendeeNameColumn] = name;
  if (email !== null) columnValues[cols.attendeeEmailColumn] = { email, text: email };
  const phone = attendeePhone(a);
  if (phone !== null && cols.attendeePhoneColumn !== PLACEHOLDER_COLUMN_ID) columnValues[cols.attendeePhoneColumn] = phone;
  // Organizer-authored text ("Shift 1", "Bike valet"), not an attendee answer. Written on every
  // delivery, so a backfill-attendees.mjs replay fills it on items created before the column.
  const ticketType = a.ticket_class_name?.trim() ?? '';
  if (ticketType !== '' && cols.ticketTypeColumn !== PLACEHOLDER_COLUMN_ID) columnValues[cols.ticketTypeColumn] = ticketType;
  // The listing's own time, whatever Event staff point the row at.
  const time = shiftTime(facts.startsAt, facts.endsAt);
  if (time !== null && cols.shiftTimeColumn !== PLACEHOLDER_COLUMN_ID) columnValues[cols.shiftTimeColumn] = time;
  // Eventbrite's record of the tracking link, written as reported; a delivery without one clears nothing.
  const source = recruitmentSource(a);
  const sourceColumn = cols.recruitmentSourceColumn;
  if (source !== null && sourceColumn !== undefined && sourceColumn !== PLACEHOLDER_COLUMN_ID) columnValues[sourceColumn] = source;

  return { itemName: name ?? fallbackItemName(a.id), columnValues };
}

/** The tracking link code (attendee.affiliate), trimmed, or null when Eventbrite reports none. */
// One log line per write while the Recruitment Source column is set, so the Worker's logs show
// whether its own Eventbrite read carried the tracking code: "affiliate" missing from the attendee
// means the token's account isn't shown tracking codes. The code is a link label, not a person's data.
export function recruitmentSourceNote(a: EventbriteAttendee): string {
  if (!('affiliate' in a)) return 'no "affiliate" field on the attendee';
  const source = recruitmentSource(a);
  return source === null ? '"affiliate" is blank' : `"affiliate" is "${source}"`;
}

export function recruitmentSource(a: Pick<EventbriteAttendee, 'affiliate'>): string | null {
  const code = typeof a.affiliate === 'string' ? a.affiliate.trim() : '';
  return code === '' ? null : code.slice(0, 200);
}
