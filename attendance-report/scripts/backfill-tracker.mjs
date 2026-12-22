#!/usr/bin/env node
// One-time: propose Education Tracker rows for past classes that are on the Events board but have
// no tracker row, so the attendance report can count them (the tracker starts 2026-09-28).
// Design: docs/superpowers/specs/2026-12-01-attendance-report-design.md "Data coverage".
//
//   Dry run (default): reads Events and the tracker, writes a review file (TSV), changes nothing.
//     node scripts/backfill-tracker.mjs --config config/svbc.json --from 2025-01-01 --to 2026-09-27 --out review.tsv
//   Staff review the file: a row whose action is `create` will be created. Change `create` to
//   `skip` to leave one out, or `skip` to `create` (filling in the funder) to add one.
//   Apply: re-reads the tracker (an event linked meanwhile is skipped) and creates the rows.
//     node scripts/backfill-tracker.mjs --config config/svbc.json --apply review.tsv
//
// Needs MONDAY_API_TOKEN with write access to the tracker board (run it through
// scripts/keychain-env.mjs). Rows go to config tracker.backfill.groupId with Status
// tracker.backfill.doneStatusLabel. eventbrite-sync's tracker sweep leaves rows dated before its
// startDate alone, so it won't overwrite them.

import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { MondayGraphQL, MONDAY_API_VERSION } from '../src/monday/graphql.ts';
import { validateConfig } from '../src/config.ts';

// Funder from the event name, first match wins. The names follow Eventbrite listing habits:
// "(VTA)", or "VTA and SVBC …" in 2023, "(Commute.org TA C/CAG)" for San Mateo, "Lyft…", "(SRP)".
export const FUNDER_PATTERNS = [
  { pattern: /\(VTA\s*\)|\bVTA (and|&) SVBC\b/i, funder: 'VTA' },
  { pattern: /commute\.org|c\/cag|\(SMC(TA)?\)/i, funder: 'SMC' },
  { pattern: /\(SRP\)/i, funder: 'SRP' },
  { pattern: /\blyft/i, funder: 'Lyft' },
];
// Volunteer listings sometimes carry a funder too (repair clinics); they aren't classes.
const NOT_A_CLASS = /^volunteer\b|volunteer:|\btest event\b/i;
const CLASS_PROGRAMS = new Set(['Public', 'Private']);

export const HEADER = ['action', 'event_id', 'date', 'funder', 'tracker_name', 'event_name', 'note'];

/** @param {string} name */
export function funderFromName(name) {
  if (NOT_A_CLASS.test(name)) return null;
  return FUNDER_PATTERNS.find((p) => p.pattern.test(name))?.funder ?? null;
}

/**
 * Proposed tracker rows: Public/Private events in the range, not cancelled, not yet linked from
 * any tracker row. `create` when the name names a funder, `skip` otherwise.
 * @param {{ id: string, name: string, date: string|null, program: string|null, status: string|null }[]} events
 * @param {Set<string>} linked event ids already linked from a tracker row
 * @param {{ from: string, to: string, skipStatusLabels: string[] }} opts
 */
export function propose(events, linked, { from, to, skipStatusLabels }) {
  return events
    .filter((e) => e.date !== null && e.date >= from && e.date <= to && e.program !== null && CLASS_PROGRAMS.has(e.program))
    .filter((e) => !(e.status !== null && skipStatusLabels.includes(e.status)) && !linked.has(e.id))
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name))
    .map((e) => {
      const funder = funderFromName(e.name);
      return {
        action: funder ? 'create' : 'skip',
        event_id: e.id,
        date: e.date,
        funder: funder ?? '',
        tracker_name: datedName(clean(e.name), e.date),
        event_name: clean(e.name),
        note: funder ? '' : 'no funder in the name: check whether it is a class',
      };
    });
}

// eventbrite-sync names an Events item for its day ("2025-02-22 Winter Biking"); don't write the
// date twice (same rule as its src/mapping/datedName.ts).
const datedName = (name, date) => (name.startsWith(`${date} `) ? name : `${date} ${name}`);

const clean = (s) => s.replace(/[\t\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();

export function toTsv(rows) {
  return [HEADER.join('\t'), ...rows.map((r) => HEADER.map((h) => clean(String(r[h] ?? ''))).join('\t'))].join('\n') + '\n';
}

/**
 * The reviewed file's `create` rows, checked: known funder, a real date, an event id.
 * @param {string} text
 * @param {string[]} funderLabels
 */
export function parseReview(text, funderLabels) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = lines.shift()?.split('\t');
  if (!header || HEADER.some((h, i) => header[i] !== h)) throw new Error(`review file: the first line must be the header ${HEADER.join(',')}`);
  const rows = [];
  for (const [i, line] of lines.entries()) {
    const cells = line.split('\t');
    const row = Object.fromEntries(HEADER.map((h, j) => [h, (cells[j] ?? '').trim()]));
    if (row.action === 'skip') continue;
    const where = `review file line ${i + 2}`;
    if (row.action !== 'create') throw new Error(`${where}: action must be create or skip`);
    if (!/^\d+$/.test(row.event_id)) throw new Error(`${where}: event_id must be a Monday item id`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(row.date)) throw new Error(`${where}: date must be YYYY-MM-DD`);
    if (!funderLabels.includes(row.funder)) throw new Error(`${where}: funder must be one of ${funderLabels.join(', ')}`);
    if (row.tracker_name === '') throw new Error(`${where}: tracker_name is empty`);
    rows.push(row);
  }
  return rows;
}

// ── Monday ─────────────────────────────────────────────────────────────────────────────────────

const FIELDS = 'cursor items { id name column_values(ids: $columnIds) { id text ... on BoardRelationValue { linked_item_ids } } }';

async function readAll(monday, boardId, columnIds) {
  const first = await monday.request(
    `query ($boardId: [ID!], $columnIds: [String!]) { boards(ids: $boardId) { items_page(limit: 500) { ${FIELDS} } } }`,
    { boardId: [String(boardId)], columnIds },
  );
  let page = first.boards[0]?.items_page;
  if (!page) throw new Error(`board ${boardId} not found`);
  const items = [...page.items];
  while (page.cursor) {
    page = (await monday.request(
      `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: 500, cursor: $cursor) { ${FIELDS} } }`,
      { cursor: page.cursor, columnIds },
    )).next_items_page;
    items.push(...page.items);
  }
  return items;
}

const cell = (item, id) => item.column_values.find((c) => c.id === id);
const text = (item, id) => cell(item, id)?.text?.trim() || null;

async function linkedEventIds(monday, config) {
  const t = config.tracker;
  const rows = await readAll(monday, t.boardId, [t.eventLinkColumn]);
  return new Set(rows.flatMap((r) => cell(r, t.eventLinkColumn)?.linked_item_ids ?? []));
}

async function readEvents(monday, config) {
  const e = config.events;
  const items = await readAll(monday, e.boardId, [e.dateColumn, e.programColumn, e.statusColumn]);
  return items.map((i) => ({ id: i.id, name: i.name, date: text(i, e.dateColumn), program: text(i, e.programColumn), status: text(i, e.statusColumn) }));
}

async function createRow(monday, config, row) {
  const t = config.tracker;
  const values = {
    [t.dateColumn]: { date: row.date },
    [t.funderColumn]: { label: row.funder },
    [t.statusColumn]: { label: t.backfill.doneStatusLabel },
    [t.eventLinkColumn]: { item_ids: [Number(row.event_id)] },
  };
  const data = await monday.request(
    'mutation ($board: ID!, $group: String!, $name: String!, $values: JSON!) { create_item(board_id: $board, group_id: $group, item_name: $name, column_values: $values) { id } }',
    { board: String(t.boardId), group: t.backfill.groupId, name: row.tracker_name, values: JSON.stringify(values) },
    { idempotent: false },
  );
  return data.create_item.id;
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      config: { type: 'string' }, from: { type: 'string', default: '2025-01-01' }, to: { type: 'string', default: '2026-09-27' },
      out: { type: 'string', default: 'tracker-backfill-review.tsv' }, apply: { type: 'string' },
    },
  });
  if (!args.config) throw new Error('--config config/svbc.json (or config/sandbox.json) is required');
  const config = validateConfig(JSON.parse(readFileSync(args.config, 'utf8')));
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) throw new Error('MONDAY_API_TOKEN is not set (run through scripts/keychain-env.mjs)');
  const monday = new MondayGraphQL(config.monday.apiUrl, token, { apiVersion: MONDAY_API_VERSION, maxAttempts: 4 });

  if (args.apply) {
    const rows = parseReview(readFileSync(args.apply, 'utf8'), config.funders.map((f) => f.label));
    const linked = await linkedEventIds(monday, config);
    let created = 0;
    for (const row of rows) {
      if (linked.has(row.event_id)) { console.log(`skip ${row.event_id}: already linked from a tracker row`); continue; }
      const id = await createRow(monday, config, row);
      linked.add(row.event_id);
      created += 1;
      console.log(`created tracker item ${id}: ${row.tracker_name} (${row.funder})`);
    }
    console.log(`done: ${created} created, ${rows.length - created} already linked`);
    return;
  }

  const [events, linked] = await Promise.all([readEvents(monday, config), linkedEventIds(monday, config)]);
  const rows = propose(events, linked, { from: args.from, to: args.to, skipStatusLabels: config.events.skipStatusLabels });
  writeFileSync(args.out, toTsv(rows));
  const toCreate = rows.filter((r) => r.action === 'create').length;
  console.log(`dry run: ${rows.length} events without a tracker row from ${args.from} to ${args.to}; ${toCreate} proposed, ${rows.length - toCreate} to check. Review ${args.out}, then --apply it.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`backfill-tracker: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  });
}
