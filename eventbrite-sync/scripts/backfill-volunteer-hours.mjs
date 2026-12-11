#!/usr/bin/env node
// Fills Hours on past Completed volunteer sign-ups (#182), as the Worker now does for new ones: a row
// with both Start and End Time is credited its own shift, at most attendeeSync.volunteerHoursCapPerDay;
// any other row, the whole event's scheduled length (every volunteer listing with the same name and
// date, earliest start to latest end), capped at that for each Pacific day it spans.
//
// Only Eventbrite sign-ups (an attendee id) that are Completed, not Historical, with Hours blank. Anything
// already in Hours, a staff correction or a 0, stays: Monday is the record. Each item's Hours is read
// again just before its write, so a value staff set since the plan isn't overwritten. Safe to re-run.
// Events times come from Eventbrite (the Events board stores dates only). Prints counts and item ids
// only, never names or addresses.
//
// Cancel duplicate registrations in Eventbrite first (#5): two tickets for one event are credited twice.
//
// Usage (from eventbrite-sync/):
//   MONDAY_API_TOKEN=... EVENTBRITE_PRIVATE_TOKEN=... node scripts/backfill-volunteer-hours.mjs          dry run
//   MONDAY_API_TOKEN=... EVENTBRITE_PRIVATE_TOKEN=... node scripts/backfill-volunteer-hours.mjs --apply  write
//     [--env sandbox]    use config/sandbox.json (the token must reach that workspace)
//     [--limit 50]       stop after this many writes
//     [--pause-ms 100]   wait between Eventbrite reads and between writes

import { fileURLToPath } from 'node:url';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { readArg } from './backfill-orders-lib.mjs';
import { statusLabel, isoDate } from './backfill-volunteers-lib.mjs';
import { SKIP_REASONS, eligibleRows, eventListingIds, isChecked, planHours } from './backfill-volunteer-hours-lib.mjs';

const PLACEHOLDER_COLUMN_ID = 'REPLACE_WITH_COLUMN_ID';
const EVENTBRITE_API = 'https://www.eventbriteapi.com/v3';

async function readBoard(client, boardId, columnIds) {
  const fields = `cursor items { id name column_values(ids: ${JSON.stringify(columnIds)}) { id text value ... on BoardRelationValue { linked_item_ids } } }`;
  const items = [];
  let cursor = null;
  do {
    const page = cursor
      ? (await client.request(`query ($c: String!) { next_items_page(cursor: $c, limit: 500) { ${fields} } }`, { c: cursor })).next_items_page
      : (await client.request(`query ($board: ID!) { boards(ids: [$board]) { items_page(limit: 500) { ${fields} } } }`, { board: boardId })).boards[0].items_page;
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return items;
}

const cell = (item, id) => item.column_values.find((c) => c.id === id) ?? { text: '', value: null, linked_item_ids: [] };
const cellText = (item, id) => (cell(item, id).text ?? '').trim();

// Each item's current Hours text, read just before writing.
async function readHours(client, itemIds, hoursColumn) {
  const hours = new Map();
  for (let i = 0; i < itemIds.length; i += 100) {
    const data = await client.request(
      `query ($ids: [ID!]) { items(ids: $ids, limit: 100) { id state column_values(ids: ${JSON.stringify([hoursColumn])}) { id text value } } }`,
      { ids: itemIds.slice(i, i + 100) },
    );
    for (const item of data.items ?? []) hours.set(String(item.id), item.state === 'active' ? cellText(item, hoursColumn) : null);
  }
  return hours;
}

// A failure's kind, never its message: Monday can echo column values back.
const failure = (err) => `${err?.name ?? 'Error'}${err?.code ? ` (${err.code})` : ''}${err?.httpStatus ? ` HTTP ${err.httpStatus}` : ''}`;
const idList = (ids) => (ids.length === 0 ? '' : `: ${ids.join(', ')}`);

/**
 * The whole backfill against injected clients, so tests drive it with fakes.
 * monday: { request(query, vars) }; eventbrite: { getTimes(eventId) -> { startsAt, endsAt } | null };
 * io: { log(line), sleep(ms) }. Returns the process exit code.
 */
export async function run({ argv, config, monday, eventbrite, io }) {
  const { log } = io;
  let apply, limit, pauseMs;
  try {
    apply = argv.includes('--apply');
    limit = Number(readArg(argv, '--limit', Infinity));
    pauseMs = Number(readArg(argv, '--pause-ms', 100));
  } catch (err) {
    log(`backfill-volunteer-hours: ${err.message}`);
    return 1;
  }
  const vc = config.attendeeSync.volunteers;
  const ec = config.attendeeSync.events;
  const { volunteers: volunteersBoard, events: eventsBoard } = config.monday.boards;
  if (vc.hoursColumn === PLACEHOLDER_COLUMN_ID || volunteersBoard === null || eventsBoard === null) {
    log('backfill-volunteer-hours: attendeeSync.volunteers.hoursColumn and the Volunteers and Events boards must be configured');
    return 1;
  }
  const { volunteerPrograms, volunteerHoursCapPerDay: capPerDay } = config.attendeeSync;

  const hasTimes = ![vc.startTimeColumn, vc.endTimeColumn].some((c) => c === undefined || c === PLACEHOLDER_COLUMN_ID);
  const timeColumns = hasTimes ? [vc.startTimeColumn, vc.endTimeColumn] : [];
  const rows = (await readBoard(monday, volunteersBoard, [vc.statusColumn, vc.hoursColumn, vc.historicalColumn, vc.attendeeIdColumn, vc.listingColumn, ...timeColumns])).map((item) => {
    const status = cell(item, vc.statusColumn);
    return {
      itemId: String(item.id),
      status: statusLabel(status.text, status.value),
      hours: cellText(item, vc.hoursColumn),
      historical: isChecked(cell(item, vc.historicalColumn).value),
      attendeeId: cellText(item, vc.attendeeIdColumn),
      start: hasTimes ? cell(item, vc.startTimeColumn).value : null,
      end: hasTimes ? cell(item, vc.endTimeColumn).value : null,
      listingItemId: (cell(item, vc.listingColumn).linked_item_ids ?? []).map(String)[0] ?? null,
    };
  });
  const eligible = eligibleRows(rows);
  log(`Volunteers: ${rows.length} items, ${eligible.length} Completed Eventbrite sign-ups with blank Hours`);
  if (eligible.length === 0) return 0;

  const events = new Map((await readBoard(monday, eventsBoard, [ec.dateColumn, ec.programColumn, ec.eventbriteIdColumn])).map((item) => {
    const program = cell(item, ec.programColumn);
    return [String(item.id), { name: item.name, date: isoDate(cellText(item, ec.dateColumn)), program: statusLabel(program.text, program.value), eventbriteId: cellText(item, ec.eventbriteIdColumn) }];
  }));

  const needed = new Set();
  for (const row of eligible) {
    if (row.listingItemId === null) continue;
    for (const id of eventListingIds(row.listingItemId, events, volunteerPrograms) ?? []) needed.add(id);
  }
  const times = new Map();
  for (const id of needed) {
    times.set(id, await eventbrite.getTimes(id));
    await io.sleep(pauseMs);
  }
  log(`Eventbrite: read ${needed.size} listings, ${[...times.values()].filter((t) => t === null).length} not found`);

  const { writes, skipped } = planHours(eligible, events, times, { volunteerPrograms, capPerDay });
  log(`plan: ${writes.length} to fill, ${writes.reduce((sum, w) => sum + w.hours, 0).toFixed(2)} hours in all`);
  for (const reason of SKIP_REASONS) if (skipped[reason].length > 0) log(`skipped ${reason}: ${skipped[reason].length}${idList(skipped[reason])}`);
  if (!apply) {
    log('dry run: nothing written. Re-run with --apply to write.');
    return 0;
  }

  const batch = writes.slice(0, limit);
  const current = await readHours(monday, batch.map((w) => w.itemId), vc.hoursColumn);
  let written = 0;
  let failed = 0;
  const changed = [];
  for (const { itemId, hours } of batch) {
    const now = current.get(itemId);
    if (now === undefined || now === null || now !== '') {
      changed.push(itemId);
      continue;
    }
    try {
      await monday.request(
        'mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }',
        { board: volunteersBoard, item: itemId, values: JSON.stringify({ [vc.hoursColumn]: String(hours) }) },
      );
      written += 1;
    } catch (err) {
      failed += 1;
      log(`item ${itemId}: write failed, ${failure(err)}`);
    }
    await io.sleep(pauseMs);
  }
  if (changed.length > 0) log(`left alone, Hours set or item gone since the read: ${changed.length}${idList(changed)}`);
  log(`wrote Hours on ${written} items${failed > 0 ? `, ${failed} failed` : ''}${batch.length < writes.length ? `; ${writes.length - batch.length} left (--limit)` : ''}`);
  return failed > 0 ? 1 : 0;
}

function eventbriteTimes(token) {
  return {
    async getTimes(eventId) {
      const res = await fetch(`${EVENTBRITE_API}/events/${encodeURIComponent(eventId)}/`, { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Eventbrite answered HTTP ${res.status} for event ${eventId}`);
      const body = await res.json();
      return { startsAt: body.start?.utc ?? null, endsAt: body.end?.utc ?? null };
    },
  };
}

async function main() {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const mondayToken = process.env.MONDAY_API_TOKEN;
  const eventbriteToken = process.env.EVENTBRITE_PRIVATE_TOKEN;
  if (!mondayToken || !eventbriteToken) {
    console.error('backfill-volunteer-hours: MONDAY_API_TOKEN and EVENTBRITE_PRIVATE_TOKEN are required');
    process.exit(1);
  }
  const env = readArg(process.argv, '--env', null) === 'sandbox' ? 'sandbox' : 'production';
  const config = JSON.parse(readFileSync(join(here, '..', 'config', env === 'sandbox' ? 'sandbox.json' : 'svbc.json'), 'utf8'));
  const io = { log: (m) => console.log(`${new Date().toISOString()} ${m}`), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
  const monday = new MondayGraphQL(config.monday.apiUrl ?? 'https://api.monday.com/v2', mondayToken);
  process.exit(await run({ argv: process.argv.slice(2), config, monday, eventbrite: eventbriteTimes(eventbriteToken), io }));
}

// The repo's entry-point idiom, not Node's newer main-module flag, which some type-stripping Node versions lack.
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
