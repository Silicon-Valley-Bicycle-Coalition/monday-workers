import { describe, it, expect } from 'vitest';
import { workbookName } from './name';
import type { ParsedBlock, ParsedRow } from '../parse/report';

function row(donationDate: string): ParsedRow {
  return {
    company: 'Acme', donorFirstName: 'A', donorLastName: 'B', email: '', donationDate,
    transactionId: 'T', donationFrequency: '', currency: 'USD',
    totalDonationToBeAcknowledged: 1, matchAmount: 0, notes: '',
  };
}

function block(dates: string[], net: number, headerError: string | null = null): ParsedBlock {
  return {
    disbursementId: 'D1', periodEnding: '2026-12-01', currency: 'USD', paymentMethod: 'EFT',
    charityName: 'X', rows: dates.map(row), reportedGrossTotal: net, reportedNetTotal: net,
    sumMismatch: false, headerError, lines: [],
  };
}

describe('workbookName', () => {
  it('uses the donation date and the net total', () => {
    expect(workbookName(block(['2026-11-30'], 1498.16), 'Benevity')).toBe('261130 Benevity 1498.16.xlsx');
  });
  it('uses the latest donation date', () => {
    expect(workbookName(block(['2026-11-28', '2026-11-30', '2026-11-29'], 1498.16), 'Benevity')).toMatch(/^261130 /);
  });
  it('pads the net to two decimals', () => {
    expect(workbookName(block(['2026-11-30'], 1498.4), 'Benevity')).toBe('261130 Benevity 1498.40.xlsx');
  });
  it('has no thousands separator', () => {
    expect(workbookName(block(['2026-11-30'], 12799.1), 'Benevity')).toBe('261130 Benevity 12799.10.xlsx');
  });
  it('is null for a header error', () => {
    expect(workbookName(block(['2026-11-30'], 1, 'bad'), 'Benevity')).toBeNull();
  });
  it('is null for a block with no rows', () => {
    expect(workbookName(block([], 1), 'Benevity')).toBeNull();
  });
});
