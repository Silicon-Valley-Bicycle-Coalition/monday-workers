import { describe, it, expect } from 'vitest';
import { agreedTimes, formatHour, hourValueJson, parseHourValue, rowShiftHours, shiftInstants } from './rowShift';
import type { ShiftRow } from './rowShift';

const h = (hour: number, minute = 0) => ({ hour, minute });
const row = (status: string, start: ReturnType<typeof h> | null, end: ReturnType<typeof h> | null): ShiftRow => ({ shift: 'Setup', status, start, end });

describe('parseHourValue', () => {
  it('reads the stored hour JSON', () => {
    expect(parseHourValue('{"hour":8,"minute":0}')).toEqual({ hour: 8, minute: 0 });
  });
  it('gives null for null, junk and out-of-range values', () => {
    expect(parseHourValue(null)).toBeNull();
    expect(parseHourValue('')).toBeNull();
    expect(parseHourValue('not json')).toBeNull();
    expect(parseHourValue('{"hour":25,"minute":0}')).toBeNull();
    expect(parseHourValue('{"hour":8,"minute":60}')).toBeNull();
    expect(parseHourValue('{"hour":-1,"minute":0}')).toBeNull();
    expect(parseHourValue('{"hour":"8","minute":0}')).toBeNull();
    expect(parseHourValue('{"hour":8.5,"minute":0}')).toBeNull();
    expect(parseHourValue('null')).toBeNull();
  });
});

describe('hourValueJson', () => {
  it('is the column value Monday takes', () => {
    expect(hourValueJson(h(13, 15))).toEqual({ hour: 13, minute: 15 });
  });
});

describe('shiftInstants', () => {
  it('puts wall times on the listing start date in Pacific time', () => {
    expect(shiftInstants('2026-06-13T15:00:00Z', h(12), h(16))).toEqual({ startsAt: '2026-06-13T19:00:00.000Z', endsAt: '2026-06-13T23:00:00.000Z' });
  });
  it('moves the end to the next day when it is not after the start', () => {
    expect(shiftInstants('2026-06-13T15:00:00Z', h(20), h(0, 30)).endsAt).toBe('2026-06-14T07:30:00.000Z');
    expect(shiftInstants('2026-06-13T15:00:00Z', h(8), h(8)).endsAt).toBe('2026-06-14T15:00:00.000Z');
  });
  it('uses the Pacific date even when the listing start is the next UTC day', () => {
    expect(shiftInstants('2026-06-14T00:00:00Z', h(18), h(20)).startsAt).toBe('2026-06-14T01:00:00.000Z');
  });
  it('uses standard time in winter', () => {
    expect(shiftInstants('2026-11-02T16:00:00Z', h(8), h(12)).startsAt).toBe('2026-11-02T16:00:00.000Z');
  });
  it('handles the DST change days', () => {
    // 2026-03-08: clocks go forward at 2 AM; 9 AM is PDT (UTC-7).
    expect(shiftInstants('2026-03-08T18:00:00Z', h(9), h(10)).startsAt).toBe('2026-03-08T16:00:00.000Z');
    // 2026-11-01: clocks go back at 2 AM; 9 AM is PST (UTC-8).
    expect(shiftInstants('2026-11-01T18:00:00Z', h(9), h(10)).startsAt).toBe('2026-11-01T17:00:00.000Z');
  });
});

describe('rowShiftHours', () => {
  it('is the shift length, past midnight included', () => {
    expect(rowShiftHours('2026-06-13T15:00:00Z', h(20), h(0, 30), 8)).toBe(4.5);
  });
  it('caps at the per-day cap once', () => {
    expect(rowShiftHours('2026-06-13T15:00:00Z', h(6), h(18), 8)).toBe(8);
    expect(rowShiftHours('2026-06-13T15:00:00Z', h(0), h(0), 8)).toBe(8);
  });
  it('rounds to two decimals', () => {
    expect(rowShiftHours('2026-06-13T15:00:00Z', h(8), h(8, 20), 8)).toBe(0.33);
  });
  it('throws on a non-positive cap', () => {
    expect(() => rowShiftHours('2026-06-13T15:00:00Z', h(8), h(12), 0)).toThrow(/cap/);
    expect(() => rowShiftHours('2026-06-13T15:00:00Z', h(8), h(12), Number.NaN)).toThrow(/cap/);
  });
});

describe('agreedTimes', () => {
  it('is none with no rows', () => {
    expect(agreedTimes([])).toEqual({ kind: 'none' });
  });
  it('ignores Canceled rows', () => {
    const rows = [row('Registered', h(8), h(12)), row('Canceled', h(9), h(13)), row('Registered', h(8), h(12))];
    expect(agreedTimes(rows)).toEqual({ kind: 'agreed', start: h(8), end: h(12) });
  });
  it('ignores half-set rows', () => {
    expect(agreedTimes([row('Registered', h(8), null), row('Registered', null, h(12))])).toEqual({ kind: 'none' });
    expect(agreedTimes([row('Registered', h(8), null), row('Registered', h(9), h(13))])).toEqual({ kind: 'agreed', start: h(9), end: h(13) });
  });
  it('lists each differing pair once, in first-seen order', () => {
    const rows = [row('Registered', h(9), h(13)), row('Registered', h(8), h(12)), row('Registered', h(9), h(13)), row('Registered', h(8), h(12))];
    expect(agreedTimes(rows)).toEqual({ kind: 'conflict', pairs: [{ start: h(9), end: h(13) }, { start: h(8), end: h(12) }] });
  });
});

describe('formatHour', () => {
  it('formats on a 12-hour clock', () => {
    expect(formatHour(h(0, 30))).toBe('12:30 AM');
    expect(formatHour(h(8))).toBe('8:00 AM');
    expect(formatHour(h(12, 30))).toBe('12:30 PM');
    expect(formatHour(h(23, 5))).toBe('11:05 PM');
  });
});
