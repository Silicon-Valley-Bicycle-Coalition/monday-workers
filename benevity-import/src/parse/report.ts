import { parseCsvLine } from './csv';
import { parseAmount } from '../util/money';
import { errorMessage } from '../util/errorMessage';

export interface ParsedRow {
  company: string;
  donorFirstName: string;
  donorLastName: string;
  email: string;
  donationDate: string; // ISO date (YYYY-MM-DD)
  transactionId: string;
  donationFrequency: string;
  currency: string;
  totalDonationToBeAcknowledged: number;
  matchAmount: number;
  // Comment/Reason/Source/Activity/Project/Project Remote ID, concatenated. Carried through for
  // a future Monday Updates post (spec: Input format) — not written anywhere by this Worker yet;
  // see the plan's Task 5 note and the README's open questions.
  notes: string;
}

export interface ParsedBlock {
  disbursementId: string;
  periodEnding: string; // ISO date
  currency: string;
  paymentMethod: string;
  charityName: string;
  rows: ParsedRow[];
  reportedGrossTotal: number;
  reportedNetTotal: number;
  sumMismatch: boolean;
  headerError: string | null;
  // The block's non-blank source lines, "Donations Report" through the last line before the next
  // block: the workbook is the report as Benevity sent it, so it is built from these.
  lines: string[];
}

// The parser's own CSV splitter, for turning a block line into workbook cells.
export const splitCsvLine = parseCsvLine;

const REQUIRED_HEADER_COLUMNS = [
  'Company',
  'Donor First Name',
  'Donor Last Name',
  'Email',
  'Donation Date',
  'Transaction ID',
  'Donation Frequency',
  'Currency',
  'Total Donation to be Acknowledged',
  'Match Amount',
] as const;

const NOTE_COLUMNS = ['Comment', 'Reason', 'Source', 'Activity', 'Project', 'Project Remote ID'];

const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};

export function parseBenevityReport(csvText: string): ParsedBlock[] {
  // A report resaved from a spreadsheet can start with a byte-order mark and pads every line with
  // commas to the header's width, so a blank line arrives as ",,,,": drop both.
  const lines = csvText
    .replace(/^﻿/, '')
    .split(/\r\n|\n/)
    .filter((line) => !/^[,\s]*$/.test(line));
  const blockStarts: number[] = [];
  lines.forEach((line, i) => {
    if (/^Donations Report\b/i.test(line)) blockStarts.push(i);
  });
  if (blockStarts.length === 0) {
    throw new Error('report: no "Donations Report" block found in file');
  }

  return blockStarts.map((start, idx) => {
    const end = idx + 1 < blockStarts.length ? blockStarts[idx + 1] : lines.length;
    return parseBlock(lines.slice(start, end));
  });
}

const MAX_TRANSACTION_ID_LENGTH = 100;

// What is wrong with a Transaction ID, or null. The ID is the idempotency key (D1 primary key,
// and the lookup that stops a gift being created twice) and is written as it is to a Monday text
// column, so it can't be escaped on the way out without breaking that lookup. It is checked on
// the way in instead. The rules say nothing about Benevity's format, which isn't documented:
// they only refuse what no id scheme produces and what would be unsafe or ambiguous to store.
// The message never quotes the value.
export function transactionIdProblem(id: string): string | null {
  if (id === '') return 'is empty';
  if (id.length > MAX_TRANSACTION_ID_LENGTH) return `is longer than ${MAX_TRANSACTION_ID_LENGTH} characters`;
  // Whitespace or a control character: two ids that look the same would be different keys.
  if (/[\s\u0000-\u001f\u007f]/.test(id)) return 'contains a space or control character';
  // A spreadsheet reads a cell starting with one of these as a formula when the board is exported.
  if (/^[=+\-@]/.test(id)) return 'starts with =, +, - or @';
  return null;
}

function parseBlock(lines: string[]): ParsedBlock {
  try {
    return parseBlockOrThrow(lines);
  } catch (err) {
    return {
      disbursementId: '',
      periodEnding: '',
      currency: '',
      paymentMethod: '',
      charityName: '',
      rows: [],
      reportedGrossTotal: 0,
      reportedNetTotal: 0,
      sumMismatch: false,
      headerError: errorMessage(err),
      lines,
    };
  }
}

function parseBlockOrThrow(lines: string[]): ParsedBlock {
  let i = 1; // lines[0] is "Donations Report,"
  // Benevity quotes the separator ("#---",); a spreadsheet writes it back unquoted.
  const isSeparator = (line: string): boolean => /^"?#/.test(line);
  if (!isSeparator(lines[i] ?? '')) {
    throw new Error('report: expected a separator line after "Donations Report"');
  }
  i++;

  const preamble: Record<string, string> = {};
  while (i < lines.length && !isSeparator(lines[i]!)) {
    // i < lines.length checked by the while condition
    const [key, ...rest] = parseCsvLine(lines[i]!);
    // Trailing empty fields are a spreadsheet's padding, not part of the value.
    while (rest.length > 0 && rest[rest.length - 1]!.trim() === '') rest.pop();
    preamble[(key ?? '').trim()] = rest.join(',').trim();
    i++;
  }
  if (i >= lines.length) {
    throw new Error('report: preamble never closed with a separator line');
  }
  i++; // skip closing separator

  while (i < lines.length && lines[i]!.trim() === '') i++; // i < lines.length checked by the while condition
  if (i >= lines.length) {
    throw new Error('report: no header row found');
  }
  const header = parseCsvLine(lines[i]!); // i < lines.length guaranteed by the throw above
  i++;
  for (const column of REQUIRED_HEADER_COLUMNS) {
    if (!header.includes(column)) {
      throw new Error(`report: header is missing required column "${column}"`);
    }
  }
  const colIndex = (name: string): number => header.indexOf(name);

  const rows: ParsedRow[] = [];
  while (i < lines.length && !/^totals\b/i.test(lines[i]!)) {
    // i < lines.length checked by the while condition
    const fields = parseCsvLine(lines[i]!);
    const field = (name: string): string => (fields[colIndex(name)] ?? '').trim();
    const idProblem = transactionIdProblem(field('Transaction ID'));
    if (idProblem !== null) {
      // Refuses the block, like a missing column: a row with no usable key can't be made idempotent.
      throw new Error(`report: row ${rows.length + 1} has a Transaction ID that ${idProblem}`);
    }
    rows.push({
      company: field('Company'),
      donorFirstName: field('Donor First Name'),
      donorLastName: field('Donor Last Name'),
      email: field('Email'),
      donationDate: parseDonationDate(field('Donation Date')),
      transactionId: field('Transaction ID'),
      donationFrequency: field('Donation Frequency'),
      currency: field('Currency'),
      totalDonationToBeAcknowledged: parseAmount(field('Total Donation to be Acknowledged')),
      matchAmount: parseAmount(field('Match Amount')),
      notes: buildNotes(fields, header),
    });
    i++;
  }

  let reportedGrossTotal = 0;
  let reportedNetTotal = 0;
  if (i < lines.length && /^totals\b/i.test(lines[i]!)) {
    // i < lines.length checked above
    i++;
    while (i < lines.length) {
      const [label, value] = parseCsvLine(lines[i]!); // i < lines.length checked by the while condition
      if (/Total Donations \(Gross\)/i.test(label ?? '')) reportedGrossTotal = parseAmount(value ?? '');
      if (/Net Total Payment/i.test(label ?? '')) reportedNetTotal = parseAmount(value ?? '');
      i++;
    }
  }

  const rowsTotal = rows.reduce((sum, r) => sum + r.totalDonationToBeAcknowledged + r.matchAmount, 0);
  const sumMismatch = Math.abs(rowsTotal - reportedGrossTotal) > 0.01;

  if (!preamble['Disbursement ID']) {
    throw new Error('report: preamble missing "Disbursement ID"');
  }

  return {
    disbursementId: preamble['Disbursement ID'],
    periodEnding: parsePeriodEnding(preamble['Period Ending'] ?? ''),
    currency: preamble['Currency'] ?? '',
    paymentMethod: preamble['Payment Method'] ?? '',
    charityName: preamble['Charity Name'] ?? '',
    rows,
    reportedGrossTotal,
    reportedNetTotal,
    sumMismatch,
    headerError: null,
    lines,
  };
}

function parseDonationDate(raw: string): string {
  // Row-level dates are full ISO datetimes ("2025-12-06T01:40:55Z"); Donations `Date` only
  // needs the calendar date. A spreadsheet resaves them as M/D/YYYY ("11/30/2026"), always US
  // order for a US charity's report; a two-digit year is refused rather than guessed.
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(raw.trim());
  const isoDate = us ? `${us[3]}-${us[1]!.padStart(2, '0')}-${us[2]!.padStart(2, '0')}` : raw.slice(0, 10);
  if (!isRealIsoDate(isoDate)) {
    throw new Error(`report: "Donation Date" value "${raw}" is not a valid date`);
  }
  return isoDate;
}

function isRealIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  // Date rolls 2026-02-30 over to March; a real day survives the round trip unchanged.
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function parsePeriodEnding(raw: string): string {
  // Benevity's preamble format, verified 2026-09-15: "Tue 16 Dec 2025 0:00:00"
  // (weekday name, day, three-letter month, 4-digit year, time — time discarded).
  const match = /^\w{3}\s+(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\b/.exec(raw.trim());
  // match[2] is a mandatory (non-optional) capture group, so it's present whenever match itself is
  const month = match ? MONTHS[match[2]!] : undefined;
  if (!match || !month) {
    throw new Error(`report: "Period Ending" value "${raw}" doesn't match the expected format`);
  }
  const day = match[1]!.padStart(2, '0'); // guarded by the !match check above; group 1 is mandatory
  return `${match[3]}-${month}-${day}`;
}

function buildNotes(fields: string[], header: string[]): string {
  return NOTE_COLUMNS.map((col) => {
    const idx = header.indexOf(col);
    const value = idx === -1 ? '' : (fields[idx] ?? '').trim();
    return value === '' ? null : `${col}: ${value}`;
  })
    .filter((v): v is string => v !== null)
    .join('; ');
}
