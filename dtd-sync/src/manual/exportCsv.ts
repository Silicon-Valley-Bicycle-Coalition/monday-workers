import type { DtdSyncConfig } from '../config';
import type { DtdDonation } from '../dtd/types';
import { parseCsvRows } from '../util/csv';

type ExportColumns = DtdSyncConfig['exportColumns'];

/** Headers the file cannot be read without; any other missing header just leaves its field null. */
const REQUIRED = ['identifier', 'source', 'email', 'stage'] as const;

/**
 * Reads DTD's Donations CSV export into the `DtdDonation` shape the pull logic applies. Columns are
 * found by header name, so reordered or extra columns do not matter. A missing required header
 * returns its name in `missingHeaders` and no records. Never logs a row or its content.
 */
export function parseDtdExport(text: string, columns: ExportColumns): { records: DtdDonation[]; missingHeaders: string[] } {
  const [header = [], ...rows] = parseCsvRows(text.replace(/^﻿/, ''));
  const index = new Map<string, number>();
  header.forEach((name, i) => { if (!index.has(name.trim())) index.set(name.trim(), i); });

  const missingHeaders = REQUIRED.map((k) => columns[k]).filter((name) => !index.has(name));
  if (missingHeaders.length > 0) return { records: [], missingHeaders };

  const records: DtdDonation[] = [];
  for (const cells of rows) {
    const cell = (name: string): string | null => {
      const at = index.get(name);
      const v = at === undefined ? '' : (cells[at] ?? '').trim();
      return v === '' ? null : v;
    };
    const identifier = cell(columns.identifier);
    if (identifier === null) continue;
    const source = cell(columns.source);
    records.push({
      donation_identifier: identifier,
      source: source === 'Funraise' ? null : source,
      donation_datetime: cell(columns.date),
      donor_email: cell(columns.email),
      donation_amount: money(cell(columns.amount)),
      company_name: cell(columns.company),
      doublethedonation_company_id: null,
      status: cell(columns.stage),
      matching_gift_status: cell(columns.status),
      employer_identification_status: cell(columns.employerIdentification),
      matched_amount: money(cell(columns.matchedAmount)),
      plugin_link: null,
    });
  }
  return { records, missingHeaders };
}

// "$1,250.00" → 1250; blank or unreadable → null.
function money(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number(raw.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
