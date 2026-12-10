#!/usr/bin/env node
// Puts the event's day in front of the name of every Eventbrite item on the Events board
// ("2026-12-12 Bike Safety 101"), the form the Worker now writes for new and updated events.
// Run it once per environment, right after the deploy that brings that naming. Skips items that
// are not active, lack an Eventbrite id or a date, or are already dated, so stopping and
// re-running is safe. Prints counts and item ids, never names.
//
// Usage (from eventbrite-sync/):
//   MONDAY_API_TOKEN=... node scripts/date-event-names.mjs --dry-run
//   MONDAY_API_TOKEN=... node scripts/date-event-names.mjs
//     [--env sandbox]    use config/sandbox.json (the token must reach that workspace)
//     [--limit 50]       stop after this many writes
//     [--pause-ms 100]   wait between writes

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { readArg } from './backfill-orders-lib.mjs';
import { planRenames } from './date-event-names-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const token = process.env.MONDAY_API_TOKEN;
if (!token) {
  console.error('date-event-names: MONDAY_API_TOKEN is required');
  process.exit(1);
}
const dryRun = process.argv.includes('--dry-run');
const limit = Number(readArg(process.argv, '--limit', Infinity));
const pauseMs = Number(readArg(process.argv, '--pause-ms', 100));
const configFile = readArg(process.argv, '--env', null) === 'sandbox' ? 'sandbox.json' : 'svbc.json';
const config = JSON.parse(readFileSync(join(HERE, '..', 'config', configFile), 'utf8'));

const { events: eventsBoard } = config.monday.boards;
const { eventbriteIdColumn, dateColumn } = config.attendeeSync.events;
const client = new MondayGraphQL('https://api.monday.com/v2', token);
const log = (m) => console.log(`${new Date().toISOString()} ${m}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readEvents() {
  const fields = `cursor items { id name state column_values(ids: ["${eventbriteIdColumn}", "${dateColumn}"]) { id text } }`;
  const rows = [];
  let cursor = null;
  do {
    const page = cursor
      ? (await client.request(`query ($c: String!) { next_items_page(cursor: $c, limit: 500) { ${fields} } }`, { c: cursor })).next_items_page
      : (await client.request(`query ($b: ID!) { boards(ids: [$b]) { items_page(limit: 500) { ${fields} } } }`, { b: eventsBoard })).boards[0].items_page;
    for (const item of page.items) {
      const col = (id) => item.column_values.find((c) => c.id === id);
      rows.push({
        itemId: item.id,
        name: item.name,
        state: item.state,
        eventbriteId: col(eventbriteIdColumn)?.text ?? '',
        date: col(dateColumn)?.text ?? '',
      });
    }
    cursor = page.cursor;
  } while (cursor);
  return rows;
}

const items = await readEvents();
const plan = planRenames(items);
log(`to rename ${plan.length} of ${items.length} items`);
if (dryRun) {
  for (const { itemId } of plan) log(`would rename item ${itemId}`);
  process.exit(0);
}

let done = 0;
const failed = [];
for (const { itemId, name } of plan.slice(0, limit)) {
  try {
    await client.request(
      `mutation ($b: ID!, $i: ID!, $v: JSON!) { change_multiple_column_values(board_id: $b, item_id: $i, column_values: $v) { id } }`,
      { b: eventsBoard, i: itemId, v: JSON.stringify({ name }) },
    );
    done++;
  } catch (err) {
    failed.push(itemId);
    log(`item ${itemId} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  if ((done + failed.length) % 100 === 0) log(`renamed ${done}, failed ${failed.length}`);
  await sleep(pauseMs);
}
log(`done: renamed ${done}, failed ${failed.length}. Re-run to pick up anything left.`);
process.exit(failed.length > 0 ? 1 : 0);
