import type { EntityType, QuickbooksSyncConfig } from '../types';
import { spreadsheetSafe } from '../util/spreadsheetSafe';

export function getPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (typeof acc !== 'object' || acc === null) return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}

// Path segments that would reach Object.prototype instead of a field of the record. Compared
// inline, one segment at a time, so the check sits on the same value that indexes the object.
function isUnsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

function setPath(obj: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let cursor = obj;
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i]!;
    if (isUnsafeKey(key)) throw new Error(`fieldMap: unsafe path "${path}"`);
    if (i === parts.length - 1) {
      cursor[key] = value;
      return;
    }
    // Only an object this function (or the caller) put there is walked into: an inherited
    // property is replaced, never followed.
    const next = Object.hasOwn(cursor, key) ? cursor[key] : undefined;
    if (typeof next !== 'object' || next === null) {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    } else {
      cursor = next as Record<string, unknown>;
    }
  }
}

// Monday column ids start with their type (`text_mm7nwjfb`, `long_text4`, `text`). QuickBooks
// free text bound for a text column goes through spreadsheetSafe; email, phone, date and number
// columns keep their own shapes (a phone number may rightly start with "+").
const TEXT_COLUMN_ID = /^(long_)?text/;

// The Monday item name for a QuickBooks record, made safe for a spreadsheet export.
export function mondayItemName(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? spreadsheetSafe(value) : fallback;
}

export function mapQbToMondayColumns(
  entityType: EntityType,
  qbRecord: Record<string, unknown>,
  config: QuickbooksSyncConfig
): Record<string, unknown> {
  const fields = config.quickbooksSync.columnMap[entityType];
  const result: Record<string, unknown> = {};
  for (const [qbField, mondayColumnId] of Object.entries(fields)) {
    const value = getPath(qbRecord, qbField);
    if (value === undefined) continue;
    result[mondayColumnId] = typeof value === 'string' && TEXT_COLUMN_ID.test(mondayColumnId) ? spreadsheetSafe(value) : value;
  }
  return result;
}

function scalar(value: unknown): string | number | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return undefined;
}

// Monday webhooks deliver each column value in its raw per-type shape — text `{ value }`, email
// `{ email, text }`, phone `{ phone, countryShortName }`, long text `{ text }`, date
// `{ date, time }`, status/dropdown `{ label: { text } }`, numbers `{ value }` — not as the plain
// string QuickBooks expects (GL#33). Reduce a value to its scalar, or undefined for empty or
// unrecognized shapes so they're left out of the create rather than sent as garbage. The more
// specific keys come first: an email's `text` is its display label, not the address.
export function normalizeMondayColumnValue(value: unknown): string | number | undefined {
  if (typeof value !== 'object' || value === null) return scalar(value);
  if (Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  for (const key of ['email', 'phone', 'date', 'value']) {
    const s = scalar(v[key]);
    if (s !== undefined) return s;
  }
  const label = v.label;
  if (typeof label === 'object' && label !== null) {
    const s = scalar((label as Record<string, unknown>).text);
    if (s !== undefined) return s;
  }
  return scalar(v.text);
}

// One cell of an item read back from Monday (getItem): the raw JSON `value` in the same per-type
// shapes webhooks use, and the display `text`. Prefer the value; fall back to text for types whose
// value lacks the human-readable part (a status value holds only the label index).
export function mondayCellScalar(cell: { text: string | null; value: string | null } | undefined): string | number | undefined {
  if (cell === undefined) return undefined;
  if (cell.value !== null) {
    try {
      const parsed = normalizeMondayColumnValue(JSON.parse(cell.value));
      if (parsed !== undefined) return parsed;
    } catch {
      // not JSON — fall through to the text
    }
  }
  return normalizeMondayColumnValue(cell.text);
}

export function mapMondayToQbCustomerFields(
  mondayColumnValues: Record<string, unknown>,
  config: QuickbooksSyncConfig
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [mondayColumnId, qbField] of Object.entries(config.quickbooksSync.customerCreateFieldMap)) {
    const value = normalizeMondayColumnValue(mondayColumnValues[mondayColumnId]);
    if (value === undefined) continue;
    setPath(result, qbField, value);
  }
  return result;
}
