#!/usr/bin/env node
// Provisions the Monday surface dtd-sync writes, creating whatever is missing (idempotent by bare
// column title, so a 🔒 marker added later never causes a duplicate) and printing a config-ready
// JSON block of every column id:
//   Donations: Match Status, DTD Status (raw), Match Company, Matches gift, Match pairing, Sent to DTD
//   People:    DTD Company
//   People (Historical): the same column, same title and type. dtd-sync never writes it there, and
//     the printed block omits its id; people-reclassification moves nobody while a value-bearing
//     column is on only one of the two boards.
//   Board "Matching Gift Program" (program summary) in the given workspace, with DTD data from
//   Board "DTD Sync" (the weekly export routine) in the given workspace: Owner, From DTD, Status
//   Donations table view "Matching gifts to follow up" (Match Status = Waiting for donor, newest first)
// Run once per environment, then paste the output into config/sandbox.json or config/svbc.json.
//
// Usage:
//   MONDAY_API_TOKEN=... node dtd-sync/scripts/setup-columns.mjs --donations <id> --people <id> --people-historical <id> --workspace <id>
//     [--config dtd-sync/config/sandbox.json]   # statusLabels / programSummary keys come from here
//     [--outreach yes]   # also the post-gift email's columns (README, "Post-gift email")
//     [--apply]          # without it, only prints what it would create

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { bareTitle } from '../../scripts/lib/column-titles.mjs';
import { APPLY_FLAG, applyRequested, planFirst, planSummary } from '../../scripts/lib/plan-first.mjs';

export const PROGRAM_BOARD_NAME = 'Matching Gift Program';
export const VIEW_NAME = 'Matching gifts to follow up';
export const WAITING_LABEL = 'Waiting for donor';
export const PAIRING_LABELS = ['Auto', 'Needs review', 'Staff'];
export const SYNC_BOARD_NAME = 'DTD Sync';
// The Status labels the Worker writes by name (src/jobs/weekly.ts STATUS); a write with another label fails.
export const SYNC_STATUS_LABELS = ['Waiting for export', 'Done', 'Needs review'];
// Monday reads an empty status cell as label id 5, so a real label must never sit on it.
export const RESERVED_LABEL_ID = 5;

const WRITTEN_BY = 'Written by dtd-sync';

// Distinct Match Status labels, in first-seen order: the statusLabels values, then Matched, Other, and
// Prompted (the post-gift email's; last, so no earlier label's id moves).
export function matchStatusLabels(statusLabels) {
  return [...new Set([...Object.values(statusLabels), 'Matched', 'Other', 'Prompted'])];
}

// {"0":"A","1":"B",...} skipping RESERVED_LABEL_ID.
export function labelIds(labels) {
  const out = {};
  let id = 0;
  for (const label of labels) {
    if (id === RESERVED_LABEL_ID) id++;
    out[id++] = label;
  }
  return out;
}

const statusDefaults = (labels) => JSON.stringify({ labels: labelIds(labels) });

// Column specs per board. `key` is the config key. `boardRelation: true` points the relation at
// the Donations board itself (filled in by the caller, which knows the id).
export function donationColumnSpecs(statusLabels) {
  return [
    { key: 'matchStatus', title: 'Match Status', type: 'status', description: WRITTEN_BY, labels: matchStatusLabels(statusLabels) },
    { key: 'dtdStatusRaw', title: 'DTD Status (raw)', type: 'text', description: WRITTEN_BY },
    { key: 'matchCompany', title: 'Match Company', type: 'text', description: WRITTEN_BY },
    { key: 'matchesGift', title: 'Matches gift', type: 'board_relation', description: WRITTEN_BY, boardRelation: true },
    { key: 'matchPairing', title: 'Match pairing', type: 'status', description: 'Set Staff to lock a link you made by hand', labels: PAIRING_LABELS },
    { key: 'sentToDtd', title: 'Sent to DTD', type: 'date', description: WRITTEN_BY },
  ];
}

// DTD's export carries no company id or per-donor link, so the old DTD Company ID and DTD match
// link columns are no longer created (an existing one is left alone).
export const PEOPLE_COLUMN_SPECS = [
  { key: 'dtdCompany', title: 'DTD Company', type: 'text', description: WRITTEN_BY },
];

// The DTD Sync board's columns. Status is the board's own Status column; `owner` is the People
// column the weekly item is assigned through.
export const SYNC_BOARD_COLUMN_SPECS = [
  { key: 'owner', title: 'Owner', type: 'people', description: WRITTEN_BY },
  { key: 'fromDtd', title: 'From DTD', type: 'file', description: 'Drop DTD\'s Donations CSV here' },
  { key: 'status', title: 'Status', type: 'status', description: WRITTEN_BY, labels: SYNC_STATUS_LABELS },
];

// The labels of `spec` that the existing column lacks, so a Status column a new board came with
// (Monday's default labels) is caught instead of being treated as done. In a plan the board is
// not created yet, so its Status is plan-first's stand-in, not JSON: nothing to check until --apply.
export function missingStatusLabels(settingsStr, labels) {
  if (typeof settingsStr !== 'string') return [];
  const have = new Set(Object.values(JSON.parse(settingsStr).labels ?? {}));
  return labels.filter((l) => !have.has(l));
}

const CURRENCY = JSON.stringify({ unit: { symbol: '$', direction: 'left', precision: 2 } });
const PROGRAM_TITLES = {
  screened: ['Screened', 'numbers'],
  employerIdentified: ['Employer identified', 'numbers'],
  eligible: ['Eligible', 'numbers'],
  submitted: ['Submitted', 'numbers'],
  matchesPaid: ['Matches paid', 'numbers'],
  matchDollars: ['Match dollars', 'numbers', CURRENCY],
  matchedGiftDollars: ['Matched gift dollars', 'numbers', CURRENCY],
  newMatchingCompanies: ['New matching companies', 'numbers'],
  firstTimeMatchedDonors: ['First-time matched donors', 'numbers'],
  asOf: ['As of', 'date'],
  dtdDataFrom: ['DTD data from', 'date'],
};

// One spec per key of config.programSummary, in config order; fiscalYear is the text column.
// dtdDataFrom is always included: a config written before the column existed doesn't name it.
export function programSummarySpecs(programSummaryKeys) {
  return [...new Set([...programSummaryKeys, 'dtdDataFrom'])].map((key) => {
    if (key === 'fiscalYear') return { key, title: 'Fiscal Year', type: 'text', description: WRITTEN_BY };
    const entry = PROGRAM_TITLES[key];
    if (!entry) throw new Error(`setup-columns: no column title for programSummary.${key}`);
    const [title, type, defaults] = entry;
    return { key, title, type, description: WRITTEN_BY, defaults };
  });
}

// The post-gift email's own columns, created only with --outreach yes and printed under `outreach`.
export const OUTREACH_DONATION_SPECS = [
  { key: 'matchPromptSent', title: 'Match Prompt Sent', type: 'date', description: WRITTEN_BY },
];
export const OUTREACH_PROGRAM_SPECS = [
  { key: 'prompted', title: 'Prompted', type: 'numbers', description: WRITTEN_BY },
  { key: 'promptedMatched', title: 'Prompted and matched', type: 'numbers', description: WRITTEN_BY },
  { key: 'promptedMatchDollars', title: 'Prompted match dollars', type: 'numbers', description: WRITTEN_BY, defaults: CURRENCY },
];

// People columns the email reads. Other Workers and the import own them, so they are found, never created.
export function outreachPeopleIds(peopleColumns) {
  const byTitle = indexByTitle(peopleColumns);
  return Object.fromEntries([['employerName', 'Employer Name'], ['doNotSolicit', 'Do Not Solicit']].map(([key, title]) => {
    const hit = byTitle.get(title);
    if (!hit) throw new Error(`setup-columns: People has no "${title}" column`);
    return [key, hit.id];
  }));
}

// Index existing columns by bare title.
export function indexByTitle(columns) {
  return new Map(columns.map((c) => [bareTitle(c.title), c]));
}

// Splits specs into those already on the board (key → id) and those still to create.
export function planColumns(specs, existingColumns) {
  const byTitle = indexByTitle(existingColumns);
  const have = {};
  const missing = [];
  for (const spec of specs) {
    const hit = byTitle.get(spec.title);
    if (hit) have[spec.key] = hit.id;
    else missing.push(spec);
  }
  return { have, missing };
}

// Specs whose title is already on the board with another type. planColumns would call that column
// done, but people-reclassification pairs columns by title and type, so it would still block moves.
export function typeConflicts(specs, existingColumns) {
  const byTitle = indexByTitle(existingColumns);
  return specs.flatMap((spec) => {
    const hit = byTitle.get(spec.title);
    return hit && hit.type !== spec.type ? [{ title: spec.title, expected: spec.type, actual: hit.type }] : [];
  });
}

// Puts the People columns on both People boards, checking both before creating anything, and
// returns the People ids only: those are the ones config needs.
export async function ensurePeopleColumns(args, { readBoard, ensureColumns }) {
  const people = await readBoard(args.people);
  const historical = await readBoard(args['people-historical']);
  for (const board of [people, historical]) {
    const [conflict] = typeConflicts(PEOPLE_COLUMN_SPECS, board.columns);
    if (conflict) throw new Error(`setup-columns: ${board.name}: "${conflict.title}" is ${conflict.actual}, needs ${conflict.expected}; fix it by hand and re-run`);
  }
  const ids = await ensureColumns(people, PEOPLE_COLUMN_SPECS);
  await ensureColumns(historical, PEOPLE_COLUMN_SPECS);
  return ids;
}

export function createColumnDefaults(spec, donationsBoardId) {
  if (spec.type === 'status') return statusDefaults(spec.labels);
  if (spec.boardRelation) return JSON.stringify({ boardIds: [Number(donationsBoardId)] });
  return spec.defaults;
}

// The label index Monday gave a status label, from the column's settings_str.
export function labelIndex(settingsStr, label) {
  const labels = JSON.parse(settingsStr).labels ?? {};
  const hit = Object.entries(labels).find(([, name]) => name === label);
  return hit ? Number(hit[0]) : undefined;
}

export const viewFilter = (matchStatusColumnId, waitingIndex) => ({
  operator: 'and',
  rules: [{ column_id: matchStatusColumnId, compare_value: [waitingIndex], operator: 'any_of' }],
});

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith('--') || value === undefined || value.startsWith('--')) throw new Error(`setup-columns: ${flag} needs a value`);
    out[flag.slice(2)] = value;
  }
  for (const k of ['donations', 'people', 'people-historical', 'workspace']) {
    if (!/^\d+$/.test(out[k] ?? '')) throw new Error(`setup-columns: --${k} <numeric id> is required`);
  }
  if (out.outreach !== undefined && out.outreach !== 'yes') throw new Error('setup-columns: --outreach takes only "yes"; leave it out otherwise');
  if (out.people === out['people-historical']) throw new Error('setup-columns: --people and --people-historical must be different boards');
  return out;
}

async function main() {
  // --apply is the one flag without a value, so it is taken out before the pairs are parsed.
  const apply = applyRequested();
  const args = parseArgs(process.argv.slice(2).filter((a) => a !== APPLY_FLAG));
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) throw new Error('setup-columns: MONDAY_API_TOKEN is required');
  const configPath = args.config ?? fileURLToPath(new URL('../config/sandbox.json', import.meta.url));
  const config = JSON.parse(readFileSync(configPath, 'utf8'));

  // The Worker's own copy of the Monday transport; imported as TypeScript (Node type stripping).
  const { MondayGraphQL } = await import('../src/monday/graphql.ts');
  const monday = new MondayGraphQL('https://api.monday.com/v2', token);
  // Mutations that may have committed throw AmbiguousWriteError instead of retrying into a duplicate.
  // Plan first: without --apply a mutation is printed, not sent (scripts/lib/plan-first.mjs).
  const graphql = planFirst((query, variables) => monday.request(query, variables, { idempotent: !/^\s*mutation\b/.test(query) }), { apply, name: 'setup-columns' });
  const log = (msg) => console.error(`setup-columns: ${msg}`);

  async function readBoard(id) {
    const data = await graphql('query ($ids: [ID!]) { boards(ids: $ids) { id name columns { id title type settings_str } } }', { ids: [id] });
    const board = data.boards?.[0];
    if (!board) throw new Error(`setup-columns: board ${id} not found`);
    return board;
  }

  async function ensureColumns(board, specs) {
    const { have, missing } = planColumns(specs, board.columns);
    for (const [key, id] of Object.entries(have)) log(`${board.name}: exists "${specs.find((s) => s.key === key).title}" → ${id}`);
    const ids = { ...have };
    for (const spec of missing) {
      const created = await graphql(
        `mutation ($board: ID!, $title: String!, $type: ColumnType!, $defaults: JSON, $description: String) {
           create_column (board_id: $board, title: $title, column_type: $type, defaults: $defaults, description: $description) { id } }`,
        { board: board.id, title: spec.title, type: spec.type, defaults: createColumnDefaults(spec, args.donations), description: spec.description });
      ids[spec.key] = created.create_column.id;
      if (apply) log(`${board.name}: created "${spec.title}" → ${ids[spec.key]}`);
    }
    return Object.fromEntries(specs.map((s) => [s.key, ids[s.key]]));
  }

  const donationsBoard = await readBoard(args.donations);
  const donations = await ensureColumns(donationsBoard, donationColumnSpecs(config.statusLabels));
  const people = await ensurePeopleColumns(args, { readBoard, ensureColumns });

  // Program summary board, found by name inside the workspace.
  const inWorkspace = await graphql('query ($ws: [ID!]) { boards(workspace_ids: $ws, limit: 100) { id name } }', { ws: [args.workspace] });
  let summary = inWorkspace.boards.find((b) => b.name === PROGRAM_BOARD_NAME);
  if (summary) log(`exists board "${PROGRAM_BOARD_NAME}" → ${summary.id}`);
  else {
    const created = await graphql(
      'mutation ($name: String!, $ws: ID) { create_board (board_name: $name, board_kind: public, workspace_id: $ws) { id } }',
      { name: PROGRAM_BOARD_NAME, ws: args.workspace });
    summary = { id: created.create_board.id };
    if (apply) log(`created board "${PROGRAM_BOARD_NAME}" → ${summary.id}`);
  }
  const summaryBoard = await readBoard(summary.id);
  const programSummary = await ensureColumns(summaryBoard, programSummarySpecs(Object.keys(config.programSummary)));

  let outreach;
  if (args.outreach) {
    outreach = {
      donations: await ensureColumns(donationsBoard, OUTREACH_DONATION_SPECS),
      people: outreachPeopleIds((await readBoard(args.people)).columns),
      programSummary: await ensureColumns(summaryBoard, OUTREACH_PROGRAM_SPECS),
    };
  }

  // The DTD Sync board: private (the weekly files hold donor emails), created by name in the
  // workspace. Staff are added to it by hand afterwards (docs/runbooks/dtd-weekly-sync.md).
  let syncBoard = inWorkspace.boards.find((b) => b.name === SYNC_BOARD_NAME);
  if (syncBoard) log(`exists board "${SYNC_BOARD_NAME}" → ${syncBoard.id}`);
  else {
    const created = await graphql(
      'mutation ($name: String!, $ws: ID) { create_board (board_name: $name, board_kind: private, workspace_id: $ws) { id } }',
      { name: SYNC_BOARD_NAME, ws: args.workspace });
    syncBoard = { id: created.create_board.id };
    if (apply) log(`created board "${SYNC_BOARD_NAME}" → ${syncBoard.id}`);
  }
  const syncBoardRead = await readBoard(syncBoard.id);
  // A new board comes with its own Status column and Monday's default labels; the Worker writes
  // three named labels, and a write with any other fails, so stop rather than call it done.
  const syncStatus = syncBoardRead.columns.find((c) => c.type === 'status' && bareTitle(c.title) === 'Status');
  const absent = syncStatus ? missingStatusLabels(syncStatus.settings_str, SYNC_STATUS_LABELS) : [];
  if (absent.length > 0) {
    throw new Error(`setup-columns: ${SYNC_BOARD_NAME}: Status lacks the label(s) ${absent.map((l) => `"${l}"`).join(', ')}; edit its labels by hand to exactly ${SYNC_STATUS_LABELS.join(', ')} and re-run`);
  }
  const dtdSyncBoard = { boardId: Number(syncBoard.id) || null, ...(await ensureColumns(syncBoardRead, SYNC_BOARD_COLUMN_SPECS)) };

  // View: re-read Match Status for its label index, then create unless a view of that name exists.
  const fresh = await readBoard(args.donations);
  const statusCol = fresh.columns.find((c) => c.id === donations.matchStatus);
  // In a plan, Match Status may be one of the columns not created yet: the view then has nothing
  // to filter on until --apply has made it.
  if (!apply && statusCol === undefined) {
    log(`would create view "${VIEW_NAME}" once Match Status exists`);
    console.log(JSON.stringify({ boards: { programSummary: Number(summary.id) || null }, donations, people, programSummary, dtdSyncBoard, ...(outreach ? { outreach } : {}) }, null, 2));
    planSummary('setup-columns', apply, graphql.planned + 1);
    return;
  }
  const waiting = labelIndex(statusCol.settings_str, WAITING_LABEL);
  if (waiting === undefined) throw new Error(`setup-columns: Match Status has no "${WAITING_LABEL}" label`);
  const views = await graphql('query ($ids: [ID!]) { boards(ids: $ids) { views { id name } } }', { ids: [args.donations] });
  const existingView = views.boards[0].views.find((v) => v.name === VIEW_NAME);
  let viewId;
  if (existingView) {
    viewId = existingView.id;
    log(`exists view "${VIEW_NAME}" → ${viewId}`);
  } else {
    const created = await graphql(
      `mutation ($board: ID!, $name: String, $filter: ItemsQueryGroup, $sort: [ItemsQueryOrderBy!]) {
         create_view_table (board_id: $board, name: $name, filter: $filter, sort: $sort) { id } }`,
      { board: args.donations, name: VIEW_NAME, filter: viewFilter(donations.matchStatus, waiting), sort: [{ column_id: fresh.columns.find((c) => bareTitle(c.title) === 'Date').id, direction: 'desc' }] });
    viewId = created.create_view_table.id;
    if (apply) log(`created view "${VIEW_NAME}" → ${viewId}`);
  }

  console.log(JSON.stringify({ boards: { programSummary: Number(summary.id) || null }, donations, people, programSummary, dtdSyncBoard, ...(outreach ? { outreach } : {}), viewId }, null, 2));
  planSummary('setup-columns', apply, graphql.planned);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
