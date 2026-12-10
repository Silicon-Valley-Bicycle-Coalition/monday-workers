import { describe, it, expect } from 'vitest';
import { planLinks, wantsLink, words, type LinkCandidate, type LinkInput } from './link';
import type { TrackerRow } from './types';

const NOW = new Date('2026-12-10T20:00:00Z');

function row(over: Partial<TrackerRow & { name: string }> = {}): TrackerRow & { name: string } {
  return {
    itemId: '1', name: '2026-12-08 Smart Cycling 1 (VTA) - in-person', date: '2026-12-08', status: 'Reporting', funder: 'VTA',
    eventItemIds: [], cells: { registered: null, checkedIn: null, noShows: null }, ...over,
  };
}

function ev(over: Partial<LinkCandidate> = {}): LinkCandidate {
  return {
    itemId: '900', name: 'Smart Cycling Part 1 - Everyday Riding with Stanford Health Care (VTA)', active: true, eventbriteId: 'eb1',
    program: 'Public', status: 'Completed', date: '2026-12-08', end: '2026-12-08', grant: '', ...over,
  };
}

function input(rows: LinkInput['rows'], events: LinkCandidate[], over: Partial<LinkInput> = {}): LinkInput {
  const candidatesByDate = new Map<string, LinkCandidate[]>();
  for (const e of events) candidatesByDate.set(e.date, [...(candidatesByDate.get(e.date) ?? []), e]);
  return { rows, candidatesByDate, linkedBefore: new Set(), skipStatusLabels: ['Cancelled'], volunteerPrograms: ['Volunteering'], startDate: '2026-11-24', now: NOW, ...over };
}

describe('words', () => {
  it('drops dates, numbers, funders and words every class shares', () => {
    expect([...words('2026-12-03 Winter Biking (VTA) - in-person')]).toEqual(['winter', 'biking']);
    expect([...words('LyftBike Bikeshare Basics')]).toEqual(['lyftbike', 'bikeshare', 'basics']);
  });
});

describe('planLinks', () => {
  it('links a row to the one event that day holding every word of its name', () => {
    const plan = planLinks(input([row()], [ev()]));
    expect(plan).toEqual({ links: [{ trackerItemId: '1', eventItemId: '900' }], warnings: [] });
  });

  it('links the Winter Biking row seen on the live board, and leaves Lyft (not a word of LyftBike) blank', () => {
    const rows = [
      row({ itemId: 'a', name: '2026-12-17 Lyft Bike Basics (Lyft) - virtual', date: '2026-12-17' }),
      row({ itemId: 'b', name: '2026-12-03 Winter Biking (VTA) - in-person', date: '2026-12-03' }),
    ];
    const events = [ev({ itemId: 'x', name: 'LyftBike Bikeshare Basics', date: '2026-12-17', status: 'Upcoming' }), ev({ itemId: 'y', name: 'Winter Biking Class (VTA)', date: '2026-12-03' })];
    expect(planLinks(input(rows, events)).links).toEqual([{ trackerItemId: 'b', eventItemId: 'y' }]);
  });

  it('leaves a row blank when the only event that day lacks its words', () => {
    const rows = [row({ name: '2027-02-02 SJSU Bay Pass Tabling', date: '2027-02-02' })];
    expect(planLinks(input(rows, [ev({ name: 'Holiday Lights Ride', date: '2027-02-02' })])).links).toEqual([]);
  });

  it('picks the one event that day holding every word of the row', () => {
    const rows = [row({ name: '2026-12-08 Active 101 Infrastructure Ride', date: '2026-12-08' })];
    const events = [
      ev({ itemId: 'summit', name: '16th Silicon Valley Bike Summit' }),
      ev({ itemId: 'pool', name: 'Bike Summit: Bike Pool from Millbrae BART' }),
      ev({ itemId: 'ride', name: '2026 Bike Summit: Active 101 Infrastructure Ride' }),
    ];
    expect(planLinks(input(rows, events)).links).toEqual([{ trackerItemId: '1', eventItemId: 'ride' }]);
  });

  it('warns and links nothing on a tie', () => {
    const events = [ev({ itemId: 'a', name: 'Smart Cycling Part 1 (VTA)' }), ev({ itemId: 'b', name: 'Smart Cycling Part 1 online (VTA)' })];
    const plan = planLinks(input([row()], events));
    expect(plan.links).toEqual([]);
    expect(plan.warnings).toEqual([expect.stringContaining('2 events on 2026-12-08')]);
  });

  it('warns and links nothing when two rows want the same event', () => {
    const plan = planLinks(input([row({ itemId: '1' }), row({ itemId: '2' })], [ev()]));
    expect(plan.links).toEqual([]);
    expect(plan.warnings).toEqual(['event 900: rows 1, 2 all match it; link it by hand']);
  });

  describe('every word of the row', () => {
    const on = (rowName: string, eventName: string) =>
      planLinks(input([row({ name: `2027-01-04 ${rowName}`, date: '2027-01-04' })], [ev({ name: eventName, date: '2027-01-04' })])).links;
    const linked = [{ trackerItemId: '1', eventItemId: '900' }];

    it('leaves Biking Basics blank next to E-Bike Basics', () => expect(on('Biking Basics', 'E-Bike Basics')).toEqual([]));
    it('links Learn to Ride to an Adult Learn to Ride event', () =>
      expect(on('Learn to Ride (VTA) - in-person', 'Adult Learn to Ride - Sunnyvale')).toEqual(linked));
    it('leaves a Lyft ride blank next to a group ride', () => expect(on('Lyft Bikes (ride)', 'Saturday Group Ride')).toEqual([]));
    it('links Winter Biking to Winter Biking', () => expect(on('Winter Biking', 'Winter Biking')).toEqual(linked));
    it('links nothing to a row with no words of its own', () => expect(on('Bike Class (VTA)', 'Bike Class')).toEqual([]));
  });

  describe('part numbers', () => {
    const part1 = (over: Partial<TrackerRow & { name: string }> = {}) =>
      row({ name: '2027-01-04 Smart Cycling Part 1 (VTA) - in-person', date: '2027-01-04', ...over });
    const on = (name: string) => ev({ name, date: '2027-01-04' });

    it('leaves a Part 1 row blank when the only event that day is Part 2', () => {
      expect(planLinks(input([part1()], [on('Smart Cycling Part 2')])).links).toEqual([]);
    });

    it('links a Part 1 row to an event numbered 1 without the word Part', () => {
      expect(planLinks(input([part1()], [on('Smart Cycling 1')])).links).toEqual([{ trackerItemId: '1', eventItemId: '900' }]);
    });

    it('lets a number on only one side through', () => {
      const rows = [row({ name: '2027-01-04 Winter Biking', date: '2027-01-04' })];
      expect(planLinks(input(rows, [on('Winter Biking 2027')])).links).toEqual([{ trackerItemId: '1', eventItemId: '900' }]);
    });
  });

  it('skips volunteer, canceled, archived, non-Eventbrite and already-linked events', () => {
    const taken = row({ itemId: 'other', eventItemIds: ['e5'], date: '2026-11-30' });
    const events = [
      ev({ itemId: 'e1', program: 'Volunteering' }),
      ev({ itemId: 'e2', status: 'Canceled' }),
      ev({ itemId: 'e3', active: false }),
      ev({ itemId: 'e4', eventbriteId: '' }),
      ev({ itemId: 'e5' }),
    ];
    expect(planLinks(input([row(), taken], events)).links).toEqual([]);
  });

  it('matches only an event that starts on the row’s Date, not a month-long one spanning it', () => {
    const rows = [row({ name: '2027-01-05 Get Ready for Bike to Wherever Days (SRP)', date: '2027-01-05' })];
    const events = [ev({ name: 'Pledge to Ride: Bike to Wherever Days 2027', date: '2027-01-01', end: '2027-01-31' })];
    const candidatesByDate = new Map([['2027-01-05', events]]);
    expect(planLinks({ ...input(rows, []), candidatesByDate }).links).toEqual([]);
  });
});

describe('wantsLink', () => {
  const base = { linkedBefore: new Set<string>(), skipStatusLabels: ['Cancelled'], startDate: '2026-11-24', now: NOW };
  it('takes a blank, dated, recent row', () => expect(wantsLink(row(), base)).toBe(true));
  it('leaves a linked row', () => expect(wantsLink(row({ eventItemIds: ['9'] }), base)).toBe(false));
  it('leaves a row a person unlinked', () => expect(wantsLink(row(), { ...base, linkedBefore: new Set(['1']) })).toBe(false));
  it('leaves a Cancelled row', () => expect(wantsLink(row({ status: 'Cancelled' }), base)).toBe(false));
  it('leaves a row before startDate', () => expect(wantsLink(row({ date: '2026-11-21' }), base)).toBe(false));
  it('leaves a frozen row', () => expect(wantsLink(row({ date: '2026-11-24' }), { ...base, now: new Date('2027-01-10T20:00:00Z') })).toBe(false));
  it('leaves a row more than 60 days out', () => expect(wantsLink(row({ date: '2027-02-10' }), base)).toBe(false));
  it('takes a row 60 days out', () => expect(wantsLink(row({ date: '2027-02-08' }), base)).toBe(true));
});
