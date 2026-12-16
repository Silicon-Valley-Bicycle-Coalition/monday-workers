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

function block(dates: string[], net: number, headerError: string | null = null, periodEnding = '2026-11-30'): ParsedBlock {
  return {
    disbursementId: 'D1', periodEnding, currency: 'USD', paymentMethod: 'EFT',
    charityName: 'X', rows: dates.map(row), reportedGrossTotal: net, reportedNetTotal: net,
    sumMismatch: false, headerError, lines: [],
  };
}

describe('workbookName', () => {
  it('uses the disbursement date and the net total', () => {
    expect(workbookName(block(['2026-11-30'], 1498.16), 'Benevity')).toBe('261130 Benevity 1498.16.xlsx');
  });
  it('uses the disbursement date, not a donation date (staff enter that date in QuickBooks)', () => {
    expect(workbookName(block(['2026-09-08', '2026-11-16', '2026-10-05'], 1498.16, null, '2026-11-18'), 'Benevity'))
      .toBe('261118 Benevity 1498.16.xlsx');
  });
  it('is null when the block has no disbursement date', () => {
    expect(workbookName(block(['2026-11-30'], 1, null, ''), 'Benevity')).toBeNull();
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
