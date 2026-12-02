import { describe, it, expect } from 'vitest';
import { parseDtdExport } from './exportCsv';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';

const columns = validateConfig(sandbox).exportColumns;
const HEADER = 'Timestamp,First Name,Last Name,Donation Amount,Email,Phone,Campaign,Company,Entered Company,Status,Identifier,Insights,Emails,Forms URL,Matching Gift Eligible,Volunteer Grant Eligible,Source,Promise Amount,Matched Amount,Promise Created On,Custom Fields,Matching Gift Stage,Employer Identification,Corporate Giving Platform,salutation';

function row(over: Record<string, string> = {}): string {
  const base: Record<string, string> = {
    Timestamp: '2026-11-28', 'First Name': 'Pat', 'Last Name': 'Rivera', 'Donation Amount': '25', Email: 'pat@example.org', Phone: '',
    Campaign: 'SVBC', Company: 'Acme Co', 'Entered Company': '', Status: 'Waiting for Donor', Identifier: '12345678', Insights: '',
    Emails: '', 'Forms URL': '', 'Matching Gift Eligible': 'true', 'Volunteer Grant Eligible': '', Source: 'Funraise', 'Promise Amount': '',
    'Matched Amount': '', 'Promise Created On': '', 'Custom Fields': '', 'Matching Gift Stage': 'Waiting for Donor',
    'Employer Identification': 'Complete', 'Corporate Giving Platform': '', salutation: '', ...over,
  };
  return HEADER.split(',').map((h) => base[h] ?? '').join(',');
}

describe('parseDtdExport', () => {
  it('maps each column by header name', () => {
    const { records, missingHeaders } = parseDtdExport(`${HEADER}\n${row({ 'Matched Amount': '10.5' })}\n`, columns);
    expect(missingHeaders).toEqual([]);
    expect(records).toEqual([{
      donation_identifier: '12345678', source: null, donation_datetime: '2026-11-28', donor_email: 'pat@example.org',
      donation_amount: 25, company_name: 'Acme Co', doublethedonation_company_id: null, status: 'Waiting for Donor',
      matching_gift_status: null, employer_identification_status: 'Complete', matched_amount: 10.5, plugin_link: null,
    }]);
  });

  it('keeps Salesforce and CSV Import sources, and nulls Funraise', () => {
    const text = [HEADER, row({ Source: 'Salesforce', Identifier: 'a'.repeat(18) }), row({ Source: 'CSV Import', Identifier: 'monday-9' }), row()].join('\n');
    expect(parseDtdExport(text, columns).records.map((r) => r.source)).toEqual(['Salesforce', 'CSV Import', null]);
  });

  it('reordered and extra columns parse the same', () => {
    const plain = parseDtdExport(`${HEADER}\n${row()}\n`, columns).records;
    const names = HEADER.split(',');
    const values = row().split(',');
    const order = [...names.keys()].reverse();
    const reordered = [[...order.map((i) => names[i]), 'Surprise'].join(','), [...order.map((i) => values[i]), 'x'].join(',')].join('\n');
    expect(parseDtdExport(reordered, columns).records).toEqual(plain);
  });

  it('missing Identifier header returns missingHeaders [Identifier] and no records', () => {
    const header = HEADER.replace('Identifier', 'Ident');
    const out = parseDtdExport(`${header}\n${row()}\n`, columns);
    expect(out.missingHeaders).toEqual(['Identifier']);
    expect(out.records).toEqual([]);
  });

  it('a missing optional header leaves that field null', () => {
    const header = HEADER.replace('Company,', 'Firm,');
    const out = parseDtdExport(`${header}\n${row()}\n`, columns);
    expect(out.missingHeaders).toEqual([]);
    expect(out.records[0]!.company_name).toBeNull();
  });

  it('blank Identifier rows are skipped', () => {
    const text = [HEADER, row({ Identifier: '' }), row({ Identifier: '77' })].join('\n');
    expect(parseDtdExport(text, columns).records.map((r) => r.donation_identifier)).toEqual(['77']);
  });

  it('amount "$1,250.00" parses to 1250', () => {
    const text = `${HEADER}\n${row({ 'Donation Amount': '"$1,250.00"' })}\n`;
    expect(parseDtdExport(text, columns).records[0]!.donation_amount).toBe(1250);
  });

  it('an unreadable amount is null, not NaN', () => {
    expect(parseDtdExport(`${HEADER}\n${row({ 'Donation Amount': 'lots' })}\n`, columns).records[0]!.donation_amount).toBeNull();
  });

  it('BOM and CRLF tolerated', () => {
    const text = `﻿${HEADER}\r\n${row()}\r\n`;
    const out = parseDtdExport(text, columns);
    expect(out.missingHeaders).toEqual([]);
    expect(out.records).toHaveLength(1);
  });

  it('an empty file reports every required header missing', () => {
    expect(parseDtdExport('', columns)).toEqual({ records: [], malformedRows: 0, unterminatedQuote: false, missingHeaders: ['Identifier', 'Source', 'Email', 'Matching Gift Stage'] });
  });

  it('a quoted Insights cell with a newline parses as one row with the right Source and Stage', () => {
    const insights = '"line one\r\nline ""two"""';
    const text = `${HEADER}\r\n${row({ Insights: insights, Source: 'Salesforce' })}\r\n${row({ Identifier: '9' })}\r\n`;
    const out = parseDtdExport(text, columns);
    expect(out.malformedRows).toBe(0);
    expect(out.records).toHaveLength(2);
    expect(out.records[0]).toMatchObject({ donation_identifier: '12345678', source: 'Salesforce', status: 'Waiting for Donor' });
  });

  it('a short row is counted as malformed, not parsed', () => {
    const out = parseDtdExport(`${HEADER}\n12345678,Pat\n${row({ Identifier: '9' })}\n`, columns);
    expect(out.malformedRows).toBe(1);
    expect(out.records.map((r) => r.donation_identifier)).toEqual(['9']);
  });

  it('Source Funraise matches case-insensitively and trimmed', () => {
    expect(parseDtdExport(`${HEADER}\n${row({ Source: ' FUNRAISE ' })}\n`, columns).records[0]!.source).toBeNull();
  });

  it('never reads the Status column', () => {
    expect(parseDtdExport(`${HEADER}\n${row({ Status: 'Ineligible' })}\n`, columns).records[0]!.matching_gift_status).toBeNull();
  });

  it('flags an unterminated quote, which can swallow the rows after it', () => {
    const out = parseDtdExport(`${HEADER}\n${row()}\n${row({ Identifier: '78' }).replace('78', '"78')}\n`, columns);
    expect(out.unterminatedQuote).toBe(true);
    expect(parseDtdExport(`${HEADER}\n${row()}\n`, columns).unterminatedQuote).toBe(false);
  });
});
