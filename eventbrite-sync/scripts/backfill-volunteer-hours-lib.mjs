// Pure planning for backfill-volunteer-hours.mjs (#182): which Volunteers items get Hours, and how many.
// The hours are what the Worker writes (src/mapping/volunteerHours.ts, loaded under type stripping):
// the whole event, every volunteer listing with the same name and date, earliest start to latest end,
// capped per Pacific day. Reads ids and times only; never names or addresses.
import { volunteerHours } from '../src/mapping/volunteerHours.ts';
import { parseHourValue, rowShiftHours } from '../src/mapping/rowShift.ts';

export const SKIP_REASONS = ['no-listing', 'listing-not-on-events-board', 'no-times'];

/**
 * Rows the backfill may fill, as the Worker would: a Completed Eventbrite sign-up (it has an attendee
 * id) that isn't Historical and whose Hours is blank. Anything in Hours, a 0 included, is staff's or
 * already written, and stays.
 * rows: [{ itemId, status, hours, historical, attendeeId, listingItemId }]
 */
export function eligibleRows(rows) {
  return rows.filter((r) => r.status === 'Completed' && r.hours.trim() === '' && !r.historical && r.attendeeId.trim() !== '');
}

/**
 * The Eventbrite ids of a listing's whole event: its own first, then every other Events item with the
 * same name and Date whose Program is a volunteer program. Null when the listing isn't on the board.
 * events: Map<itemId, { name, date, program, eventbriteId }>
 */
export function eventListingIds(listingItemId, events, volunteerPrograms) {
  const own = events.get(listingItemId);
  if (own === undefined || own.eventbriteId === '') return null;
  const ids = [own.eventbriteId];
  if (own.date === null) return ids;
  for (const [itemId, e] of events) {
    if (itemId === listingItemId || e.eventbriteId === '' || ids.includes(e.eventbriteId)) continue;
    if (e.name === own.name && e.date === own.date && volunteerPrograms.includes(e.program)) ids.push(e.eventbriteId);
  }
  return ids;
}

/**
 * times: Map<eventbriteId, { startsAt, endsAt } | null>, null for a listing Eventbrite no longer has.
 * A row with both Start and End Time set (rows: `start`/`end`, Monday's stored Hour JSON) is credited its
 * own shift on its listing's date, as the Worker does; any other row gets the whole event.
 * Returns { writes: [{ itemId, hours }], skipped: { reason: itemIds[] } }.
 */
export function planHours(rows, events, times, { volunteerPrograms, capPerDay }) {
  const writes = [];
  const skipped = Object.fromEntries(SKIP_REASONS.map((r) => [r, []]));
  for (const row of rows) {
    if (row.listingItemId === null) {
      skipped['no-listing'].push(row.itemId);
      continue;
    }
    const ids = eventListingIds(row.listingItemId, events, volunteerPrograms);
    if (ids === null) {
      skipped['listing-not-on-events-board'].push(row.itemId);
      continue;
    }
    const own = events.get(row.listingItemId);
    const rowStart = parseHourValue(row.start ?? null);
    const rowEnd = parseHourValue(row.end ?? null);
    const listingStart = own === undefined ? null : times.get(own.eventbriteId)?.startsAt ?? null;
    if (rowStart !== null && rowEnd !== null && listingStart !== null) {
      writes.push({ itemId: row.itemId, hours: rowShiftHours(listingStart, rowStart, rowEnd, capPerDay) });
      continue;
    }
    const hours = volunteerHours(ids.map((id) => times.get(id)).filter((t) => t != null), capPerDay);
    if (hours === null) skipped['no-times'].push(row.itemId);
    else writes.push({ itemId: row.itemId, hours });
  }
  return { writes, skipped };
}

// A checkbox cell's stored value: {"checked":"true"} (or true) when ticked, null when not.
export function isChecked(value) {
  if (value === null || value === undefined || String(value).trim() === '') return false;
  try {
    const checked = JSON.parse(value)?.checked;
    return checked === true || checked === 'true';
  } catch {
    return false;
  }
}
