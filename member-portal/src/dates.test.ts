import { describe, it, expect } from 'vitest';
import { formatLongDateInLosAngeles, formatShortDate, todayInLosAngeles, yearInLosAngeles } from './dates';

describe('formatShortDate', () => {
  it('formats an ISO date as "Mon D, YYYY"', () => {
    expect(formatShortDate('2024-03-03')).toBe('Mar 3, 2024');
  });

  it('does not zero-pad the day', () => {
    expect(formatShortDate('2024-03-14')).toBe('Mar 14, 2024');
  });

  it('does not shift by a day near a UTC midnight boundary', () => {
    expect(formatShortDate('2025-01-01')).toBe('Jan 1, 2025');
  });

  it('returns the raw text unchanged if it does not parse as a date', () => {
    expect(formatShortDate('not-a-date')).toBe('not-a-date');
  });
});

describe('todayInLosAngeles', () => {
  it('uses the Los Angeles calendar date', () => {
    expect(todayInLosAngeles(new Date('2027-01-01T07:30:00Z'))).toBe('2026-12-31');
    expect(todayInLosAngeles(new Date('2027-01-01T08:30:00Z'))).toBe('2027-01-01');
  });

  it('follows daylight saving time', () => {
    expect(todayInLosAngeles(new Date('2026-07-02T06:59:00Z'))).toBe('2026-07-01');
    expect(todayInLosAngeles(new Date('2026-07-02T07:00:00Z'))).toBe('2026-07-02');
  });
});

describe('yearInLosAngeles', () => {
  it('turns over at midnight in Los Angeles, not UTC', () => {
    expect(yearInLosAngeles(new Date('2027-01-01T00:00:00Z'))).toBe(2026);
    expect(yearInLosAngeles(new Date('2027-01-01T07:59:59Z'))).toBe(2026);
    expect(yearInLosAngeles(new Date('2027-01-01T08:00:00Z'))).toBe(2027);
  });
});

describe('formatLongDateInLosAngeles', () => {
  it('prints the Los Angeles date', () => {
    expect(formatLongDateInLosAngeles(new Date('2027-01-01T03:00:00Z'))).toBe('December 31, 2026');
    expect(formatLongDateInLosAngeles(new Date('2027-01-02T10:00:00Z'))).toBe('January 2, 2027');
  });
});
