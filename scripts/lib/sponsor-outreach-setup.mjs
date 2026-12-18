// Matching and formatting logic for the Sponsor Outreach one-time setup
// (scripts/sponsor-outreach-setup.mjs). Design:
// docs/superpowers/specs/2026-11-09-sponsor-outreach-board-design.md
//
// Pure and dependency-free: the operator script does the Monday calls. Matching is exact after
// normalization only. Anything that doesn't match exactly once is reported, never guessed.

import { resolve, sep } from 'node:path';

const LEGAL_SUFFIXES = new Set([
  'inc', 'incorporated', 'llc', 'ltd', 'corp', 'corporation', 'co', 'company', 'lp', 'llp', 'pbc',
]);

/** Normalize a company name for exact matching ("Google, Inc." and "Google LLC" → "google"). */
export function orgKey(name) {
  const words = String(name ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (words.length > 1 && words[0] === 'the') words.shift();
  while (words.length > 1 && LEGAL_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join(' ');
}

/** Map each normalized name to the Organization ids that carry it. */
export function buildOrgIndex(orgs) {
  const index = new Map();
  for (const { id, name } of orgs) {
    const key = orgKey(name);
    if (!key) continue;
    const ids = index.get(key) ?? [];
    if (!ids.includes(id)) ids.push(id);
    index.set(key, ids);
  }
  return index;
}

/**
 * Try each name in order; the first that matches exactly one Organization wins. With no single
 * match, a name that matched several makes the result ambiguous (first such name's candidates).
 */
export function matchOrg(index, ...names) {
  let ambiguous = null;
  for (const name of names) {
    if (!name) continue;
    const ids = index.get(orgKey(name));
    if (!ids) continue;
    if (ids.length === 1) return { status: 'matched', orgId: ids[0] };
    ambiguous ??= ids;
  }
  return ambiguous ? { status: 'ambiguous', candidates: [...ambiguous] } : { status: 'unmatched' };
}

/** Every address in a free-text cell, lowercased, de-duplicated, in order. */
export function splitEmails(cell) {
  const out = [];
  for (const part of String(cell ?? '').split(/[;,\s]+/)) {
    const email = part.trim().toLowerCase();
    if (email.includes('@') && !out.includes(email)) out.push(email);
  }
  return out;
}

// History parsing lives in sponsor-cycles.mjs, which the sponsor-outreach Worker bundles too.
export { ledgerGifts, mapEvent, parseCycle, parseCycles } from './sponsor-cycles.mjs';

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** RFC 4180 CSV, one line per row, ending with a newline. */
export function toCsv(header, rows) {
  return [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
}

/** RFC 4180 CSV → rows of cells. Accepts CRLF and a missing final newline. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Review files hold names and emails, so they may only be written inside a data/ directory. */
export function assertDataPath(path) {
  const parts = resolve(path).split(sep);
  if (!parts.slice(0, -1).includes('data')) {
    throw new Error('--out must be inside a directory named data/ (gitignored); refusing to write elsewhere');
  }
}
