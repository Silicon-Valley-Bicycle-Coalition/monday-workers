import { describe, it, expect } from 'vitest';
import { summarizeShifts, shiftFacts } from './shifts';
import type { RosterEntry } from './plan';
import type { EventRow } from '../types';

const t = (hour: number, minute = 0) => ({ hour, minute });

function vol(id: string, shift: string, over: Partial<RosterEntry> = {}): RosterEntry {
  return { registrationId: id, attendance: 'Registered', role: 'Volunteer', email: `${id}@v.org`, firstName: id, name: id, shift, start: t(8), end: t(12), ...over };
}

const event = { eventId: 'e1', startsAt: '2026-11-14T16:00:00.000Z', endsAt: '2026-11-14T22:00:00.000Z' } as EventRow;

describe('summarizeShifts', () => {
  it('with no counted rows: no times, no conflict, every row blank', () => {
    const [s] = summarizeShifts([vol('a', 'AM', { start: null, end: null }), vol('b', 'AM', { start: t(8), end: null })]);
    expect(s).toEqual({ shift: 'AM', label: 'AM', recipients: 2, blankRows: 2, startTime: null, endTime: null, conflict: null });
  });

  it('formats agreed times', () => {
    const [s] = summarizeShifts([vol('a', 'AM', { start: t(12), end: t(16, 30) }), vol('b', 'AM', { start: t(12), end: t(16, 30) })]);
    expect(s).toMatchObject({ startTime: '12:00 PM', endTime: '4:30 PM', blankRows: 0, conflict: null });
  });

  it('lists both pairs of a conflict', () => {
    const [s] = summarizeShifts([vol('a', 'AM'), vol('b', 'AM', { start: t(9), end: t(13) })]);
    expect(s).toMatchObject({ startTime: null, endTime: null, conflict: ['8:00 AM–12:00 PM', '9:00 AM–1:00 PM'] });
  });

  it('leaves Canceled rows out of recipients and blankRows, and blank emails out of recipients', () => {
    const [s] = summarizeShifts([vol('a', 'AM'), vol('b', 'AM', { attendance: 'Canceled', start: null }), vol('c', 'AM', { email: ' ' })]);
    expect(s).toMatchObject({ recipients: 1, blankRows: 0 });
  });

  it('labels a blank ticket type and sorts by label', () => {
    expect(summarizeShifts([vol('a', 'PM'), vol('b', ''), vol('c', 'AM')]).map((s) => s.label)).toEqual(['(no ticket type)', 'AM', 'PM']);
  });
});

describe('shiftFacts', () => {
  it('gives the agreed instants on the listing date, next day past midnight', () => {
    const f = shiftFacts(event, [vol('a', 'Night', { start: t(22), end: t(2) })], 'Night');
    expect(f).toEqual({ startsAt: '2026-11-15T06:00:00.000Z', endsAt: '2026-11-15T10:00:00.000Z', conflict: null });
  });

  it('falls back to the listing times when nothing is agreed', () => {
    expect(shiftFacts(event, [vol('a', 'AM', { start: null })], 'AM')).toEqual({ startsAt: event.startsAt, endsAt: event.endsAt, conflict: null });
  });

  it('with no listing start returns null times and no conflict', () => {
    const none = { ...event, startsAt: null, endsAt: null } as EventRow;
    expect(shiftFacts(none, [vol('a', 'AM')], 'AM')).toEqual({ startsAt: null, endsAt: null, conflict: null });
  });

  it('words a conflict as the claim refusal', () => {
    const f = shiftFacts(event, [vol('a', 'AM'), vol('b', 'AM', { start: t(9), end: t(13) })], 'AM');
    expect(f.conflict).toBe('Shift "AM" has different times on its rows (8:00 AM–12:00 PM, 9:00 AM–1:00 PM), so no emails can be sent to it until they match.');
  });

  it('ignores other Shifts', () => {
    const f = shiftFacts(event, [vol('a', 'AM'), vol('b', 'PM', { start: t(9), end: t(13) })], 'AM');
    expect(f.conflict).toBeNull();
  });
});
