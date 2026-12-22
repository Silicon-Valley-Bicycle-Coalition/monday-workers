#!/usr/bin/env node
// Writes a funder's report numbers to a Monday doc on the Funder Reports board, one item per funder and
// period (a quarter, a year or any dates), from the Education Tracker, Event Registrations and the
// Post-Class Survey. What counts as what is in scripts/lib/funder-report.mjs. Run it again to refresh the page.
//
//   MONDAY_API_TOKEN=... node scripts/funder-report.mjs --quarter 2026-Q4             # dry run: prints the numbers
//   MONDAY_API_TOKEN=... node scripts/funder-report.mjs --quarter 2026-Q4 --apply     # writes both funders' pages
//   ... --funder VTA                                                                  # only one
//   ... --year 2026                                                                   # January to December
//   ... --fiscal-year 2027                                                            # July 2026 to June 2027
//   ... --from 2026-10-01 --to 2026-11-15                                             # any dates, both included
//
// The console never gets a comment someone typed. No email is read, and an item's name only from the
// tracker: on Event Registrations and the survey it can be a person's.
// Exit 0: done. Exit 2: usage or API error; nothing is written until every read has succeeded.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MondayGraphQL } from '../monday-backup/src/monday/graphql.ts';
import { buildReport, countyOf, parsePeriod, renderReport, splitMarkdown } from './lib/funder-report.mjs';

const here = (path) => JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));

function parseArgs(argv) {
  const args = { funder: null, apply: false };
  const period = {};
  const periodFlags = { '--quarter': 'quarter', '--year': 'year', '--fiscal-year': 'fiscalYear', '--from': 'from', '--to': 'to' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--apply') args.apply = true;
    else if (Object.hasOwn(periodFlags, argv[i])) period[periodFlags[argv[i]]] = argv[++i] ?? '';
    else if (argv[i] === '--funder') args.funder = argv[++i];
    else throw new Error(`unknown argument "${argv[i]}"`);
  }
  return { ...args, period: parsePeriod(period) };
}

const CELLS = 'id text value ... on BoardRelationValue { linked_item_ids } ... on FormulaValue { display_value }';

// Every item on a board as { field: cell }. A column missing from the answer (deleted or retyped) fails
// the run, because every cell would otherwise read as blank.
async function readBoard(monday, board, { rules = null, names = false } = {}) {
  const { boardId, ...fields } = board;
  const columnIds = Object.values(fields);
  const params = rules === null ? null : { rules };
  const page = `cursor items { id ${names ? 'name ' : ''}column_values(ids: $columnIds) { ${CELLS} } }`;
  const first = await monday.request(`query ($boardId: ID!, $columnIds: [String!], $params: ItemsQuery) { boards(ids: [$boardId]) { items_page(limit: 500, query_params: $params) { ${page} } } }`, { boardId, columnIds, params });
  if (first.boards[0] === undefined) throw new Error(`Monday returned no board ${boardId}`);
  const items = [];
  for (let current = first.boards[0].items_page; ;) {
    items.push(...current.items);
    if (current.cursor === null) break;
    current = (await monday.request(`query ($cursor: String!, $columnIds: [String!]) { next_items_page(cursor: $cursor, limit: 500) { ${page} } }`, { cursor: current.cursor, columnIds })).next_items_page;
  }
  return items.map((item) => {
    const cells = new Map(item.column_values.map((c) => [c.id, c]));
    const row = names ? { id: item.id, name: item.name } : { id: item.id };
    for (const [field, id] of Object.entries(fields)) {
      const cell = cells.get(id);
      if (cell === undefined) throw new Error(`board ${boardId} item ${item.id} came back without column ${id}`);
      row[field] = cell;
    }
    return row;
  });
}

const text = (cell) => (cell.text ?? '').trim();
// An empty status cell's text is label id 5's; only its null value says it's blank.
const status = (cell) => (cell.value === null ? '' : text(cell));
const day = (cell) => text(cell).slice(0, 10);
const number = (value) => (value === null || value === undefined || value === '' || Number.isNaN(Number(value)) ? null : Number(value));

async function readEverything(monday, config) {
  const { tracker, registrations, survey, spanishSurvey } = config;
  const rows = (await readBoard(monday, tracker, { names: true })).map((r) => ({
    id: r.id, name: r.name, date: day(r.date), status: status(r.status), funder: status(r.funder), eventType: status(r.eventType), event: status(r.event),
    registered: number(text(r.registered)), checkedIn: number(text(r.checkedIn)), noShows: number(text(r.noShows)), studentHours: number(r.studentHours.display_value),
    eventItemIds: r.crmEvent.linked_item_ids ?? [],
  }));
  const eventIds = [...new Set(rows.flatMap((r) => r.eventItemIds))].map(Number);
  const people = eventIds.length === 0 ? [] : await readBoard(monday, registrations, { rules: [{ column_id: registrations.event, compare_value: eventIds, operator: 'any_of' }] });
  const statusFields = new Set(['gender', 'age', 'ethnicity', 'income', 'language', 'frequencyBefore', 'frequencyAfter', 'comfortBefore', 'comfortAfter', 'permission']);
  const answers = (await readBoard(monday, survey)).map(({ id, ...cells }) => Object.fromEntries(
    Object.entries(cells).map(([field, cell]) => [field, field === 'date' ? day(cell) : statusFields.has(field) ? status(cell) : text(cell)])));
  return {
    rows,
    registrations: people.map((p) => ({ eventItemId: (p.event.linked_item_ids ?? [])[0] ?? '', attendance: status(p.attendance), zip: text(p.zip) })),
    survey: answers,
    spanishDates: (await readBoard(monday, spanishSurvey)).map((s) => day(s.date)),
  };
}

export async function writePage(monday, { boardId, doc }, name, markdown, sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); })) {
  const found = await monday.request('query ($boardId: ID!, $doc: [String!]) { boards(ids: [$boardId]) { items_page(limit: 500) { items { id name column_values(ids: $doc) { ... on DocValue { file { doc { id } } } } } } } }', { boardId, doc: [doc] });
  const item = found.boards[0].items_page.items.find((i) => i.name === name);
  const itemId = item?.id ?? (await monday.request('mutation ($boardId: ID!, $name: String!) { create_item(board_id: $boardId, item_name: $name) { id } }', { boardId, name }, { idempotent: false })).create_item.id;
  const docId = item?.column_values[0]?.file?.doc?.id
    ?? (await monday.request('mutation ($itemId: ID!, $column: String!) { create_doc(location: { board: { item_id: $itemId, column_id: $column } }) { id } }', { itemId, column: doc }, { idempotent: false })).create_doc.id;

  // New content first, then the old is removed: a failure half way leaves both, never an empty page.
  const old = await docBlocks(monday, docId);
  const parts = splitMarkdown(markdown);
  // Without a place, Monday adds a part at the end as it last knew it, which can be the end before the part
  // just written, and the two parts come out mixed. So each part goes after the last block of the one before.
  let top = old;
  let after;
  for (const part of parts) {
    const added = (await monday.request('mutation ($docId: ID!, $markdown: String!, $after: String) { add_content_to_doc_from_markdown(docId: $docId, markdown: $markdown, afterBlockId: $after) { success error block_ids } }', { docId, markdown: part, after }, { idempotent: false })).add_content_to_doc_from_markdown;
    if (!added.success) throw new Error(`writing the doc for ${name} failed; run it again to replace what was written`);
    if (parts.length === 1) break;
    top = await blocksAfterAdd(monday, docId, { old, before: top, added: added.block_ids ?? [], name, sleep });
    after = top.at(-1);
  }
  await monday.request('mutation ($docId: ID!, $name: String!) { update_doc_name(docId: $docId, name: $name) }', { docId, name: `${name} report numbers` });
  // Monday deletes at most 100 blocks in one call.
  for (let i = 0; i < old.length; i += 100) await monday.request('mutation ($ids: [ID!]!) { delete_doc_blocks(block_ids: $ids) { id } }', { ids: old.slice(i, i + 100) });
  return itemId;
}

// The doc's top-level blocks once it shows a part just added. They must be the old content, the parts before,
// in order, and then this part: anything else is a mixed page, and stopping here keeps the old content on it.
// The old content's own order doesn't matter: two blocks of an already mixed page can swap between reads.
const READS = 10;
async function blocksAfterAdd(monday, docId, { old, before, added, name, sleep }) {
  const isOld = new Set(old);
  for (let read = 0; read < READS; read++) {
    if (read > 0) await sleep(2000);
    const all = [];
    const top = await docBlocks(monday, docId, all);
    const shown = new Set(all);
    if (top.length === before.length || !added.every((id) => shown.has(id))) continue;
    if (before.some((id, i) => (i < old.length ? !isOld.has(top[i]) : top[i] !== id))) throw new Error(`monday put part of ${name} in the wrong place; run it again to replace the page`);
    return top;
  }
  throw new Error(`the doc for ${name} doesn't show what was just added; run it again to replace the page`);
}

// Top-level blocks only, in page order: a table's cells go with it. `all` collects every block's id.
async function docBlocks(monday, docId, all = []) {
  const ids = [];
  for (let page = 1; ; page++) {
    const { docs } = await monday.request('query ($ids: [ID!], $page: Int) { docs(ids: $ids) { blocks(limit: 100, page: $page) { id parent_block_id } } }', { ids: [docId], page });
    const blocks = docs[0]?.blocks ?? [];
    all.push(...blocks.map((b) => b.id));
    ids.push(...blocks.filter((b) => b.parent_block_id === null).map((b) => b.id));
    if (blocks.length < 100) return ids;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = here('./funder-report.config.json');
  const funders = config.funders.filter((f) => args.funder === null || f.label === args.funder);
  if (funders.length === 0) throw new Error(`--funder must be one of ${config.funders.map((f) => f.label).join(', ')}`);
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) throw new Error('MONDAY_API_TOKEN is required');

  const monday = new MondayGraphQL(config.apiUrl, token);
  const eventbrite = here('../eventbrite-sync/config/svbc.json');
  const tables = { overrides: eventbrite.attendeeSync.zipCounty.overrides, lists: { ...eventbrite.pledge.zipCounty, ...eventbrite.attendeeSync.zipCounty.lists } };
  const data = await readEverything(monday, config);
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

  for (const funder of funders) {
    const report = buildReport({ funder, period: args.period, today, ...data, county: (zip) => countyOf(zip, tables), options: config.options });
    const name = `${funder.label} ${args.period.label}`;
    if (args.apply) console.log(`${name}: wrote item ${await writePage(monday, config.report, name, renderReport(report, { quotes: true }))}`);
    else console.log(`${renderReport(report, { quotes: false })}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`funder-report: ${err.message}`);
    process.exit(2);
  });
}
