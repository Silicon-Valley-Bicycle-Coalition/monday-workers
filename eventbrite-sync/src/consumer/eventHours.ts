import type { EventbriteEvent } from '../eventbrite/client';
import { mapEvent, type EventMapping } from '../mapping/event';
import { volunteerHours } from '../mapping/volunteerHours';
import { isActive } from '../monday/client';
import type { ProcessBatchDeps } from './processBatch';

type Deps = Pick<ProcessBatchDeps, 'mondayClient' | 'eventbriteClient' | 'config'>;

const isVolunteerListing = (m: EventMapping, deps: Deps): boolean => deps.config.attendeeSync.volunteerPrograms.includes(m.program);

/**
 * The hours a Completed volunteer on this listing is credited (#182): the whole event, so every
 * volunteer listing with the same name and Pacific date counts, since each shift is its own listing
 * (#134). Found by their Events items (same item name and Date), then confirmed against Eventbrite,
 * whose name, date, program and times are the truth. Null when there is nothing to measure.
 */
export async function eventHours(listing: EventbriteEvent, deps: Deps): Promise<number | null> {
  const { config, mondayClient, eventbriteClient } = deps;
  const now = new Date();
  const own = mapEvent(listing, config, now);
  const cap = config.attendeeSync.volunteerHoursCapPerDay;
  const eventsBoard = config.monday.boards.events;
  if (own.classDate === null || eventsBoard === null) return volunteerHours([own], cap);

  const cols = config.attendeeSync.events;
  const items = await mondayClient.findItemsByColumnValues(
    eventsBoard,
    [{ columnId: 'name', value: own.itemName }, { columnId: cols.dateColumn, value: own.classDate }],
    [cols.eventbriteIdColumn]
  );
  const otherIds = new Set(
    items.filter(isActive).map((item) => (item.columns[cols.eventbriteIdColumn] ?? '').trim()).filter((id) => id !== '' && id !== listing.id)
  );

  const shifts: EventMapping[] = [own];
  for (const id of otherIds) {
    const other = await eventbriteClient.getEvent(id);
    if (other === null) continue;
    const m = mapEvent(other, config, now);
    if (m.itemName === own.itemName && m.classDate === own.classDate && isVolunteerListing(m, deps)) shifts.push(m);
  }
  return volunteerHours(shifts, cap);
}
