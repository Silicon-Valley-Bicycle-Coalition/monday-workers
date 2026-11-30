import { describe, expect, it } from 'vitest';
import { formatGiftDollars, formatMemberUntil } from './format';

describe('formatGiftDollars', () => {
  it.each([
    ['50', '$50.00'],
    ['1,250.00', '$1,250.00'],
    ['$50', '$50.00'],
    ['1250.5', '$1,250.50'],
    [' 75 ', '$75.00'],
  ])('formats %j as %j', (input, expected) => {
    expect(formatGiftDollars(input)).toBe(expected);
  });

  it.each(['0', '', 'n/a', '-5', '  '])('gives an empty string for %j', (input) => {
    expect(formatGiftDollars(input)).toBe('');
  });
});

describe('formatMemberUntil', () => {
  it('formats an ISO date without shifting the day', () => {
    expect(formatMemberUntil('2026-08-12')).toBe('Aug 12, 2026');
    expect(formatMemberUntil('2027-01-01')).toBe('Jan 1, 2027');
  });

  it('gives an empty string for blank or unreadable input', () => {
    expect(formatMemberUntil('')).toBe('');
    expect(formatMemberUntil('soon')).toBe('');
  });
});
