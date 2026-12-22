import { describe, it, expect } from 'vitest';
import {
  checkFlags, funderFromName, listEventsUrl, pacificDate, parseAttendeeMarks, parseCount, parseDay, parseEventsPage, parseIds, parseOrganizationIds, pickClasses, planRun,
} from './backfill-classes-lib.mjs';

const API = 'https://www.eventbriteapi.com/v3';
const NOW = new Date('2026-12-24T18:00:00Z');
const RANGE = { from: '2023-01-01', to: '2025-10-22', now: NOW };
const event = (over = {}) => ({
  id: '1', name: 'Bike Basics (VTA)', startsAt: '2024-05-04T17:00:00Z', endsAt: '2024-05-04T19:00:00Z', status: 'completed', canceled: false,
  organizer: 'Silicon Valley Bicycle Coalition', ...over,
});
const ids = (rows) => rows.map((r) => r.id);

describe('funderFromName', () => {
  it('reads VTA and SMC from the listing habits, and nothing else', () => {
    expect(funderFromName('Bike Basics (VTA)')).toBe('VTA');
    expect(funderFromName('E-Bike Basics (Commute.org TA C/CAG)')).toBe('SMC');
    expect(funderFromName('Urban Biking (SMCTA)')).toBe('SMC');
    expect(funderFromName('Bike Basics (SRP)')).toBeNull();
    expect(funderFromName('Volunteer: Bike Basics (VTA)')).toBeNull();
  });
  it('reads the 2023 VTA names, but not their test event', () => {
    for (const name of ['VTA and SVBC Winter Biking', 'How to Haul Anything By Bike (VTA and SVBC)', 'Biking Basics (VTA & SVBC)', 'Biking Basics - Classroom (VTA )']) {
      expect(funderFromName(name), name).toBe('VTA');
    }
    expect(funderFromName('VTA and SVBC Hybrid Class Test Event')).toBeNull();
    expect(funderFromName('Smart Cycling Part 2 - South San Francisco')).toBeNull();
  });
});

describe('listEventsUrl', () => {
  it('asks for past events of every status, and passes the token on', () => {
    expect(listEventsUrl(API, '99', { continuation: 'abc' })).toBe(
      `${API}/organizations/99/events/?status=all&time_filter=past&order_by=start_asc&expand=organizer%2Cevent_sales_status&continuation=abc`
    );
  });
  it('refuses a non-numeric organization id', () => {
    expect(() => listEventsUrl(API, '../users/me')).toThrow('must be numeric');
  });
});

describe('the page parsers', () => {
  it('keeps the fields the pick needs, and reads a cancellation from the sales status', () => {
    const page = parseEventsPage({
      pagination: { has_more_items: true, continuation: 'tok' },
      events: [{
        id: 7, name: { text: ' Bike\n Basics (VTA) ' }, start: { utc: '2024-05-04T17:00:00Z' }, end: { utc: '2024-05-04T19:00:00Z' }, status: 'live',
        event_sales_status: { message_code: 'event_cancelled' }, organizer: { name: 'SVBC (private)' },
      }],
    });
    expect(page).toEqual({ events: [event({ id: '7', status: 'live', canceled: true, organizer: 'SVBC (private)' })], continuation: 'tok' });
  });
  it('keeps nothing personal of an attendee', () => {
    const page = parseAttendeeMarks({ attendees: [{ id: '5', checked_in: true, profile: { email: 'a@example.org', name: 'A' } }, { id: '6' }] });
    expect(page).toEqual({ attendees: [{ id: '5', checkedIn: true }, { id: '6', checkedIn: false }], continuation: null });
  });
  it('fails rather than stop early or read an unexpected body as empty', () => {
    expect(() => parseEventsPage({ events: [], pagination: { has_more_items: true } })).toThrow('no continuation token');
    expect(() => parseEventsPage({})).toThrow('"events"');
    expect(() => parseAttendeeMarks({})).toThrow('"attendees"');
    expect(() => parseOrganizationIds({})).toThrow('"organizations"');
    expect(parseOrganizationIds({ organizations: [{ id: '99' }, {}] })).toEqual(['99']);
  });
});

describe('pickClasses', () => {
  it('takes the classes in the range by Pacific day, both ends included, oldest first', () => {
    const { classes } = pickClasses([
      event({ id: '4', startsAt: '2025-10-24T00:30:00Z', endsAt: '2025-10-24T02:00:00Z' }), // Oct 23 Pacific
      event({ id: '3', startsAt: '2025-10-23T00:30:00Z', endsAt: '2025-10-23T02:00:00Z' }), // Oct 22 Pacific
      event({ id: '2', name: 'Urban Biking (SMCTA)' }),
      event({ id: '1', startsAt: '2023-01-01T06:00:00Z' }), // Dec 31 Pacific
    ], RANGE);
    expect(classes).toEqual([
      { id: '2', date: '2024-05-04', name: 'Urban Biking (SMCTA)', funder: 'SMC' },
      { id: '3', date: '2025-10-22', name: 'Bike Basics (VTA)', funder: 'VTA' },
    ]);
  });
  it('leaves out what did not run, and volunteer or ride listings', () => {
    const { classes, others } = pickClasses([
      event({ id: '1', canceled: true }),
      event({ id: '2', status: 'canceled' }),
      event({ id: '3', status: 'draft' }),
      event({ id: '4', status: 'deleted' }),
      event({ id: '5', name: 'Volunteer: Bike Basics (VTA)' }),
      event({ id: '6', organizer: 'Silicon Valley Bicycle Coalition (volunteering)' }),
      event({ id: '7', organizer: 'Silicon Valley Bicycle Coalition (group rides)' }),
    ], RANGE);
    expect([classes, others]).toEqual([[], []]);
  });
  it('leaves out an event that has not ended', () => {
    const upcoming = event({ startsAt: '2027-01-05T17:00:00Z', endsAt: '2027-01-05T19:00:00Z' });
    expect(pickClasses([upcoming], { ...RANGE, to: '2027-12-31' }).classes).toEqual([]);
  });
  it('lists an event with no funder in its name for a person, and loads it with also', () => {
    const events = [event({ id: '1' }), event({ id: '2', name: 'Winter Biking' })];
    expect(ids(pickClasses(events, RANGE).others)).toEqual(['2']);
    const picked = pickClasses(events, { ...RANGE, also: ['2'], skip: ['1'] });
    expect(picked.classes).toEqual([{ id: '2', date: '2024-05-04', name: 'Winter Biking', funder: '?' }]);
    expect(picked.others).toEqual([]);
  });
  it('fails on an also id that is unknown or canceled, and reports one outside the dates', () => {
    expect(() => pickClasses([event()], { ...RANGE, also: ['8'] })).toThrow('--also 8');
    expect(() => pickClasses([event({ canceled: true })], { ...RANGE, also: ['1'] })).toThrow('--also 1');
    expect(pickClasses([event()], { ...RANGE, from: '2025-01-01', also: ['1'] })).toEqual({ classes: [], others: [], outside: ['1'] });
  });
  it('keeps one funder, and counts an event listed twice once', () => {
    const events = [event({ id: '1' }), event({ id: '1' }), event({ id: '2', name: 'Urban Biking (SMCTA)' })];
    expect(ids(pickClasses(events, { ...RANGE, funder: 'VTA' }).classes)).toEqual(['1']);
    expect(pickClasses(events, { ...RANGE, funder: 'VTA' }).others).toEqual([]);
  });
});

describe('planRun', () => {
  const cls = (id, date, n) => ({ id, date, attendees: Array.from({ length: n }, (_, i) => ({ id: String(i) })) });
  const classes = [cls('1', '2024-01-01', 3), cls('2', '2024-01-02', 3), cls('3', '2024-01-02', 3), cls('4', '2024-01-03', 1)];
  it('counts each event and its attendees', () => {
    expect(planRun(classes, 100)).toEqual({ run: classes, deliveries: 14, nextFrom: null });
  });
  it('never splits a day, so the next run can start from a date', () => {
    expect(planRun(classes, 8)).toEqual({ run: [classes[0]], deliveries: 4, nextFrom: '2024-01-02' });
  });
  it('loads a first day that is over the limit by itself', () => {
    expect(planRun(classes.slice(1), 2)).toMatchObject({ deliveries: 8, nextFrom: '2024-01-03' });
  });
});

describe('the arguments', () => {
  it('refuses a flag it does not know', () => {
    expect(() => checkFlags(['--form', '2024-01-01'])).toThrow('unknown argument "--form"');
    expect(() => checkFlags(['--from', '2024-01-01', '--apply'])).not.toThrow();
  });
  it('checks dates, ids and counts', () => {
    expect(parseDay('2024-02-29', '--from')).toBe('2024-02-29');
    expect(() => parseDay('2025-02-29', '--from')).toThrow('--from');
    expect(parseIds('1, 2', '--also')).toEqual(['1', '2']);
    expect(parseIds(null, '--also')).toEqual([]);
    expect(() => parseIds('1,x', '--also')).toThrow('--also');
    expect(() => parseCount('0', '--max', 1)).toThrow('--max');
    expect(pacificDate('not a date')).toBeNull();
  });
});
