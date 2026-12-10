import { describe, it, expect } from 'vitest';
import { parseBenevityReport, transactionIdProblem, type ParsedBlock } from './report';

// Structure matches a real SVBC export verified 2026-09-15 (see benevity-import/README.md,
// Input format) — all names/amounts below are synthetic.
function block(opts: {
  disbursementId?: string;
  periodEnding?: string;
  currency?: string;
  rows?: string[];
  grossTotal?: string;
} = {}): string {
  const {
    disbursementId = 'ABC123',
    periodEnding = 'Tue 16 Dec 2025 0:00:00',
    currency = 'USD',
    rows = [
      '"Acme, Inc.",Silicon Valley Bicycle Coalition,2025-12-06T01:40:55Z,Jordan,Rivera,jordan@acme.example,Not shared by donor,Not shared by donor,Not shared by donor,94043,,,TXN001,One Time,USD,,BlueSnap,User Donation,50.00,100.00,0.00,0.00,',
    ],
    grossTotal = '150.00',
  } = opts;
  return [
    'Donations Report,',
    '"#-------------------------------------------",',
    'Charity Name,SILICON VALLEY BICYCLE COALITION',
    'Charity ID,840-770338658',
    `Period Ending,${periodEnding}`,
    `Currency,${currency}`,
    'Payment Method,EFT',
    `Disbursement ID,${disbursementId}`,
    'Note,Rounding may be applied to some values in this report.',
    '"#-------------------------------------------",',
    '',
    'Company,Project,Donation Date,Donor First Name,Donor Last Name,Email,Address,City,State/Province,Postal Code,Activity,Comment,Transaction ID,Donation Frequency,Currency,Project Remote ID,Source,Reason,Total Donation to be Acknowledged,Match Amount,Cause Support Fee,Merchant Fee,Fee Comment',
    ...rows,
    `Totals,,,,,,,,,,,,,,,,,,${grossTotal},0.00,0.00,0.00`,
    `Total Donations (Gross),${grossTotal}`,
    'Check Fee,0.00',
    `Net Total Payment,${grossTotal}`,
    '',
  ].join('\n');
}

describe('parseBenevityReport', () => {
  it("exposes the block's source lines", () => {
    const csv = block();
    const [result] = parseBenevityReport(csv) as [ParsedBlock];
    const nonBlank = csv.split('\n').filter((l) => l.trim() !== '');
    expect(result.lines).toHaveLength(nonBlank.length);
    expect(result.lines[0]).toBe('Donations Report,');
    expect(result.lines.at(-1)).toMatch(/^Net Total Payment,/);
  });

  it('parses a single-disbursement block', () => {
    // block() always yields exactly one block (one "Donations Report" line)
    const [result] = parseBenevityReport(block()) as [ParsedBlock];
    expect(result.headerError).toBeNull();
    expect(result.disbursementId).toBe('ABC123');
    expect(result.periodEnding).toBe('2025-12-16');
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      company: 'Acme, Inc.',
      donorFirstName: 'Jordan',
      donorLastName: 'Rivera',
      email: 'jordan@acme.example',
      donationDate: '2025-12-06',
      transactionId: 'TXN001',
      currency: 'USD',
      totalDonationToBeAcknowledged: 50,
      matchAmount: 100,
    });
  });

  it('flags "Not shared by donor" through unchanged for the resolver to interpret', () => {
    const csv = block({
      rows: [
        '"Acme, Inc.",Project,2025-12-06T01:40:55Z,Not shared by donor,Not shared by donor,Not shared by donor,Not shared by donor,Not shared by donor,Not shared by donor,94043,,,TXN002,One Time,USD,,BlueSnap,User Donation,25.00,0.00,0.00,0.00,',
      ],
      grossTotal: '25.00',
    });
    // csv's rows fixture above has exactly one row
    const [result] = parseBenevityReport(csv) as [ParsedBlock];
    expect(result.rows[0]!.donorFirstName).toBe('Not shared by donor');
    expect(result.rows[0]!.email).toBe('Not shared by donor');
  });

  it('parses a row reported in a non-USD currency without rejecting it', () => {
    const csv = block({
      rows: [
        '"Acme, Inc.",Project,2025-12-06T01:40:55Z,Jordan,Rivera,jordan@acme.example,Not shared by donor,Not shared by donor,Not shared by donor,94043,,,TXN003,One Time,EUR,,BlueSnap,User Donation,120.00,240.00,0.00,0.00,',
      ],
      grossTotal: '360.00',
    });
    // csv's rows fixture above has exactly one row
    const [result] = parseBenevityReport(csv) as [ParsedBlock];
    expect(result.rows[0]!.currency).toBe('EUR');
  });

  it('flags a block whose row totals do not match its reported gross total', () => {
    const csv = block({ grossTotal: '999.00' });
    // block() always yields exactly one block
    const [result] = parseBenevityReport(csv) as [ParsedBlock];
    expect(result.sumMismatch).toBe(true);
  });

  it('does not flag a block whose row totals match its reported gross total', () => {
    // block() always yields exactly one block
    const [result] = parseBenevityReport(block()) as [ParsedBlock];
    expect(result.sumMismatch).toBe(false);
  });

  it('records a header error without throwing, for a block missing a required column', () => {
    const csv = block().replace('Transaction ID,', 'Txn Id Renamed,');
    // block() always yields exactly one block
    const [result] = parseBenevityReport(csv) as [ParsedBlock];
    expect(result.headerError).toMatch(/Transaction ID/);
    expect(result.rows).toEqual([]);
  });

  it.each([
    ['empty', '', /is empty/],
    ['a formula', '=HYPERLINK("x")', /starts with/],
    ['spaced', 'TXN 001', /space or control/],
  ])('refuses a block whose row has a Transaction ID that is %s, without quoting it', (_label, id, pattern) => {
    const row = `"Acme, Inc.",Silicon Valley Bicycle Coalition,2025-12-06T01:40:55Z,Jordan,Rivera,jordan@acme.example,,,,94043,,,${JSON.stringify(id).replace(/\\"/g, '""')},One Time,USD,,BlueSnap,User Donation,50.00,100.00,0.00,0.00,`;
    const [result] = parseBenevityReport(block({ rows: [row] })) as [ParsedBlock];
    expect(result.headerError).toMatch(pattern);
    expect(result.headerError).toMatch(/row 1/);
    if (id !== '') expect(result.headerError).not.toContain(id);
    expect(result.rows).toEqual([]);
  });

  it('parses a file bundling two disbursements into two independent blocks', () => {
    const csv = block({ disbursementId: 'FIRST01' }) + block({ disbursementId: 'SECOND02' });
    const results = parseBenevityReport(csv);
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.disbursementId)).toEqual(['FIRST01', 'SECOND02']);
  });

  it('a bad block in a bundle does not prevent the good block from parsing', () => {
    const bad = block({ disbursementId: 'BAD01' }).replace('Transaction ID,', 'Txn Id Renamed,');
    const good = block({ disbursementId: 'GOOD02' });
    const results = parseBenevityReport(bad + good);
    // bad + good always yields exactly 2 blocks (two "Donations Report" lines)
    expect(results[0]!.headerError).not.toBeNull();
    expect(results[1]!.headerError).toBeNull();
    expect(results[1]!.disbursementId).toBe('GOOD02');
  });

  it('throws if the file contains no "Donations Report" block at all', () => {
    expect(() => parseBenevityReport('not,a,benevity,file\n')).toThrow(/no "Donations Report" block/);
  });
});

// Shape of a report a staff member opened in Numbers and exported back to CSV (seen 2026-12-10):
// every line padded with commas to the header's width, separator lines unquoted, the blank line
// all commas, Donation Date as M/D/YYYY, zero fees as an accounting dash, totals with thousands
// separators. Excel's "CSV UTF-8" adds a byte-order mark too. All names and amounts synthetic.
function resavedBlock(opts: { bom?: boolean; donationDate?: string } = {}): string {
  const { bom = false, donationDate = '11/30/2026' } = opts;
  const width = 20;
  const pad = (line: string): string => {
    const commas = (line.match(/,/g) ?? []).length;
    return line + ','.repeat(Math.max(0, width - 1 - commas));
  };
  const lines = [
    'Donations Report',
    '#-------------------------------------------',
    'Charity Name,SILICON VALLEY BICYCLE COALITION',
    'Charity ID,840-770338658',
    'Period Ending,Wed 18 Nov 2026 0:00:00',
    'Currency,USD',
    'Payment Method,EFT',
    'Disbursement ID,DISB999',
    'Note,Rounding may be applied to some values in this report. Learn more at https://example.org/x',
    '#-------------------------------------------',
    '',
    'Company,Project,Donation Date,Donor First Name,Donor Last Name,Email,Address,City,State/Province,Postal Code,Comment,Transaction ID,Donation Frequency,Currency,Source,Reason,Total Donation to be Acknowledged,Match Amount,Cause Support Fee,Merchant Fee',
    `Acme,SILICON VALLEY BICYCLE COALITION,${donationDate},Jordan,Rivera,jordan@acme.example,Not shared by donor,Not shared by donor,Not shared by donor,94043,,TXN001,Recurring,USD,Payroll,User Donation,"1,000.00",500.00,0.08, -   `,
    `Acme,SILICON VALLEY BICYCLE COALITION,${donationDate},Sam,Lee,Not shared by donor,Not shared by donor,Not shared by donor,Not shared by donor,94306,,TXN002,Recurring,USD,Payroll,User Donation,5.00, -   , -   , -   `,
    'Totals,,,,,,,,,,,,,,,,"1,005.00",500.00,0.08, -   ',
    'Total Donations (Gross),"1,505.00"',
    'Check Fee,0',
    'Net Total Payment,"1,504.92"',
  ];
  return (bom ? '﻿' : '') + lines.map(pad).join('\r\n') + '\r\n';
}

describe('parseBenevityReport on a report resaved from a spreadsheet', () => {
  it('parses the block with the same values as the original export would give', () => {
    const [result] = parseBenevityReport(resavedBlock()) as [ParsedBlock];
    expect(result.headerError).toBeNull();
    expect(result).toMatchObject({
      disbursementId: 'DISB999',
      periodEnding: '2026-11-18',
      currency: 'USD',
      paymentMethod: 'EFT',
      charityName: 'SILICON VALLEY BICYCLE COALITION',
      reportedGrossTotal: 1505,
      reportedNetTotal: 1504.92,
      sumMismatch: false,
    });
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]).toMatchObject({
      transactionId: 'TXN001',
      donationDate: '2026-11-30',
      totalDonationToBeAcknowledged: 1000,
      matchAmount: 500,
    });
    expect(result.rows[1]).toMatchObject({ transactionId: 'TXN002', matchAmount: 0 });
  });

  it('ignores a leading byte-order mark', () => {
    const [result] = parseBenevityReport(resavedBlock({ bom: true })) as [ParsedBlock];
    expect(result.headerError).toBeNull();
    expect(result.disbursementId).toBe('DISB999');
  });

  it('zero-pads a single-digit month and day', () => {
    const [result] = parseBenevityReport(resavedBlock({ donationDate: '3/7/2026' })) as [ParsedBlock];
    expect(result.rows[0]!.donationDate).toBe('2026-03-07');
  });

  it('refuses a M/D/YYYY date that is not a real day', () => {
    const [result] = parseBenevityReport(resavedBlock({ donationDate: '2/30/2026' })) as [ParsedBlock];
    expect(result.headerError).toMatch(/Donation Date/);
  });

  it('refuses a two-digit year rather than guessing the century', () => {
    const [result] = parseBenevityReport(resavedBlock({ donationDate: '11/30/26' })) as [ParsedBlock];
    expect(result.headerError).toMatch(/Donation Date/);
  });
});

describe('transactionIdProblem', () => {
  it.each(['TXN001', '1234567890', 'A1B2-C3D4_E5', 'abc.def:ghi/jkl', 'x'.repeat(100)])('accepts %s', (id) => {
    expect(transactionIdProblem(id)).toBeNull();
  });

  it.each([
    ['', 'is empty'],
    ['x'.repeat(101), 'is longer than 100 characters'],
    ['TXN\t1', 'contains a space or control character'],
    ['TXN\u00a01', 'contains a space or control character'],
    ['=1+1', 'starts with =, +, - or @'],
    ['+1', 'starts with =, +, - or @'],
    ['-1', 'starts with =, +, - or @'],
    ['@SUM(A1)', 'starts with =, +, - or @'],
  ])('refuses %j: %s', (id, reason) => {
    expect(transactionIdProblem(id)).toBe(reason);
  });
});
