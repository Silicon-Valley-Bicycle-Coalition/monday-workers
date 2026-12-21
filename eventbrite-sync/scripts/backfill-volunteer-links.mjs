#!/usr/bin/env node
// Links open volunteer sign-ups made before the Worker linked at sign-up (2026-12-18) to People, the
// way the volunteer consumer now does for new ones: match People by the sign-up's email, or create
// the person when no one matches (src/matching/people.ts matchPerson, the same code the Worker runs).
// With the link, donation-rollups can show the person as Pending until their shift.
//
// Only open sign-ups: an Eventbrite sign-up (it has an attendee id), not Historical, Status RSVP or
// Confirmed, a Date of today or later (Pacific) or no Date, and no Volunteer link yet. Completed rows
// are left alone, because a link there would count toward membership; that is the Worker's call at
// check-in, not a backfill's. A link staff set is never replaced: each item's link is read again just
// before its write. Safe to stop and re-run. Prints counts and item ids only, never names or addresses.
//
// A sign-up whose email also sits on a sign-up under another name is left for staff: Eventbrite can
// give a buyer's email to every ticket on an order, and matching by it would link one person's shift
// to another person (or create a person with someone else's email).
//
// Usage (from eventbrite-sync/):
//   MONDAY_API_TOKEN=... node scripts/backfill-volunteer-links.mjs --env sandbox           dry run
//   MONDAY_API_TOKEN=... node scripts/backfill-volunteer-links.mjs --env sandbox --apply   write
//     [--env sandbox]    use config/sandbox.json (the token must reach that workspace); production otherwise
//     [--from 2027-01-01] count sign-ups dated this day or later (default: today, Pacific)
//     [--limit 50]       stop after this many writes
//     [--pause-ms 100]   wait between writes

import { fileURLToPath } from 'node:url';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { realEmail, realName } from '../src/eventbrite/placeholder.ts';
import { readArg } from './backfill-orders-lib.mjs';

const OPEN_STATUSES = ['RSVP', 'Confirmed'];
const PLACEHOLDER_COLUMN_ID = 'REPLACE_WITH_COLUMN_ID';

/** Today's date in Pacific time, as YYYY-MM-DD. */
export function pacificToday(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

const emailKey = (email) => realEmail(email)?.toLowerCase() ?? null;
const nameKey = (name) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The rows to link. rows: [{ itemId, attendeeId, status, dateISO, historical, linked, email, name }].
 * Returns { toLink, shared, counts }: shared are open rows left for staff because their email is on
 * another name's sign-up too (any row on the board, any status); counts says why the rest were left.
 */
export function planLinks(rows, fromISO) {
  const counts = { linked: 0, notEventbrite: 0, historical: 0, notOpen: 0, past: 0, noEmail: 0, sharedEmail: 0 };
  const namesByEmail = new Map();
  for (const r of rows) {
    const key = emailKey(r.email);
    if (key === null || nameKey(r.name) === '') continue;
    if (!namesByEmail.has(key)) namesByEmail.set(key, new Set());
    namesByEmail.get(key).add(nameKey(r.name));
  }
  const toLink = [];
  const shared = [];
  for (const r of rows) {
    if (r.attendeeId.trim() === '') counts.notEventbrite += 1;
    else if (r.historical) counts.historical += 1;
    else if (r.linked) counts.linked += 1;
    else if (!OPEN_STATUSES.includes(r.status)) counts.notOpen += 1;
    else if (r.dateISO !== null && r.dateISO < fromISO) counts.past += 1;
    else if (realEmail(r.email) === null) counts.noEmail += 1;
    else if ((namesByEmail.get(emailKey(r.email))?.size ?? 0) > 1) { counts.sharedEmail += 1; shared.push(r); }
    else toLink.push(r);
  }
  return { toLink, shared, counts };
}

async function readBoard(monday, boardId, columnIds) {
  const fields = `cursor items { id column_values(ids: ${JSON.stringify(columnIds)}) { id text value ... on BoardRelationValue { linked_item_ids } } }`;
  const items = [];
  let cursor = null;
  do {
    const page = cursor
      ? (await monday.request(`query ($c: String!) { next_items_page(cursor: $c, limit: 500) { ${fields} } }`, { c: cursor })).next_items_page
      : (await monday.request(`query ($board: ID!) { boards(ids: [$board]) { items_page(limit: 500) { ${fields} } } }`, { board: boardId })).boards[0].items_page;
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor);
  return items;
}

const cell = (item, id) => item.column_values.find((c) => c.id === id) ?? { text: '', value: null, linked_item_ids: [] };
const cellText = (item, id) => (cell(item, id).text ?? '').trim();

// An email cell's address: its stored value's `email`, else its text.
function emailOf(item, id) {
  const { value, text } = cell(item, id);
  try {
    const parsed = value ? JSON.parse(value) : null;
    if (typeof parsed?.email === 'string' && parsed.email.trim() !== '') return parsed.email.trim();
  } catch { /* fall back to the text */ }
  return (text ?? '').trim();
}

// Each item's current link, read just before writing: true when linked, null when the item is gone.
async function readLinked(monday, itemIds, linkColumn) {
  const linked = new Map();
  for (let i = 0; i < itemIds.length; i += 100) {
    const data = await monday.request(
      `query ($ids: [ID!]) { items(ids: $ids, limit: 100) { id state column_values(ids: ${JSON.stringify([linkColumn])}) { id ... on BoardRelationValue { linked_item_ids } } } }`,
      { ids: itemIds.slice(i, i + 100) },
    );
    for (const item of data.items ?? []) {
      linked.set(String(item.id), item.state === 'active' ? (cell(item, linkColumn).linked_item_ids ?? []).length > 0 : null);
    }
  }
  return linked;
}

// A failure's kind, never its message: Monday can echo column values back.
const failure = (err) => `${err?.name ?? 'Error'}${err?.code ? ` (${err.code})` : ''}${err?.httpStatus ? ` HTTP ${err.httpStatus}` : ''}`;
const idList = (ids) => (ids.length === 0 ? '' : `: ${ids.join(', ')}`);

/**
 * The whole backfill against injected clients, so tests drive it with fakes.
 * monday: { request(query, vars) }; people: a MondayClient (findItemByColumnValue, createItem,
 * changeColumnValues) for matchPerson; match: { matchPerson, peopleNameColumns, nameParts } from
 * src/matching (passed in: their extensionless imports load only after main's resolve hook);
 * io: { log(line), sleep(ms), now() }. Returns the exit code.
 */
export async function run({ argv, config, monday, people, match: matching, io }) {
  const { matchPerson, peopleNameColumns, nameParts } = matching;
  const { log } = io;
  let apply, limit, pauseMs, fromISO;
  try {
    apply = argv.includes('--apply');
    limit = Number(readArg(argv, '--limit', Infinity));
    pauseMs = Number(readArg(argv, '--pause-ms', 100));
    fromISO = readArg(argv, '--from', null) ?? pacificToday(io.now());
  } catch (err) {
    log(`backfill-volunteer-links: ${err.message}`);
    return 1;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromISO)) {
    log('backfill-volunteer-links: --from must be a date, YYYY-MM-DD');
    return 1;
  }
  const vc = config.attendeeSync.volunteers;
  const boardId = config.monday.boards.volunteers;
  const peopleBoardId = config.monday.boards['people-live'];
  const needed = ['attendeeIdColumn', 'attendeeNameColumn', 'attendeeEmailColumn', 'statusColumn', 'dateColumn', 'historicalColumn', 'volunteerLinkColumn'];
  const missing = needed.filter((k) => !vc?.[k] || vc[k] === PLACEHOLDER_COLUMN_ID);
  if (!boardId || !peopleBoardId || missing.length > 0) {
    log(`backfill-volunteer-links: config is missing ${[!boardId && 'the volunteers board', !peopleBoardId && 'the people-live board', ...missing].filter(Boolean).join(', ')}`);
    return 1;
  }

  const items = await readBoard(monday, boardId, needed.map((k) => vc[k]));
  const rows = items.map((item) => ({
    itemId: String(item.id),
    attendeeId: cellText(item, vc.attendeeIdColumn),
    status: cellText(item, vc.statusColumn),
    dateISO: cellText(item, vc.dateColumn).slice(0, 10) || null,
    historical: cellText(item, vc.historicalColumn) !== '',
    linked: (cell(item, vc.volunteerLinkColumn).linked_item_ids ?? []).length > 0,
    email: emailOf(item, vc.attendeeEmailColumn),
    name: cellText(item, vc.attendeeNameColumn),
  }));
  const { toLink, shared, counts } = planLinks(rows, fromISO);
  log(`read ${rows.length} Volunteers items; open sign-ups from ${fromISO} to link: ${toLink.length}${idList(toLink.map((r) => r.itemId))}`);
  log(`left alone: already linked ${counts.linked}, not Eventbrite ${counts.notEventbrite}, Historical ${counts.historical}, ` +
    `not RSVP or Confirmed ${counts.notOpen}, dated before ${fromISO} ${counts.past}, no email ${counts.noEmail}, ` +
    `email shared with another name ${counts.sharedEmail}`);
  if (shared.length > 0) log(`for staff to link by hand, email on another name's sign-up too${idList(shared.map((r) => r.itemId))}`);

  const batch = toLink.slice(0, limit);
  if (!apply) {
    // Read-only: who would match an existing person, and who would be created.
    // One lookup per address: an apply creates a person once, and their other sign-ups then match.
    const wouldCreate = [];
    const seen = new Map();
    for (const r of batch) {
      const key = emailKey(r.email);
      if (!seen.has(key)) seen.set(key, await people.findItemByColumnValue(peopleBoardId, config.attendeeSync.peopleEmailColumn, realEmail(r.email)));
      if (seen.get(key) === null) wouldCreate.push(r);
    }
    const newPeople = new Set(wouldCreate.map((r) => emailKey(r.email))).size;
    log(`dry run: ${batch.length - wouldCreate.length} sign-up(s) would link to an existing person; ${wouldCreate.length} would link to ` +
      `${newPeople} new People item(s)${idList(wouldCreate.map((r) => r.itemId))}`);
    log('nothing written; add --apply to write');
    return 0;
  }

  const current = await readLinked(monday, batch.map((r) => r.itemId), vc.volunteerLinkColumn);
  const changed = [];
  const created = [];
  let written = 0;
  let failed = 0;
  for (const r of batch) {
    const now = current.get(r.itemId);
    if (now === undefined || now === null || now === true) {
      changed.push(r.itemId);
      continue;
    }
    try {
      const who = { email: realEmail(r.email), name: realName(r.name), ...nameParts({ name: r.name }) };
      const match = await matchPerson(people, peopleBoardId, config.attendeeSync.peopleEmailColumn, who, peopleNameColumns(config));
      if (match.donorItemId === null) {
        log(`item ${r.itemId}: no person, ${match.reason}`);
        continue;
      }
      if (match.created) created.push(r.itemId);
      await monday.request(
        'mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }',
        { board: boardId, item: r.itemId, values: JSON.stringify({ [vc.volunteerLinkColumn]: { item_ids: [Number(match.donorItemId)] } }) },
      );
      written += 1;
    } catch (err) {
      failed += 1;
      log(`item ${r.itemId}: write failed, ${failure(err)}`);
    }
    await io.sleep(pauseMs);
  }
  if (changed.length > 0) log(`left alone, linked or gone since the read: ${changed.length}${idList(changed)}`);
  if (created.length > 0) log(`created a People item for: ${created.length}${idList(created)}`);
  log(`linked ${written} items${failed > 0 ? `, ${failed} failed` : ''}${batch.length < toLink.length ? `; ${toLink.length - batch.length} left (--limit)` : ''}`);
  return failed > 0 ? 1 : 0;
}

async function main() {
  const { readFileSync } = await import('node:fs');
  const { join, dirname } = await import('node:path');
  const here = dirname(fileURLToPath(import.meta.url));
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) {
    console.error('backfill-volunteer-links: MONDAY_API_TOKEN is required');
    process.exit(1);
  }
  const env = readArg(process.argv, '--env', null) === 'sandbox' ? 'sandbox' : 'production';
  const config = JSON.parse(readFileSync(join(here, '..', 'config', env === 'sandbox' ? 'sandbox.json' : 'svbc.json'), 'utf8'));
  const apiUrl = config.monday.apiUrl ?? 'https://api.monday.com/v2';
  const io = { log: (m) => console.log(`${new Date().toISOString()} ${m}`), sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: () => new Date() };
  // src/ imports each other without the .ts extension (the bundler resolves them); let Node do the same.
  const { registerHooks } = await import('node:module');
  const srcUrl = new URL('../src/', import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const fromSrc = context.parentURL?.startsWith(srcUrl);
      if (fromSrc && specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
        try { return nextResolve(`${specifier}.ts`, context); } catch { /* not a .ts file: resolve as written */ }
      }
      return nextResolve(specifier, context);
    },
  });
  const { HttpMondayClient } = await import('../src/monday/client.ts');
  const { matchPerson, peopleNameColumns } = await import('../src/matching/people.ts');
  const { nameParts } = await import('../src/matching/names.ts');
  console.log(`backfill-volunteer-links: ${env}`);
  process.exit(await run({
    argv: process.argv.slice(2), config, monday: new MondayGraphQL(apiUrl, token), people: new HttpMondayClient(apiUrl, token),
    match: { matchPerson, peopleNameColumns, nameParts }, io,
  }));
}

// The repo's entry-point idiom, not Node's newer main-module flag, which some type-stripping Node versions lack.
if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
