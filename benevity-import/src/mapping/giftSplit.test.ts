import { describe, it, expect } from 'vitest';
import { splitRowIntoGifts, type GiftSpec } from './giftSplit';
import type { ParsedRow } from '../parse/report';
import type { BenevityImportConfig } from '../types';

function fakeConfig(): BenevityImportConfig {
  return {
    box: null,
    monday: { apiUrl: '', boards: { donations: 1, organizations: 1, people: 1, affiliations: 1, benevityUploads: 1 } },
    benevityImport: {
      minDisbursementDate: '2026-07-01',
      donationsColumns: {
        donor: 'donor_col',
        matchedBy: 'matched_by_col',
        amount: 'amount_col',
        date: 'date_col',
        disbursementDate: 'disbursement_date_col',
        fiscalYearEnding: 'fy_col',
        status: 'status_col',
        giftType: 'gift_type_col',
        anonymousDonor: 'anon_col',
        transactionId: 'txn_col',
      },
      organizationsNameColumn: 'name',
      peopleColumns: {} as never,
      affiliationsColumns: {} as never,
      affiliationsCurrentLabel: 'Current',
      uploadsBoard: {} as never,
      organizationAliases: {},
      rawRowRetentionDays: 90,
      unresolvedRowRetentionDays: 365,
    },
  };
}

function fakeRow(overrides: Partial<ParsedRow> = {}): ParsedRow {
  return {
    company: 'Acme, Inc.',
    donorFirstName: 'Jordan',
    donorLastName: 'Rivera',
    email: 'jordan@acme.example',
    donationDate: '2025-12-06',
    transactionId: 'TXN001',
    donationFrequency: 'One Time',
    currency: 'USD',
    totalDonationToBeAcknowledged: 50,
    matchAmount: 100,
    notes: '',
    ...overrides,
  };
}

describe('splitRowIntoGifts', () => {
  it('produces both an employee gift and a company match when both amounts are positive', () => {
    const gifts = splitRowIntoGifts(
      { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      fakeConfig()
    );
    expect(gifts).toHaveLength(2);
    expect(gifts.map((g) => g.transactionId)).toEqual(['TXN001', 'TXN001-match']);
  });

  it('writes each gift\'s OWN (correctly suffixed) transaction id to the Benevity Transaction ID column — not just the lookup key', () => {
    // The lookup key (GiftSpec.transactionId, asserted above) and the WRITTEN column value are
    // two different things; a bug that gets the key right but writes row.transactionId to both
    // gifts' columns would pass the test above while breaking the consumer's per-gift pre-create
    // lookup for the match gift (spec: Idempotency, "<id>-match").
    const config = fakeConfig();
    const [employeeGift, matchGift] = splitRowIntoGifts(
      { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      config
    ) as [GiftSpec, GiftSpec];
    expect(employeeGift.columnValues[config.benevityImport.donationsColumns.transactionId]).toBe('TXN001');
    expect(matchGift.columnValues[config.benevityImport.donationsColumns.transactionId]).toBe('TXN001-match');
  });

  it('prefixes an item name that would read as a formula in a spreadsheet export', () => {
    const gifts = splitRowIntoGifts(
      { row: fakeRow({ donorFirstName: '=HYPERLINK("x")', company: '@Acme' }), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      fakeConfig()
    );
    expect(gifts.map((g) => g.itemName)).toEqual([
      `'=HYPERLINK("x") Rivera - Donation 2025-12-06 (Benevity)`,
      `'@Acme - Employer Matching =HYPERLINK("x") Rivera 2025-12-06`,
    ]);
  });

  it('produces only the employee gift when there is no match amount', () => {
    const gifts = splitRowIntoGifts(
      { row: fakeRow({ matchAmount: 0 }), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      fakeConfig()
    );
    expect(gifts).toHaveLength(1);
    expect(gifts[0]!.transactionId).toBe('TXN001'); // guarded by toHaveLength(1) above
  });

  it('produces only the company match when there is no employee amount', () => {
    const gifts = splitRowIntoGifts(
      {
        row: fakeRow({ totalDonationToBeAcknowledged: 0 }),
        disbursementPeriodEnding: '2025-12-16',
        organizationItemId: '99',
        personItemId: '5',
      },
      fakeConfig()
    );
    expect(gifts).toHaveLength(1);
    expect(gifts[0]!.transactionId).toBe('TXN001-match'); // guarded by toHaveLength(1) above
  });

  it('writes Gift Type as text and Status as a label, and Matched By only on the match gift', () => {
    const config = fakeConfig();
    // fakeRow() defaults both amounts positive, so both the employee and match gift are produced
    // (see "produces both an employee gift and a company match" above)
    const [employeeGift, matchGift] = splitRowIntoGifts(
      { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      config
    ) as [GiftSpec, GiftSpec];
    expect(employeeGift.columnValues[config.benevityImport.donationsColumns.giftType]).toBe('Donation');
    expect(employeeGift.columnValues[config.benevityImport.donationsColumns.status]).toEqual({ label: 'Received' });
    expect(employeeGift.columnValues[config.benevityImport.donationsColumns.matchedBy]).toBeUndefined();
    expect(matchGift.columnValues[config.benevityImport.donationsColumns.giftType]).toBe('Matching Donation');
    expect(matchGift.columnValues[config.benevityImport.donationsColumns.matchedBy]).toEqual({ item_ids: [99] });
  });

  it('writes the disbursement Period Ending separately from the row Donation Date', () => {
    const config = fakeConfig();
    // fakeRow() defaults both amounts positive, so the employee gift is always produced first
    const [gift] = splitRowIntoGifts(
      { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
      config
    ) as [GiftSpec, ...GiftSpec[]];
    expect(gift.columnValues[config.benevityImport.donationsColumns.date]).toEqual({ date: '2025-12-06' });
    expect(gift.columnValues[config.benevityImport.donationsColumns.disbursementDate]).toEqual({ date: '2025-12-16' });
  });

  it('checks Anonymous Donor and omits Donor when no person is resolved', () => {
    const config = fakeConfig();
    // fakeRow() defaults both amounts positive, so the employee gift is always produced first
    const [gift] = splitRowIntoGifts(
      { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: null },
      config
    ) as [GiftSpec, ...GiftSpec[]];
    expect(gift.columnValues[config.benevityImport.donationsColumns.anonymousDonor]).toEqual({ checked: 'true' });
    expect(gift.columnValues[config.benevityImport.donationsColumns.donor]).toBeUndefined();
    expect(gift.itemName).toContain('Anonymous');
  });

  it('computes Fiscal Year Ending from the Donation Date and writes it as text', () => {
    const config = fakeConfig();
    // fakeRow() defaults both amounts positive, so the employee gift is always produced first
    const [gift] = splitRowIntoGifts(
      {
        row: fakeRow({ donationDate: '2026-08-01' }),
        disbursementPeriodEnding: '2026-08-15',
        organizationItemId: '99',
        personItemId: '5',
      },
      config
    ) as [GiftSpec, ...GiftSpec[]];
    expect(gift.columnValues[config.benevityImport.donationsColumns.fiscalYearEnding]).toBe('2027');
  });
  describe('matchDonor', () => {
    function configWith(matchDonor: 'person' | 'organization' | undefined): BenevityImportConfig {
      const config = fakeConfig();
      if (matchDonor !== undefined) config.benevityImport.matchDonor = matchDonor;
      return config;
    }

    it.each([undefined, 'person'] as const)('keeps the employee as the match Donor when matchDonor is %s', (matchDonor) => {
      const config = configWith(matchDonor);
      const cols = config.benevityImport.donationsColumns;
      const [, matchGift] = splitRowIntoGifts(
        { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
        config
      ) as [GiftSpec, GiftSpec];
      expect(matchGift.columnValues[cols.donor]).toEqual({ item_ids: [5] });
      expect(matchGift.columnValues[cols.matchedBy]).toEqual({ item_ids: [99] });
    });

    it('makes the company the match Donor, keeps it in Matched By, and leaves the employee gift alone', () => {
      const config = configWith('organization');
      const cols = config.benevityImport.donationsColumns;
      const [employeeGift, matchGift] = splitRowIntoGifts(
        { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: '5' },
        config
      ) as [GiftSpec, GiftSpec];
      expect(employeeGift.columnValues[cols.donor]).toEqual({ item_ids: [5] });
      expect(matchGift.columnValues[cols.donor]).toEqual({ item_ids: [99] });
      expect(matchGift.columnValues[cols.matchedBy]).toEqual({ item_ids: [99] });
      expect(matchGift.columnValues[cols.anonymousDonor]).toEqual({ checked: 'false' });
      expect(matchGift.itemName).toBe('Acme, Inc. - Employer Matching Jordan Rivera 2025-12-06');
    });

    it('credits the company on a match from an anonymous employee, whose own gift stays Anonymous', () => {
      const config = configWith('organization');
      const cols = config.benevityImport.donationsColumns;
      const [employeeGift, matchGift] = splitRowIntoGifts(
        { row: fakeRow(), disbursementPeriodEnding: '2025-12-16', organizationItemId: '99', personItemId: null },
        config
      ) as [GiftSpec, GiftSpec];
      expect(employeeGift.columnValues[cols.donor]).toBeUndefined();
      expect(employeeGift.columnValues[cols.anonymousDonor]).toEqual({ checked: 'true' });
      expect(matchGift.columnValues[cols.donor]).toEqual({ item_ids: [99] });
      expect(matchGift.columnValues[cols.anonymousDonor]).toEqual({ checked: 'false' });
      expect(matchGift.itemName).toContain('Anonymous');
    });
  });
  describe('giftDate', () => {
    it('writes the Period Ending to Date, and computes the fiscal year from it, with giftDate disbursement', () => {
      const config = fakeConfig();
      config.benevityImport.giftDate = 'disbursement';
      const cols = config.benevityImport.donationsColumns;
      // Donation Date in FY2026 (ends June 2026), Period Ending in FY2027: the fiscal year follows Date.
      const gifts = splitRowIntoGifts(
        { row: fakeRow({ donationDate: '2026-06-20' }), disbursementPeriodEnding: '2026-07-08', organizationItemId: '99', personItemId: '5' },
        config
      );
      expect(gifts).toHaveLength(2);
      for (const gift of gifts) {
        expect(gift.columnValues[cols.date]).toEqual({ date: '2026-07-08' });
        expect(gift.columnValues[cols.disbursementDate]).toEqual({ date: '2026-07-08' });
        expect(gift.columnValues[cols.fiscalYearEnding]).toBe('2027');
        expect(gift.itemName).toContain('2026-06-20');
      }
    });

    it.each([undefined, 'donation'] as const)('keeps the Donation Date in Date when giftDate is %s', (giftDate) => {
      const config = fakeConfig();
      if (giftDate !== undefined) config.benevityImport.giftDate = giftDate;
      const cols = config.benevityImport.donationsColumns;
      const [gift] = splitRowIntoGifts(
        { row: fakeRow({ donationDate: '2026-06-20' }), disbursementPeriodEnding: '2026-07-08', organizationItemId: '99', personItemId: '5' },
        config
      ) as [GiftSpec, ...GiftSpec[]];
      expect(gift.columnValues[cols.date]).toEqual({ date: '2026-06-20' });
      expect(gift.columnValues[cols.fiscalYearEnding]).toBe('2026');
    });
  });
});
