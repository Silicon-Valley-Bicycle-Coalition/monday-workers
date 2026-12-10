import { describe, it, expect, vi } from 'vitest';
import { eventHours } from './eventHours';
import { testConfig } from '../test/testConfig';
import { mondayItem } from '../test/mondayItem';
import type { EventbriteEvent } from '../eventbrite/client';
import type { MondayItemColumns } from '../monday/client';

const config = testConfig();
const VOLUNTEERING = { organizer_id: 'org-volunteering', organizer: { name: 'Silicon Valley Bicycle Coalition (volunteering)' } };

function listing(id: string, start: string | null, end: string | null, overrides: Partial<EventbriteEvent> = {}): EventbriteEvent {
  return {
    id, name: { text: 'Earth Day Valet' }, start: start === null ? undefined : { utc: start }, end: end === null ? undefined : { utc: end },
    status: 'completed', online_event: false, ...VOLUNTEERING, ...overrides,
  } as EventbriteEvent;
}

// Two shifts on 2026-04-18: 8 AM–12 PM and 12–4 PM Pacific.
const morning = listing('101', '2026-04-18T15:00:00Z', '2026-04-18T19:00:00Z');
const afternoon = listing('102', '2026-04-18T19:00:00Z', '2026-04-18T23:00:00Z');

function setup(eventsItems: MondayItemColumns[], listings: EventbriteEvent[]) {
  const findItemsByColumnValues = vi.fn().mockResolvedValue(eventsItems);
  const getEvent = vi.fn(async (id: string) => listings.find((l) => l.id === id) ?? null);
  const deps = { mondayClient: { findItemsByColumnValues }, eventbriteClient: { getEvent }, config };
  return { deps, findItemsByColumnValues, getEvent };
}

const eventsItem = (itemId: string, eventbriteId: string) => mondayItem(itemId, 'Earth Day Valet', { ev_id_col: eventbriteId });

describe('eventHours', () => {
  it('is the whole event across same-name, same-date shifts on the Events board', async () => {
    const { deps, findItemsByColumnValues, getEvent } = setup([eventsItem('5551', '101'), eventsItem('5552', '102')], [morning, afternoon]);
    expect(await eventHours(morning, deps as never)).toBe(8);
    expect(findItemsByColumnValues).toHaveBeenCalledWith(222, [{ columnId: 'ev_date_col', value: '2026-04-18' }], ['ev_id_col']);
    // Its own listing is already in hand.
    expect(getEvent).toHaveBeenCalledTimes(1);
    expect(getEvent).toHaveBeenCalledWith('102');
  });

  it('counts same-name shifts whether or not their Events item carries the date in its name', async () => {
    const dated = mondayItem('5551', '2026-04-18 Earth Day Valet', { ev_id_col: '101' });
    const undated = mondayItem('5552', 'Earth Day Valet', { ev_id_col: '102' });
    const { deps } = setup([dated, undated], [morning, afternoon]);
    expect(await eventHours(morning, deps as never)).toBe(8);
  });

  it('is the listing itself when it has no same-day shifts', async () => {
    const { deps, getEvent } = setup([eventsItem('5551', '101')], [morning]);
    expect(await eventHours(morning, deps as never)).toBe(4);
    expect(getEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['another program', listing('102', '2026-04-18T19:00:00Z', '2026-04-18T23:00:00Z', { organizer_id: 'org-classes', organizer: { name: 'Bike Education' } })],
    ['another name in Eventbrite', listing('102', '2026-04-18T19:00:00Z', '2026-04-18T23:00:00Z', { name: { text: 'Earth Day Valet (staff)' } })],
    ['another Pacific date in Eventbrite', listing('102', '2026-04-19T19:00:00Z', '2026-04-19T23:00:00Z')],
  ])('leaves out a match with %s', async (_why, other) => {
    const { deps } = setup([eventsItem('5551', '101'), eventsItem('5552', '102')], [morning, other]);
    expect(await eventHours(morning, deps as never)).toBe(4);
  });

  it('leaves out a match Eventbrite no longer has, an archived item and one with no Eventbrite id', async () => {
    const archived = mondayItem('5553', 'Earth Day Valet', { ev_id_col: '103' }, { state: 'archived' });
    const { deps, getEvent } = setup([eventsItem('5551', '101'), eventsItem('5552', '102'), archived, eventsItem('5554', '')], [morning]);
    expect(await eventHours(morning, deps as never)).toBe(4);
    expect(getEvent.mock.calls.map(([id]) => id)).toEqual(['102']);
  });

  it('caps the event per Pacific day', async () => {
    const long = listing('101', '2026-04-18T13:00:00Z', '2026-04-19T03:00:00Z'); // 6 AM–8 PM
    const { deps } = setup([eventsItem('5551', '101')], [long]);
    expect(await eventHours(long, deps as never)).toBe(8);
  });

  it('is null, with no lookup, for a listing with no start', async () => {
    const undated = listing('101', null, null);
    const { deps, findItemsByColumnValues } = setup([], []);
    expect(await eventHours(undated, deps as never)).toBeNull();
    expect(findItemsByColumnValues).not.toHaveBeenCalled();
  });
});
