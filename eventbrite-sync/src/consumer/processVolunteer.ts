import { PLACEHOLDER_COLUMN_ID } from '../config';
import type { EventbriteAttendee, EventbriteEvent, EventbriteOrder } from '../eventbrite/client';
import { realEmail, realName } from '../eventbrite/placeholder';
import { attendanceFromEventbrite, mergeAttendance } from '../mapping/attendee';
import { mapEvent } from '../mapping/event';
import { mapVolunteer, recruitmentSourceNote, toAttendance } from '../mapping/volunteer';
import { agreedTimes, hourValueJson, parseHourValue, rowShiftHours, type HourValue, type ShiftRow } from '../mapping/rowShift';
import { nameParts } from '../matching/names';
import { matchPerson, peopleNameColumns } from '../matching/people';
import { isActive, statusText } from '../monday/client';
import { isItemGone } from '../monday/itemGone';
import type { AttendeeRow, EventRow } from '../types';
import { linkedItemId } from '../util/itemId';
import type { AttendeeQueueMessage, ProcessBatchDeps } from './processBatch';
import { recordEmployerAnswer } from './employerAnswer';
import { recordNewsletterOptIn } from './newsletterOptIn';
import { recordQuestionAnswers } from './questionList';
import { eventHours } from './eventHours';
import { syncShiftsQuietly } from '../shifts/syncShifts';

export interface VolunteerContext {
  row: AttendeeRow;
  attendee: EventbriteAttendee;
  event: EventbriteEvent;
  eventRow: EventRow;
}

const sameName = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * True when a ticket carries the order buyer's email under someone else's name: one buyer signing
 * up several volunteers. Unknown names (blank or a placeholder) count as no evidence either way.
 */
export function ticketUsesBuyersEmail(who: { email: string | null; name: string | null }, order: EventbriteOrder): boolean {
  const buyerEmail = realEmail(order.email);
  if (who.email === null || buyerEmail === null || who.email.toLowerCase() !== buyerEmail.toLowerCase()) return false;
  const buyerName = realName(order.name) ?? realName([order.first_name, order.last_name].filter(Boolean).join(' '));
  if (who.name === null || buyerName === null) return false;
  return !sameName(who.name, buyerName);
}

type SiblingDeps = Pick<ProcessBatchDeps, 'attendeeStore' | 'mondayClient' | 'config'>;

/**
 * The Start/End the active sign-ups of one Shift on this listing agree on, or null when there are none
 * or they differ. Reads Monday (the record), not the ledger, for everything but which items belong to
 * the listing. `excludeAttendeeId` keeps the sign-up being created out of its own sample.
 */
export async function siblingShiftTimes(
  eventId: string,
  shift: string,
  deps: SiblingDeps,
  excludeAttendeeId?: string,
): Promise<{ start: HourValue; end: HourValue } | null> {
  const { attendeeStore, mondayClient, config } = deps;
  const boardId = config.monday.boards.volunteers;
  const cols = config.attendeeSync.volunteers;
  if (boardId === null) return null;
  const rows = await attendeeStore.listByEvent(eventId);
  const itemIds = [...new Set(rows.filter((r) => r.attendeeId !== excludeAttendeeId).map((r) => r.mondayItemId).filter((id): id is string => id !== null))];
  if (itemIds.length === 0) return null;
  const items = await mondayClient.getItems(boardId, itemIds, [cols.ticketTypeColumn, cols.statusColumn, cols.startTimeColumn, cols.endTimeColumn]);
  const shiftRows: ShiftRow[] = items
    .filter(isActive)
    .filter((item) => (item.columns[cols.ticketTypeColumn] ?? '').trim() === shift)
    .map((item) => ({
      shift,
      status: statusText(item, cols.statusColumn),
      start: parseHourValue(item.values[cols.startTimeColumn] ?? null),
      end: parseHourValue(item.values[cols.endTimeColumn] ?? null),
    }));
  const agreement = agreedTimes(shiftRows);
  return agreement.kind === 'agreed' ? { start: agreement.start, end: agreement.end } : null;
}

// A sign-up on a volunteer event becomes a Volunteers board item (never an Event Registrations row).
// Same shape as processAttendee: adopt before create, only an active item is written, and the status
// is merged with what staff set. On create the item's Event and Eventbrite Listing both point at the
// listing's Events item; later updates leave Event alone (staff re-point it by hand) and never rewrite
// Historical (staff and the 📜 load own it). Hours is written once, when a Completed sign-up's Hours is
// blank, and never overwritten (#182): the row's own Start/End when both are set, else the whole event.
// A new item copies the Start/End its Shift's other sign-ups agree on; an existing item's are never written.
export async function processVolunteer(message: AttendeeQueueMessage, ctx: VolunteerContext, deps: ProcessBatchDeps): Promise<void> {
  const { attendeeStore, mondayClient, config } = deps;
  const { attendeeId, eventId } = message;
  const { row, attendee, event, eventRow } = ctx;

  const boardId = config.monday.boards.volunteers;
  if (boardId === null) {
    throw new Error('config: monday.boards.volunteers is not configured; a volunteer sign-up is never written to Event Registrations');
  }
  const cols = config.attendeeSync.volunteers;
  if (cols.attendeeIdColumn === PLACEHOLDER_COLUMN_ID) {
    throw new Error('config: attendeeSync.volunteers.attendeeIdColumn is the placeholder — set the real "Eventbrite Attendee ID" column id on the Volunteers board before any volunteer can be written');
  }

  let mondayItemId = row.mondayItemId;
  if (mondayItemId === null) {
    const existing = await mondayClient.findItemByColumnValue(boardId, cols.attendeeIdColumn, attendeeId);
    if (existing) mondayItemId = existing.id;
  }

  const incoming = attendanceFromEventbrite(attendee);
  if (mondayItemId === null && incoming === 'Canceled') {
    // Nothing to cancel: creating an item just to mark it Canceled would add noise. Not a failure,
    // and not retried.
    await attendeeStore.updateStatus(attendeeId, 'skipped', { error: 'sign-up canceled before any Volunteers item existed; nothing written' });
    return;
  }

  const markGone = async (id: string) => {
    const reason = `Volunteers item ${id} was deleted or archived; nothing written`;
    console.warn(`eventbrite-sync consumer: attendee "${attendeeId}": ${reason}`);
    await attendeeStore.updateStatus(attendeeId, 'failed', { error: reason });
  };

  const writesHours = cols.hoursColumn !== PLACEHOLDER_COLUMN_ID;
  let currentAttendance: string | null = null;
  let staffOwnedStatus = false;
  let linkAlreadySet = false;
  let hoursAlreadySet = false;
  const hasTimeColumns = cols.startTimeColumn !== PLACEHOLDER_COLUMN_ID && cols.endTimeColumn !== PLACEHOLDER_COLUMN_ID;
  let rowTimes: { start: HourValue; end: HourValue } | null = null;
  if (mondayItemId !== null) {
    const readColumns = [
      cols.statusColumn, cols.volunteerLinkColumn,
      ...(writesHours ? [cols.hoursColumn] : []),
      ...(writesHours && hasTimeColumns ? [cols.startTimeColumn, cols.endTimeColumn] : []),
    ];
    const [current] = await mondayClient.getItems(boardId, [mondayItemId], readColumns);
    if (!isActive(current)) {
      await markGone(mondayItemId);
      return;
    }
    // By stored value, not text: an empty status cell's text is label id 5's (statusText).
    const currentStatus = statusText(current, cols.statusColumn);
    currentAttendance = toAttendance(currentStatus);
    // Prospect/Confirmed are staff-only labels the sync doesn't map: never overwrite them with RSVP.
    staffOwnedStatus = currentStatus !== '' && currentAttendance === null;
    // A link already on the item may be a staff relink: never match over it or overwrite it.
    linkAlreadySet = (current.columns[cols.volunteerLinkColumn] ?? '').trim() !== '';
    // Monday is the record: any Hours already there, a staff correction or a 0 included, stays.
    hoursAlreadySet = writesHours && (current.columns[cols.hoursColumn] ?? '').trim() !== '';
    if (writesHours && hasTimeColumns) {
      const start = parseHourValue(current.values[cols.startTimeColumn] ?? null);
      const end = parseHourValue(current.values[cols.endTimeColumn] ?? null);
      if (start !== null && end !== null) rowTimes = { start, end };
    }
  }

  const attendance = mergeAttendance(currentAttendance, incoming);
  const mapping = mapVolunteer(attendee, mapEvent(event, config, new Date()), config, attendance);
  const columnValues: Record<string, unknown> = { ...mapping.columnValues };
  const sourceColumn = cols.recruitmentSourceColumn;
  if (sourceColumn !== undefined && sourceColumn !== PLACEHOLDER_COLUMN_ID) {
    console.log(`eventbrite-sync consumer: attendee "${attendeeId}" recruitment source: ${recruitmentSourceNote(attendee)}`);
  }
  const listing = { item_ids: [linkedItemId(eventRow.mondayItemId!)] };

  // The Volunteer (People) link, from sign-up on (decided 2026-12-17: a volunteer who signs up and
  // doesn't come is a warm lead, so they go on People too). Unlike Event Registrations, which links
  // only once someone has attended. Never for a canceled sign-up. Membership still counts only a
  // Completed shift (donation-rollups `countedStatusLabels`), so the link alone earns nothing.
  let personItemId: string | null = mondayItemId !== null ? null : row.matchedPersonItemId;
  const wantsLink = attendance !== 'Canceled' && !linkAlreadySet;
  if (wantsLink && personItemId === null) {
    const peopleBoardId = config.monday.boards['people-live'];
    if (peopleBoardId === null) {
      throw new Error('config: monday.boards["people-live"] is not configured');
    }
    const { name, first_name: firstName, last_name: lastName, email } = attendee.profile ?? {};
    const who = { email: realEmail(email), name: realName(name), ...nameParts({ firstName, lastName, name }) };
    // Eventbrite can put the buyer's email on every ticket of an order. Matching by it would link
    // this person's shift to the buyer (or create a person under the buyer's email), so a ticket
    // whose email is the buyer's but whose name isn't is left for staff to link.
    const order = attendee.order_id ? await deps.eventbriteClient.getOrder(attendee.order_id) : null;
    const match = order && ticketUsesBuyersEmail(who, order)
      ? { donorItemId: null, reason: "the email is the order buyer's and the name is not; left for staff to link" }
      : await matchPerson(mondayClient, peopleBoardId, config.attendeeSync.peopleEmailColumn, who, peopleNameColumns(config));
    if (match.donorItemId === null) {
      console.warn(`eventbrite-sync consumer: attendee "${attendeeId}" has no People link: ${match.reason}`);
    } else {
      personItemId = match.donorItemId;
      await attendeeStore.updateStatus(attendeeId, 'queued', { matchedPersonItemId: personItemId });
    }
  }
  if (wantsLink && personItemId !== null) {
    columnValues[cols.volunteerLinkColumn] = { item_ids: [linkedItemId(personItemId)] };
  }

  // A new sign-up takes the times its Shift's other sign-ups agree on. Never the listing's own time.
  if (mondayItemId === null && hasTimeColumns && cols.ticketTypeColumn !== PLACEHOLDER_COLUMN_ID) {
    const shift = attendee.ticket_class_name?.trim() ?? '';
    if (shift !== '') {
      const copied = await siblingShiftTimes(eventId, shift, deps, attendeeId);
      if (copied !== null) {
        rowTimes = copied;
        columnValues[cols.startTimeColumn] = hourValueJson(copied.start);
        columnValues[cols.endTimeColumn] = hourValueJson(copied.end);
      }
    }
  }

  // Hours (#182): the row's own shift when it has both times, else the whole event's scheduled length,
  // once, on a Completed sign-up whose Hours is blank.
  if (writesHours && attendance === 'Attended' && !hoursAlreadySet) {
    const startsAt = event.start?.utc;
    const hours = rowTimes !== null && startsAt
      ? rowShiftHours(startsAt, rowTimes.start, rowTimes.end, config.attendeeSync.volunteerHoursCapPerDay)
      : await eventHours(event, deps);
    if (hours !== null) columnValues[cols.hoursColumn] = String(hours);
  }

  const writtenAt = new Date().toISOString();
  const person = personItemId === null ? {} : { matchedPersonItemId: personItemId };
  if (mondayItemId !== null) {
    // No Event (staff re-point it) and no Historical (mapVolunteer's unchecked default is for new items).
    delete columnValues[cols.historicalColumn];
    if (staffOwnedStatus && attendance === 'Registered') delete columnValues[cols.statusColumn];
    const rename = cols.attendeeNameColumn in mapping.columnValues ? { name: mapping.itemName } : {};
    try {
      await mondayClient.changeColumnValues(boardId, mondayItemId, { ...columnValues, [cols.listingColumn]: listing, ...rename });
    } catch (err) {
      if (!isItemGone(err)) throw err;
      await markGone(mondayItemId);
      return;
    }
    await recordEmployerAnswer(attendee, null, event.name?.text ?? '', deps);
    await recordNewsletterOptIn(attendee, row, deps);
    await attendeeStore.updateStatus(attendeeId, 'written', { ...person, mondayItemId, writtenAt });
    await recordQuestionAnswers(attendee, { itemId: mondayItemId, destination: 'volunteers', eventName: event.name?.text ?? '' }, deps);
    await syncShiftsQuietly(eventId, eventRow.mondayItemId, deps);
    return;
  }

  const item = await mondayClient.createItem(boardId, mapping.itemName, { ...columnValues, [cols.eventColumn]: listing, [cols.listingColumn]: listing });
  await recordEmployerAnswer(attendee, null, event.name?.text ?? '', deps);
  await recordNewsletterOptIn(attendee, row, deps);
  await attendeeStore.updateStatus(attendeeId, 'written', { ...person, mondayItemId: item.id, writtenAt });
  await recordQuestionAnswers(attendee, { itemId: item.id, destination: 'volunteers', eventName: event.name?.text ?? '' }, deps);
  await syncShiftsQuietly(eventId, eventRow.mondayItemId, deps);
}
