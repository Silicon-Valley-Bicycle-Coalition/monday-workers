#!/usr/bin/env node
// Builds the Member Email Results board (or adds what's missing to one), then prints the
// stewardship.results block to paste into config/<env>.json. Operator tool: dry run by default,
// --apply to write, idempotent. The daily Worker creates the month groups and items itself.
// Design: docs/superpowers/specs/2026-12-08-member-email-results-board-design.md
// Runbook: docs/runbooks/member-email-results.md
//
// Usage (from mailchimp-sync/):
//   MONDAY_API_TOKEN=... node scripts/email-results-board.mjs --workspace <id> [--board <id>] [--apply]
//
// Output is board and column ids and titles only. A Monday error's message is never forwarded.
import { readFileSync } from 'node:fs';
import { AmbiguousWriteError, MondayApiError, MondayGraphQL } from '../src/monday/graphql.ts';
import { bareTitle } from '../../scripts/lib/column-titles.mjs';
import { BOARD_NAME, boardDescription, columnDefaults, planBoard, resultsBlock } from './email-results-board-lib.mjs';

const API_URL = 'https://api.monday.com/v2';
const USAGE = 'usage: MONDAY_API_TOKEN=... node scripts/email-results-board.mjs --workspace <id> [--board <id>] [--apply]';
const WINDOW_DAYS = 30;

const numeric = (v, flag) => {
  if (!/^\d+$/.test(v ?? '')) throw new Error(`${flag} must be numeric, got "${v ?? ''}"`);
  return v;
};

export function parseArgs(argv) {
  const out = { workspace: null, board: null, apply: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--apply') out.apply = true;
    else if (flag === '--workspace') out.workspace = numeric(argv[++i], flag);
    else if (flag === '--board') out.board = numeric(argv[++i], flag);
    else throw new Error(`unknown argument "${flag}"`);
  }
  if (out.apply && !out.workspace) throw new Error('--apply needs --workspace, so a write never lands in a workspace you did not name');
  if (out.board && !out.workspace) throw new Error('--board needs --workspace, to check the board is in it');
  return out;
}

const errorLine = (e) =>
  e instanceof AmbiguousWriteError
    ? 'a write may or may not have committed; look in Monday before re-running'
    : e instanceof MondayApiError
      ? `Monday API error (status ${e.httpStatus ?? '?'}, code ${e.code ?? '?'})`
      : e instanceof Error && !(e instanceof SyntaxError) ? e.message : 'unexpected error';

const BOARD_QUERY = 'query ($ids: [ID!]) { boards(ids: $ids) { id name workspace { id } columns { id title type } } }';
const CREATE_BOARD = `mutation ($name: String!, $ws: ID!, $description: String) {
  create_board(board_name: $name, board_kind: public, workspace_id: $ws, description: $description) { id }
}`;
const CREATE_COLUMN = `mutation ($board: ID!, $title: String!, $type: ColumnType!, $defaults: JSON) {
  create_column(board_id: $board, title: $title, column_type: $type, defaults: $defaults) { id }
}`;
const SET_DESCRIPTION = `mutation ($board: ID!, $value: String!) {
  update_board(board_id: $board, board_attribute: description, new_value: $value)
}`;

export async function run(args, { gql, labels, out, err }) {
  let boardId = args.board;
  let existing = [];
  if (boardId) {
    const board = (await gql(BOARD_QUERY, { ids: [boardId] })).boards?.[0];
    if (!board) throw new Error(`board ${boardId} was not found`);
    if (String(board.workspace?.id) !== args.workspace)
      throw new Error(`board ${boardId} is in workspace ${board.workspace?.id ?? '?'}, not ${args.workspace}; refusing`);
    existing = board.columns;
  }
  const plan = planBoard(existing, { labels });
  out(`${boardId ? `board ${boardId}` : `new board "${BOARD_NAME}"`}: ${plan.create.length} column(s) to create`);
  for (const c of plan.create) out(`  column ${c.title} (${c.type})`);
  for (const w of plan.wrongType) {
    err(`  WRONG TYPE: "${w.title}" (${w.id}) is ${w.have}, should be ${w.want}; fix or delete it by hand, then re-run`);
  }
  if (!args.apply) {
    out('dry run: nothing written. Re-run with --apply.');
    return plan.wrongType.length ? 1 : 0;
  }
  if (plan.wrongType.length) return 1;

  if (!boardId) {
    const made = await gql(CREATE_BOARD, { name: BOARD_NAME, ws: args.workspace, description: boardDescription(WINDOW_DAYS) }, { idempotent: false });
    boardId = String(made.create_board.id);
    out(`created board ${boardId}`);
  } else {
    await gql(SET_DESCRIPTION, { board: boardId, value: boardDescription(WINDOW_DAYS) });
  }

  // Plain columns first so the formulas can name their ids.
  const ids = new Map(existing.map((c) => [bareTitle(c.title), c.id]));
  const ordered = [...plan.create.filter((c) => c.type !== 'formula'), ...plan.create.filter((c) => c.type === 'formula')];
  const formulasFailed = [];
  for (const spec of ordered) {
    try {
      const defaults = columnDefaults(spec, ids);
      const made = await gql(CREATE_COLUMN, { board: boardId, title: spec.title, type: spec.type, defaults }, { idempotent: false });
      ids.set(spec.title, made.create_column.id);
      out(`created column ${spec.title}`);
    } catch (e) {
      if (spec.type !== 'formula' || e instanceof AmbiguousWriteError) throw e;
      formulasFailed.push(spec);
      err(`could not create formula column "${spec.title}" (${errorLine(e)}); add it by hand: ${spec.formula}`);
    }
  }

  const final = (await gql(BOARD_QUERY, { ids: [boardId] })).boards[0].columns;
  out('\nPaste into stewardship.results in config/<env>.json (keep the other keys):');
  out(JSON.stringify(resultsBlock(boardId, final), null, 2));
  if (formulasFailed.length) err(`${formulasFailed.length} formula column(s) still to add by hand (see above)`);
  return 0;
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) {
    console.error(`MONDAY_API_TOKEN is not set\n${USAGE}`);
    process.exit(2);
  }
  const config = JSON.parse(readFileSync(new URL('../config/svbc.json', import.meta.url), 'utf8'));
  const labels = Object.values(config.stewardship.plan.labels);
  const client = new MondayGraphQL(API_URL, token);
  try {
    process.exit(await run(args, {
      gql: (q, v, o) => client.request(q, v, o),
      labels,
      out: (l) => console.log(l),
      err: (l) => console.error(l),
    }));
  } catch (e) {
    console.error(errorLine(e));
    process.exit(2);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
