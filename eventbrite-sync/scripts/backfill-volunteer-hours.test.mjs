import { describe, it, expect } from 'vitest';
import { run } from './backfill-volunteer-hours.mjs';
import { testConfig } from '../src/test/testConfig';
import production from '../config/svbc.json';
import sandbox from '../config/sandbox.json';

const config = testConfig();
const vc = config.attendeeSync.volunteers;
const ec = config.attendeeSync.events;
const { volunteers: VOL_BOARD, events: EVENTS_BOARD } = config.monday.boards;

const status = (id, label) => ({ id, text: label, value: label === '' ? null : JSON.stringify({ index: 1 }) });
const text = (id, t) => ({ id, text: t, value: t === '' ? null : JSON.stringify(t) });
const rel = (id, ids) => ({ id, text: '', value: null, linked_item_ids: ids });

function volunteer(id, { st = 'Completed', hours = '', historical = false, attendeeId = `a${id}`, listing = '900' } = {}) {
  return {
    id, name: `Secret Name ${id}`,
    column_values: [
      status(vc.statusColumn, st), text(vc.hoursColumn, hours), { id: vc.historicalColumn, text: historical ? 'v' : '', value: historical ? '{"checked":"true"}' : null },
      text(vc.attendeeIdColumn, attendeeId), rel(vc.listingColumn, listing === null ? [] : [listing]),
    ],
  };
}

const eventItem = (id, name, date, program, eventbriteId) => ({ id, name, column_values: [text(ec.dateColumn, date), status(ec.programColumn, program), text(ec.eventbriteIdColumn, eventbriteId)] });
const EVENTS = [
  eventItem('900', 'Earth Day Valet', '2026-04-18', 'Volunteering', '101'),
  eventItem('901', 'Earth Day Valet', '2026-04-18', 'Volunteering', '102'),
];
const TIMES = {
  101: { startsAt: '2026-04-18T15:00:00Z', endsAt: '2026-04-18T19:00:00Z' },
  102: { startsAt: '2026-04-18T19:00:00Z', endsAt: '2026-04-18T23:00:00Z' },
};

// A fake Monday routed by what each request asks for; `hoursNow` is Hours as read just before writing.
function fakeMonday(volunteers, { hoursNow = {}, failFor = new Set() } = {}) {
  const state = { writes: [] };
  const page = (items) => ({ cursor: null, items });
  state.client = {
    async request(query, vars) {
      if (query.includes('change_multiple_column_values')) {
        if (failFor.has(vars.item)) throw Object.assign(new Error('Secret Name echoed'), { name: 'MondayApiError', httpStatus: 500 });
        state.writes.push({ board: vars.board, item: vars.item, values: JSON.parse(vars.values) });
        return { change_multiple_column_values: { id: vars.item } };
      }
      if (query.includes('items(ids:')) {
        return { items: vars.ids.map((id) => ({ id, state: hoursNow[id] === 'gone' ? 'archived' : 'active', column_values: [text(vc.hoursColumn, hoursNow[id] === 'gone' ? '' : (hoursNow[id] ?? ''))] })) };
      }
      if (vars.board === VOL_BOARD) return { boards: [{ items_page: page(volunteers) }] };
      if (vars.board === EVENTS_BOARD) return { boards: [{ items_page: page(EVENTS) }] };
      throw new Error(`unexpected request: ${query}`);
    },
  };
  return state;
}

async function backfill(argv, volunteers, opts = {}) {
  const monday = fakeMonday(volunteers, opts);
  const lines = [];
  const reads = [];
  const eventbrite = { getTimes: async (id) => { reads.push(id); return TIMES[id] ?? null; } };
  const code = await run({ argv, config: opts.config ?? config, monday: monday.client, eventbrite, io: { log: (l) => lines.push(l), sleep: async () => {} } });
  return { code, writes: monday.writes, lines, reads };
}

describe('backfill-volunteer-hours', () => {
  it('dry run: plans the whole event for eligible rows and writes nothing', async () => {
    const vols = [volunteer('1'), volunteer('2', { listing: '901' }), volunteer('3', { st: 'RSVP' }), volunteer('4', { hours: '2' }), volunteer('5', { historical: true }), volunteer('6', { attendeeId: '' })];
    const { code, writes, lines, reads } = await backfill([], vols);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(reads.sort()).toEqual(['101', '102']);
    expect(lines).toContain('plan: 2 to fill, 16.00 hours in all');
    expect(lines.at(-1)).toMatch(/dry run/);
  });

  it('--apply writes Hours as text on each planned item', async () => {
    const { code, writes } = await backfill(['--apply'], [volunteer('1'), volunteer('2', { listing: null })]);
    expect(code).toBe(0);
    expect(writes).toEqual([{ board: VOL_BOARD, item: '1', values: { [vc.hoursColumn]: '8' } }]);
  });

  it('leaves an item whose Hours was set, or which was archived, since the read', async () => {
    const { writes, lines } = await backfill(['--apply'], [volunteer('1'), volunteer('2'), volunteer('3')], { hoursNow: { 1: '5', 2: 'gone' } });
    expect(writes.map((w) => w.item)).toEqual(['3']);
    expect(lines).toContain('left alone, Hours set or item gone since the read: 2: 1, 2');
  });

  it('stops at --limit', async () => {
    const { writes, lines } = await backfill(['--apply', '--limit', '1'], [volunteer('1'), volunteer('2')]);
    expect(writes).toHaveLength(1);
    expect(lines.at(-1)).toBe('wrote Hours on 1 items; 1 left (--limit)');
  });

  it('logs a failed write by kind and item id only, and exits 1', async () => {
    const { code, lines } = await backfill(['--apply'], [volunteer('1'), volunteer('2')], { failFor: new Set(['1']) });
    expect(code).toBe(1);
    expect(lines).toContain('item 1: write failed, MondayApiError HTTP 500');
    expect(lines.join('\n')).not.toMatch(/Secret Name/);
  });

  it('refuses to run with the Hours placeholder', async () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.hoursColumn = 'REPLACE_WITH_COLUMN_ID';
    const { code, writes } = await backfill(['--apply'], [volunteer('1')], { config: cfg });
    expect(code).toBe(1);
    expect(writes).toEqual([]);
  });

  it('reads Hours from the configured column in both environments', () => {
    for (const c of [production, sandbox]) {
      expect(c.attendeeSync.volunteers.hoursColumn).toMatch(/^numeric_/);
      expect(c.attendeeSync.volunteerHoursCapPerDay).toBe(8);
    }
  });
});
