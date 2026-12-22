import { describe, it, expect } from 'vitest';
import { monthsShorter } from './membershipTerm';

const change = { fromISO: '2027-01-01', termMonths: 12, previousTermMonths: 13 };

describe('monthsShorter', () => {
  it('reads the term from Member Until alone outside the overlap', () => {
    expect(monthsShorter('2027-12-31', '', change)).toBe(0); // 2026-11-30 + 13
    expect(monthsShorter('2028-02-01', '', change)).toBe(1); // 2027-02-01 + 12
  });

  it('in the overlap, is a new term only when the last gift accounts for Member Until', () => {
    expect(monthsShorter('2028-01-01', '2027-01-01', change)).toBe(1);
    expect(monthsShorter('2028-01-31', '2027-01-31', change)).toBe(1);
    expect(monthsShorter('2028-01-01', '2026-12-01', change)).toBe(0);
    expect(monthsShorter('2028-01-31', '2026-12-31', change)).toBe(0);
    expect(monthsShorter('2028-01-31', '2027-01-02', change)).toBe(0); // 2026-12-31 + 13 set it
    expect(monthsShorter('2028-01-15', '', change)).toBe(0);
  });

  it('is 0 with no change', () => {
    expect(monthsShorter('2029-01-01', '2028-01-01', null)).toBe(0);
    expect(monthsShorter('2029-01-01', '2028-01-01', undefined)).toBe(0);
  });

  it('adds months as donation-rollups does: Feb 29 rolls to Mar 1', () => {
    const leap = { fromISO: '2028-02-29', termMonths: 12, previousTermMonths: 13 };
    expect(monthsShorter('2029-03-01', '2028-02-29', leap)).toBe(1);
    expect(monthsShorter('2029-02-28', '2028-02-29', leap)).toBe(0);
  });
});
