#!/usr/bin/env node
// Read-only preview of the stewardship backlog: reads People, plans the first catch-up run and
// prints what it would send, per stage. Writes nothing and calls only Monday.
//
// The ledger is out of reach, so anyone already emailed is still counted, and no welcome is held
// back as late: every count is an upper bound. Output is dates, stage keys and counts, never an
// address or a name.
//
// Usage (from mailchimp-sync/):
//   MONDAY_API_TOKEN=... node scripts/stewardship-preview.mjs --config config/<env>.json [--from YYYY-MM-DD]
// --from is the stored cursor's next day, if you have it:
//   pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT value FROM stewardship_state"
// (production's D1 id from cloudflare.config.ts)
import { readFileSync } from 'node:fs';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { isDate } from '../src/stewardship/plan.ts';
import { preview } from './stewardship-preview-lib.mjs';

const argIdx = (name) => process.argv.indexOf(name);
const argValue = (name) => (argIdx(name) >= 0 ? process.argv[argIdx(name) + 1] : undefined);

function usage(message) {
  console.error(`${message}\nusage: MONDAY_API_TOKEN=... node scripts/stewardship-preview.mjs --config config/<env>.json [--from YYYY-MM-DD]`);
  process.exit(2);
}

// Copy of todayIn (src/renewalDue/plan.ts), which has runtime imports.
const todayIn = (timeZone, now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

// Copied from scripts/seed-member-emails-off.mjs.
async function readPeople(transport, boardId, columnIds) {
  const FIELDS = 'cursor items { id column_values(ids: $columnIds) { id text ... on EmailValue { email } } }';
  const flatten = (items) => items.map((item) => ({
    id: item.id,
    ...Object.fromEntries(item.column_values.map((cv) => [cv.id, (cv.email || cv.text || '').trim()])),
  }));
  const first = await transport.request(
    `query ($boardId: ID!, $columnIds: [String!]) { boards(ids: [$boardId]) { items_page(limit: 500) { ${FIELDS} } } }`,
    { boardId, columnIds },
  );
  let page = first.boards?.[0]?.items_page;
  if (!page) throw new Error(`board ${boardId} is not readable`);
  const items = flatten(page.items);
  while (page.cursor) {
    const next = await transport.request(
      `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: 500, cursor: $cursor) { ${FIELDS} } }`,
      { cursor: page.cursor, columnIds },
    );
    page = next.next_items_page;
    items.push(...flatten(page.items));
  }
  return items;
}

async function main() {
  const configPath = argValue('--config');
  if (!configPath) usage('--config is required');
  if (!process.env.MONDAY_API_TOKEN) usage('MONDAY_API_TOKEN is not set');
  const from = argValue('--from');
  if (argIdx('--from') >= 0 && !(from && isDate(from))) usage('--from must be a date, YYYY-MM-DD');

  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const { stewardship } = config;
  if (!stewardship) throw new Error('config has no stewardship block');
  const items = await readPeople(
    new MondayGraphQL(config.monday.apiUrl, process.env.MONDAY_API_TOKEN),
    stewardship.boardId,
    Object.values(stewardship.columns),
  );

  const today = todayIn('America/Los_Angeles');
  const r = preview(items, stewardship, { today, from });
  const { summary } = r;
  console.log(`Board ${stewardship.boardId}: ${items.length} items`);
  console.log(`Window: ${r.from} through ${today}${from ? ' (--from, clamped as the run does)' : ' (no cursor: first-run start)'}`);
  console.log('\nWould send, per stage:');
  for (const [stage, n] of Object.entries(summary.byStage).sort()) console.log(`  ${String(n).padStart(6)}  ${stage}`);
  const total = Object.values(summary.byStage).reduce((a, b) => a + b, 0);
  console.log(`  ${String(total).padStart(6)}  total`);
  console.log(`\nLabels to clear: ${summary.cleared}`);
  console.log(`Left out: ${r.skippedNoGift} with no gift on record, ${r.skippedOptOut} with Member Emails Off, ${r.skippedUndeliverable} at an address that bounces`);
  console.log(`Late (due before the normal ${stewardship.plan.catchUpDays}-day window; lapsed never counts): ${summary.late}`);
  console.log(`Runs at ${stewardship.maxSendsPerRun} sends each: ${summary.runs}`);
  console.log('\nUpper bound: D1 is not read, so anyone already emailed (or with an opt-out saved but not yet ticked) is still counted and no welcome is held back as late.');
}

main().catch((err) => {
  console.error(`stewardship-preview: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
  process.exit(1);
});
