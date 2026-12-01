import { describe, it, expect } from 'vitest';
import { volunteerHours } from './volunteerHours';

const listing = (startsAt: string | null, endsAt: string | null) => ({ startsAt, endsAt });

describe('volunteerHours', () => {
  it('is the listing length for a listing with no other shifts', () => {
    expect(volunteerHours([listing('2026-06-13T15:00:00Z', '2026-06-13T19:00:00Z')], 8)).toBe(4);
  });

  it('is the whole event, earliest start to latest end, across same-day shifts', () => {
    const shifts = [listing('2026-06-13T19:00:00Z', '2026-06-13T23:00:00Z'), listing('2026-06-13T15:00:00Z', '2026-06-13T19:00:00Z')];
    expect(volunteerHours(shifts, 8)).toBe(8);
  });

  it('spans a gap between shifts', () => {
    const shifts = [listing('2026-06-13T15:00:00Z', '2026-06-13T17:00:00Z'), listing('2026-06-13T20:00:00Z', '2026-06-13T22:00:00Z')];
    expect(volunteerHours(shifts, 8)).toBe(7);
  });

  it('caps a single day at the cap', () => {
    expect(volunteerHours([listing('2026-06-13T14:00:00Z', '2026-06-14T02:00:00Z')], 8)).toBe(8); // 7 AM–7 PM Pacific
  });

  it('allows the cap for each Pacific day a listing spans', () => {
    // Oct 3, 8 AM to Oct 5, 6 PM Pacific: three days, 58 hours, capped at 24.
    expect(volunteerHours([listing('2026-10-03T15:00:00Z', '2026-10-06T01:00:00Z')], 8)).toBe(24);
  });

  it('counts a shift past midnight as two days, so it is not cut', () => {
    // 8:30 PM to 12:30 AM Pacific: 4 hours over two days.
    expect(volunteerHours([listing('2026-10-11T03:30:00Z', '2026-10-11T07:30:00Z')], 3)).toBe(4);
  });

  it('does not count a day the listing only ends at midnight of', () => {
    // 4 PM to midnight Pacific is one day: capped at 3, not 6.
    expect(volunteerHours([listing('2026-10-10T23:00:00Z', '2026-10-11T07:00:00Z')], 3)).toBe(3);
  });

  it('rounds to two decimals', () => {
    expect(volunteerHours([listing('2026-06-13T15:00:00Z', '2026-06-13T16:20:00Z')], 8)).toBe(1.33);
  });

  it.each([
    ['no end', listing('2026-06-13T15:00:00Z', null)],
    ['no start', listing(null, '2026-06-13T19:00:00Z')],
    ['an end at the start', listing('2026-06-13T15:00:00Z', '2026-06-13T15:00:00Z')],
    ['an end before the start', listing('2026-06-13T15:00:00Z', '2026-06-13T14:00:00Z')],
    ['an unreadable time', listing('2026-06-13T15:00:00Z', 'soon')],
  ])('is null for a lone listing with %s', (_why, only) => {
    expect(volunteerHours([only], 8)).toBeNull();
  });

  it('is null with no listings', () => expect(volunteerHours([], 8)).toBeNull());

  it('leaves out a shift with no usable times and uses the rest', () => {
    const shifts = [listing('2026-06-13T15:00:00Z', null), listing('2026-06-13T19:00:00Z', '2026-06-13T23:00:00Z')];
    expect(volunteerHours(shifts, 8)).toBe(4);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('refuses a cap of %s', (cap) => {
    expect(() => volunteerHours([listing('2026-06-13T15:00:00Z', '2026-06-13T19:00:00Z')], cap)).toThrow(/cap/);
  });
});
