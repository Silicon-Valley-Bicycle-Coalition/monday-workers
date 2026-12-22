#!/usr/bin/env node
// Fills in the Education Tracker rows of past classes, so scripts/funder-report.mjs counts them. Rows made by
// attendance-report/scripts/backfill-tracker.mjs have only a date, a funder and a link, and the report
// leaves out a class with no numbers or no Event Type. For each row it fills, when blank:
//   Registered, Checked in, No-shows   from the event's registrations, by the Worker's own rule
//                                      (src/tracker/totals.ts); left blank when nobody was checked in
//   Event Type                         from the class name, or listed when the name doesn't say
//   Event Start, Event End             from Eventbrite; the Tracker works out student-hours from them
//
// It never changes a cell that has a value: numbers are filled only when all three are blank, and times when
// both are. To choose an Event Type yourself, set it on the board first. Each row is read again just before its
// write. Safe to re-run. The Worker's hourly sweep fills rows from attendeeSync.tracker.startDate on, so --to
// must be before that. Production only: the sandbox tracker has no time columns.
//
// Usage (from eventbrite-sync/, the tokens from the operator keychain):
//   node ../scripts/keychain-env.mjs run --env production -- node scripts/backfill-tracker-numbers.mjs     dry run
//     [--apply]              write
//     [--from 2023-01-01]    first class date
//     [--to 2026-09-27]      last class date; staff fill in the rows after it
//     [--pause-ms 250]       wait between Eventbrite reads and between writes
//
// Needs MONDAY_API_TOKEN and EVENTBRITE_PRIVATE_TOKEN. Prints class names, ids and counts, and nothing
// about a person.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { computeTotals } from '../src/tracker/totals.ts';
import { parseCount, parseDay } from './backfill-classes-lib.mjs';
import { readArg } from './backfill-orders-lib.mjs';

const EVENTBRITE_API = 'https://www.eventbriteapi.com/v3';
// Tracker columns that only this script writes; the rest are in config/svbc.json, attendeeSync.tracker.
export const EXTRA_COLUMNS = { eventType: 'color_mm7qgyrm', start: 'hour_mm7q6awd', end: 'hour_mm7q5047' };

export const ON_BIKE = 'Class (on-bike)';
export const PRESENTATION = 'Class (presentation only)';
// The Event Type staff give each kind of class. First match wins, so an online repair class isn't on-bike.
const EVENT_TYPES = [
  { pattern: /\b(online|virtual|classroom)\b/i, type: PRESENTATION },
  { pattern: /learn to ride|bike (repair|maintenance)|smart cycling (part )?2\b/i, type: ON_BIKE },
  { pattern: /smart cycling (part )?1\b|winter biking|e-?bikes?\b|bike commuting|biking basics|women and biking|theft prevention|prevención de robos|modo de transporte|haul/i, type: PRESENTATION },
];
export const eventTypeFromName = (name) => EVENT_TYPES.find((t) => t.pattern.test(name))?.type ?? null;

const FLAGS = { '--apply': false, '--from': true, '--to': true, '--pause-ms': true };

export function parseOptions(argv, startDate) {
  for (let i = 0; i < argv.length; i++) {
    if (!Object.hasOwn(FLAGS, argv[i])) throw new Error(`unknown argument "${argv[i]}"`);
    if (FLAGS[argv[i]]) i++;
  }
  const options = {
    apply: argv.includes('--apply'),
    from: parseDay(readArg(argv, '--from', '2023-01-01'), '--from'),
    to: parseDay(readArg(argv, '--to', '2026-09-27'), '--to'),
    pauseMs: parseCount(readArg(argv, '--pause-ms', '250'), '--pause-ms', 0),
  };
  if (options.from > options.to) throw new Error(`--from ${options.from} is after --to ${options.to}`);
  if (options.to >= startDate) throw new Error(`--to must be before ${startDate}: the Worker fills in rows from then on`);
  return options;
}

const pacific = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

/** Start and end as Pacific hours on `date`, or null when they aren't both on that day, in order. */
export function classTimes(times, date) {
  const read = (iso) => {
    const time = Date.parse(iso ?? '');
    if (Number.isNaN(time)) return null;
    const part = Object.fromEntries(pacific.formatToParts(time).map((p) => [p.type, p.value]));
    return `${part.year}-${part.month}-${part.day}` === date ? { hour: Number(part.hour), minute: Number(part.minute) } : null;
  };
  const [start, end] = [read(times?.startsAt), read(times?.endsAt)];
  if (start === null || end === null || end.hour * 60 + end.minute <= start.hour * 60 + start.minute) return null;
  return { start, end };
}

/** What to write to one row, and what a person still has to look at. */
export function planRow(row, { attendance, times }) {
  const fill = {};
  const notes = [];
  if (row.numbers.every((n) => n === '')) {
    const totals = computeTotals(attendance);
    if (totals !== null) fill.totals = totals;
    else notes.push(attendance.length === 0 ? 'no registrations in monday, so no numbers' : `nobody checked in of ${attendance.length} registered, so no numbers`);
  } else if (row.numbers.some((n) => n === '')) notes.push('some numbers are already typed, so all three are left alone');
  if (row.eventType === '') {
    const type = eventTypeFromName(row.name);
    if (type !== null) fill.eventType = type;
    else notes.push('the name does not say the Event Type: set it on the board');
  }
  if (row.start === null && row.end === null) {
    const found = classTimes(times, row.date);
    if (found !== null) fill.times = found;
    else notes.push('no usable times on Eventbrite, so no student-hours');
  } else if (row.start === null || row.end === null) notes.push('only one of Event Start and Event End is set, so no student-hours');
  return { fill, notes };
}

// ── Monday ─────────────────────────────────────────────────────────────────────────────────────

const CELLS = 'column_values(ids: $columns) { id text value ... on BoardRelationValue { linked_item_ids } }';

async function readBoard(monday, board, columns, rules = null) {
  const { boards } = await monday.request(
    `query ($board: ID!, $columns: [String!], $params: ItemsQuery) { boards(ids: [$board]) { items_page(limit: 500, query_params: $params) { cursor items { id name ${CELLS} } } } }`,
    { board, columns, params: rules === null ? null : { rules } },
  );
  if (boards[0] === undefined) throw new Error(`Monday returned no board ${board}`);
  let page = boards[0].items_page;
  const items = [...page.items];
  while (page.cursor !== null) {
    page = (await monday.request(`query ($cursor: String!, $columns: [String!]) { next_items_page(limit: 500, cursor: $cursor) { cursor items { id name ${CELLS} } } }`, { cursor: page.cursor, columns })).next_items_page;
    items.push(...page.items);
  }
  return items;
}

// Ids in one items() read.
const PAGE = 100;
async function readItems(monday, ids, columns) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += PAGE) {
    const { items } = await monday.request(`query ($ids: [ID!], $columns: [String!]) { items(ids: $ids, limit: ${PAGE}) { id name state ${CELLS} } }`, { ids: ids.slice(i, i + PAGE), columns });
    for (const item of items) found.set(String(item.id), item);
  }
  return found;
}

// A column Monday leaves out of the answer was deleted or retyped, which is not a blank cell to fill.
function cell(item, id) {
  const found = item.column_values.find((c) => c.id === id);
  if (found === undefined) throw new Error(`item ${item.id} came back without column ${id}`);
  return found;
}
const text = (item, id) => (cell(item, id).text ?? '').trim();
// A blank status cell can still carry a label's text; only its null value says it's blank.
const label = (item, id) => (cell(item, id).value === null ? '' : text(item, id));
const links = (item, id) => (cell(item, id).linked_item_ids ?? []).map(String);

const trackerColumns = (t) => [t.dateColumn, t.statusColumn, t.funderColumn, t.crmEventColumn, t.registeredColumn, t.checkedInColumn, t.noShowColumn, ...Object.values(EXTRA_COLUMNS)];

const toRow = (item, t) => ({
  id: String(item.id),
  name: item.name.replace(/\s+/g, ' ').trim(),
  date: text(item, t.dateColumn).slice(0, 10),
  status: label(item, t.statusColumn),
  funder: label(item, t.funderColumn),
  eventIds: links(item, t.crmEventColumn),
  numbers: [t.registeredColumn, t.checkedInColumn, t.noShowColumn].map((id) => text(item, id)),
  eventType: label(item, EXTRA_COLUMNS.eventType),
  start: cell(item, EXTRA_COLUMNS.start).value,
  end: cell(item, EXTRA_COLUMNS.end).value,
});

const filled = (row) => row.numbers.every((n) => n !== '') && row.eventType !== '' && row.start !== null && row.end !== null;
const same = (a, b) => ['date', 'eventIds', 'numbers', 'eventType', 'start', 'end'].every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));

export function columnValues({ totals, eventType, times }, t) {
  return {
    ...(totals && { [t.registeredColumn]: String(totals.registered), [t.checkedInColumn]: String(totals.checkedIn), [t.noShowColumn]: String(totals.noShows) }),
    ...(eventType && { [EXTRA_COLUMNS.eventType]: { label: eventType } }),
    ...(times && { [EXTRA_COLUMNS.start]: times.start, [EXTRA_COLUMNS.end]: times.end }),
  };
}

const clock = ({ hour, minute }) => `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
function describe({ totals, eventType, times }) {
  return [
    totals && `${totals.registered} registered, ${totals.checkedIn} checked in, ${totals.noShows} no-shows`,
    eventType,
    times && `${clock(times.start)} to ${clock(times.end)}`,
  ].filter(Boolean).join('; ') || 'nothing to fill';
}

// A failure's kind, never its message: Monday can echo column values back.
const failure = (err) => `${err?.name ?? 'Error'}${err?.code ? ` (${err.code})` : ''}${err?.httpStatus ? ` HTTP ${err.httpStatus}` : ''}`;

/**
 * The whole run against injected clients, so tests drive it with fakes. monday: { request(query, vars) };
 * eventbrite: { getTimes(eventId) -> { startsAt, endsAt } | null }; io: { log(line), sleep(ms) }.
 * Returns the exit code.
 */
export async function run({ argv, config, monday, eventbrite, io }) {
  const { log, sleep } = io;
  const { tracker: t, events: ec, registrations: rc, volunteerPrograms } = config.attendeeSync;
  const boards = config.monday.boards;
  const { apply, from, to, pauseMs } = parseOptions(argv, t.startDate);

  const rows = (await readBoard(monday, t.boardId, trackerColumns(t))).map((item) => toRow(item, t))
    .filter((row) => row.date >= from && row.date <= to && !t.skipStatusLabels.includes(row.status))
    .sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  const open = rows.filter((row) => !filled(row));
  log(`Tracker rows from ${from} to ${to}: ${rows.length}, of which ${open.length} have something blank`);
  if (open.length === 0) return 0;

  const events = await readItems(monday, [...new Set(open.flatMap((row) => row.eventIds))], [ec.dateColumn, ec.programColumn, ec.eventStatusColumn, ec.eventbriteIdColumn]);
  // The Worker's rule (src/tracker/qualify.ts): a wrong link leaves the row blank, not with another class's numbers.
  const problem = (row) => {
    if (row.eventIds.length !== 1) return row.eventIds.length === 0 ? 'no event linked' : 'more than one event linked';
    const event = events.get(row.eventIds[0]);
    if (event === undefined || event.state !== 'active') return 'its event is gone from the Events board';
    if (text(event, ec.eventbriteIdColumn) === '') return 'not an Eventbrite event';
    if (volunteerPrograms.includes(label(event, ec.programColumn))) return 'a volunteer event';
    if (text(event, ec.dateColumn).slice(0, 10) !== row.date) return 'its date is not the event\'s date';
    if (label(event, ec.eventStatusColumn) !== 'Completed') return 'its event is not Completed';
    return null;
  };
  const usable = open.filter((row) => problem(row) === null);

  const attendance = new Map(usable.map((row) => [row.eventIds[0], []]));
  if (usable.length > 0) {
    const rule = { column_id: rc.eventLinkColumn, compare_value: [...attendance.keys()].map(Number), operator: 'any_of' };
    for (const item of await readBoard(monday, boards['event-registrations'], [rc.eventLinkColumn, rc.attendanceColumn], [rule])) {
      for (const id of links(item, rc.eventLinkColumn)) attendance.get(id)?.push(label(item, rc.attendanceColumn));
    }
  }

  const plans = [];
  for (const row of open) {
    const why = problem(row);
    if (why !== null) {
      log(`${row.date}  ${row.funder.padEnd(4)}  ${row.name}\n    left alone: ${why}`);
      continue;
    }
    let times = null;
    if (row.start === null && row.end === null) {
      times = await eventbrite.getTimes(text(events.get(row.eventIds[0]), ec.eventbriteIdColumn));
      await sleep(pauseMs);
    }
    const { fill, notes } = planRow(row, { attendance: attendance.get(row.eventIds[0]), times });
    log(`${row.date}  ${row.funder.padEnd(4)}  ${row.name}\n    ${describe(fill)}${notes.map((n) => `\n    check: ${n}`).join('')}`);
    if (Object.keys(fill).length > 0) plans.push({ row, fill });
  }
  const having = (key) => plans.filter((p) => p.fill[key] !== undefined).length;
  log(`\nTo fill: ${plans.length} rows (${having('totals')} with numbers, ${having('eventType')} with an Event Type, ${having('times')} with times)`);
  if (!apply) {
    log('Dry run: nothing written. Re-run with --apply to write.');
    return 0;
  }

  let written = 0;
  const changed = [];
  const failed = [];
  for (const { row, fill } of plans) {
    try {
      const item = (await readItems(monday, [row.id], trackerColumns(t))).get(row.id);
      if (item === undefined || item.state !== 'active' || !same(toRow(item, t), row)) {
        changed.push(row.id);
        continue;
      }
      await monday.request(
        'mutation ($board: ID!, $item: ID!, $values: JSON!) { change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values) { id } }',
        { board: t.boardId, item: row.id, values: JSON.stringify(columnValues(fill, t)) },
      );
      written += 1;
    } catch (err) {
      failed.push(row.id);
      log(`row ${row.id}: write failed, ${failure(err)}`);
      if (failed.length === 3 && written === 0) {
        log('Stopped: the first three writes failed.');
        break;
      }
    }
    await sleep(pauseMs);
  }
  if (changed.length > 0) log(`Left alone, changed since the read: ${changed.join(', ')}. Run again for them.`);
  log(`Done: ${written} rows filled${failed.length > 0 ? `, ${failed.length} failed` : ''}.`);
  return failed.length > 0 ? 1 : 0;
}

function eventbriteTimes(token) {
  return {
    async getTimes(eventId) {
      const res = await fetch(`${EVENTBRITE_API}/events/${encodeURIComponent(eventId)}/`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Eventbrite answered HTTP ${res.status} for event ${eventId}`);
      const body = await res.json();
      return { startsAt: body.start?.utc ?? null, endsAt: body.end?.utc ?? null };
    },
  };
}

async function main() {
  const { MONDAY_API_TOKEN: mondayToken, EVENTBRITE_PRIVATE_TOKEN: eventbriteToken } = process.env;
  if (!mondayToken || !eventbriteToken) throw new Error('MONDAY_API_TOKEN and EVENTBRITE_PRIVATE_TOKEN are required');
  const config = JSON.parse(readFileSync(new URL('../config/svbc.json', import.meta.url), 'utf8'));
  return run({
    argv: process.argv.slice(2),
    config,
    monday: new MondayGraphQL(config.monday.apiUrl ?? 'https://api.monday.com/v2', mondayToken),
    eventbrite: eventbriteTimes(eventbriteToken),
    io: { log: (m) => console.log(m), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (err) {
    console.error(`backfill-tracker-numbers: ${err instanceof Error ? err.message : 'failed'}`);
    process.exitCode = 1;
  }
}
