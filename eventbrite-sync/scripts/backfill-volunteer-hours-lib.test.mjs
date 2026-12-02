import { describe, it, expect } from 'vitest';
import { eligibleRows, eventListingIds, isChecked, planHours } from './backfill-volunteer-hours-lib.mjs';

const row = (itemId, over = {}) => ({ itemId, status: 'Completed', hours: '', historical: false, attendeeId: `a${itemId}`, listingItemId: '900', ...over });

// Two shifts of one event (8 AM–12 PM and 12–4 PM Pacific), a class the same day, and a one-shift listing.
const events = new Map([
  ['900', { name: 'Earth Day Valet', date: '2026-04-18', program: 'Bike Parking', eventbriteId: '101' }],
  ['901', { name: 'Earth Day Valet', date: '2026-04-18', program: 'Bike Parking', eventbriteId: '102' }],
  ['902', { name: 'Earth Day Valet', date: '2026-04-18', program: 'Public', eventbriteId: '103' }],
  ['903', { name: 'Earth Day Valet', date: '2026-04-19', program: 'Bike Parking', eventbriteId: '104' }],
  ['904', { name: 'Trail Day', date: '2026-05-02', program: 'Volunteering', eventbriteId: '105' }],
  ['905', { name: 'No Id', date: '2026-05-02', program: 'Volunteering', eventbriteId: '' }],
]);
const times = new Map([
  ['101', { startsAt: '2026-04-18T15:00:00Z', endsAt: '2026-04-18T19:00:00Z' }],
  ['102', { startsAt: '2026-04-18T19:00:00Z', endsAt: '2026-04-18T23:00:00Z' }],
  ['103', { startsAt: '2026-04-18T13:00:00Z', endsAt: '2026-04-19T03:00:00Z' }],
  ['105', { startsAt: '2026-05-02T16:00:00Z', endsAt: '2026-05-02T19:30:00Z' }],
]);
const opts = { volunteerPrograms: ['Volunteering', 'Bike Parking'], capPerDay: 8 };

describe('eligibleRows', () => {
  it('keeps Completed Eventbrite sign-ups with blank Hours that are not Historical', () => {
    const rows = [
      row('1'), row('2', { status: 'RSVP' }), row('3', { hours: '3' }), row('4', { hours: '0' }), row('5', { historical: true }),
      row('6', { attendeeId: '' }), row('7', { hours: '  ' }),
    ];
    expect(eligibleRows(rows).map((r) => r.itemId)).toEqual(['1', '7']);
  });
});

describe('eventListingIds', () => {
  it('is the listing and its same-name, same-date volunteer listings', () => {
    expect(eventListingIds('900', events, opts.volunteerPrograms)).toEqual(['101', '102']);
    expect(eventListingIds('901', events, opts.volunteerPrograms)).toEqual(['102', '101']);
  });

  it('is null for a listing not on the Events board or with no Eventbrite id', () => {
    expect(eventListingIds('999', events, opts.volunteerPrograms)).toBeNull();
    expect(eventListingIds('905', events, opts.volunteerPrograms)).toBeNull();
  });
});

describe('planHours', () => {
  it('plans the whole event for each sign-up and lists every skip by reason', () => {
    const rows = [row('1'), row('2', { listingItemId: '901' }), row('3', { listingItemId: '904' }), row('4', { listingItemId: null }), row('5', { listingItemId: '999' }), row('6', { listingItemId: '903' })];
    expect(planHours(rows, events, times, opts)).toEqual({
      writes: [{ itemId: '1', hours: 8 }, { itemId: '2', hours: 8 }, { itemId: '3', hours: 3.5 }],
      skipped: { 'no-listing': ['4'], 'listing-not-on-events-board': ['5'], 'no-times': ['6'] },
    });
  });

  it('measures what Eventbrite still has when a shift is gone', () => {
    const fewer = new Map(times);
    fewer.set('102', null);
    expect(planHours([row('1')], events, fewer, opts).writes).toEqual([{ itemId: '1', hours: 4 }]);
  });

  it('caps per Pacific day', () => {
    expect(planHours([row('1')], events, times, { ...opts, capPerDay: 6 }).writes).toEqual([{ itemId: '1', hours: 6 }]);
  });
});

describe('isChecked', () => {
  it.each([['{"checked":"true"}', true], ['{"checked":true}', true], ['{"checked":"false"}', false], [null, false], ['', false], ['nope', false]])('%j is %s', (value, want) => {
    expect(isChecked(value)).toBe(want);
  });
});
