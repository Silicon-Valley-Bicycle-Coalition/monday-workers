import { describe, it, expect } from 'vitest';
import { run, planLinks, pacificToday } from './backfill-volunteer-links.mjs';
import { matchPerson, peopleNameColumns } from '../src/matching/people';
import { nameParts } from '../src/matching/names';
import { testConfig } from '../src/test/testConfig';
import production from '../config/svbc.json';
import sandbox from '../config/sandbox.json';

const config = testConfig();
const vc = config.attendeeSync.volunteers;
const VOL_BOARD = config.monday.boards.volunteers;
const PEOPLE_BOARD = config.monday.boards['people-live'];
const match = { matchPerson, peopleNameColumns, nameParts };
const NOW = new Date('2026-12-20T18:00:00Z');

const text = (id, t) => ({ id, text: t, value: t === '' ? null : JSON.stringify(t) });
const rel = (id, ids) => ({ id, text: '', value: null, linked_item_ids: ids });
const email = (id, address) => ({ id, text: address, value: address === '' ? null : JSON.stringify({ email: address, text: address }) });

function volunteer(id, { st = 'RSVP', date = '2027-01-17', historical = false, attendeeId = `a${id}`, linked = [], mail = `v${id}@example.org`, name = 'Pat Rider' } = {}) {
  return {
    id,
    column_values: [
      text(vc.attendeeIdColumn, attendeeId), text(vc.attendeeNameColumn, name), email(vc.attendeeEmailColumn, mail),
      text(vc.statusColumn, st), text(vc.dateColumn, date), { id: vc.historicalColumn, text: historical ? 'v' : '', value: null },
      rel(vc.volunteerLinkColumn, linked),
    ],
  };
}

// A fake Monday for the board reads and link writes; `linkedNow` is each item's link as read just before writing.
function fakeMonday(volunteers, { linkedNow = {}, failFor = new Set() } = {}) {
  const state = { writes: [] };
  state.client = {
    async request(query, vars) {
      if (query.includes('change_multiple_column_values')) {
        if (failFor.has(vars.item)) throw Object.assign(new Error('Pat Rider echoed'), { name: 'MondayApiError', httpStatus: 500 });
        state.writes.push({ board: vars.board, item: vars.item, values: JSON.parse(vars.values) });
        return { change_multiple_column_values: { id: vars.item } };
      }
      if (query.includes('items(ids:')) {
        return {
          items: vars.ids.map((id) => ({
            id, state: linkedNow[id] === 'gone' ? 'archived' : 'active',
            column_values: [rel(vc.volunteerLinkColumn, linkedNow[id] === 'linked' ? ['77'] : [])],
          })),
        };
      }
      if (vars.board === VOL_BOARD) return { boards: [{ items_page: { cursor: null, items: volunteers } }] };
      throw new Error(`unexpected request: ${query}`);
    },
  };
  return state;
}

// A fake People board: known emails match; anything else is created.
function fakePeople(known = {}) {
  const state = { created: [], names: [], finds: 0 };
  let next = 500;
  state.client = {
    async findItemByColumnValue(board, column, value) {
      expect(board).toBe(PEOPLE_BOARD);
      expect(column).toBe(config.attendeeSync.peopleEmailColumn);
      state.finds += 1;
      return known[value] ? { id: known[value] } : null;
    },
    async createItem(board, name, values) {
      const id = String(next++);
      state.created.push({ board, name, values });
      return { id };
    },
    async changeColumnValues(board, item, values) { state.names.push({ item, values }); },
  };
  return state;
}

async function backfill(argv, volunteers, { known = {}, ...opts } = {}) {
  const monday = fakeMonday(volunteers, opts);
  const people = fakePeople(known);
  const lines = [];
  const io = { log: (l) => lines.push(l), sleep: async () => {}, now: () => NOW };
  const code = await run({ argv, config, monday: monday.client, people: people.client, match, io });
  return { code, lines, out: lines.join('\n'), writes: monday.writes, people };
}

describe('pacificToday', () => {
  it('is the Pacific date, not UTC', () => {
    expect(pacificToday(new Date('2026-12-21T05:00:00Z'))).toBe('2026-12-20');
    expect(pacificToday(new Date('2026-12-21T09:00:00Z'))).toBe('2026-12-21');
  });
});

describe('planLinks', () => {
  const row = (o) => ({ itemId: '1', attendeeId: 'a1', status: 'RSVP', dateISO: '2027-01-17', historical: false, linked: false, email: 'v@example.org', name: 'Pat', ...o });
  it('takes open, unlinked Eventbrite sign-ups dated today or later, or undated', () => {
    const { toLink } = planLinks([row({}), row({ itemId: '2', status: 'Confirmed', dateISO: '2026-12-20' }), row({ itemId: '3', dateISO: null })], '2026-12-20');
    expect(toLink.map((r) => r.itemId)).toEqual(['1', '2', '3']);
  });
  it('leaves a sign-up for staff when its email is on another name\'s sign-up, on any row', () => {
    const { toLink, shared, counts } = planLinks([
      row({ itemId: '1', name: 'Ben Rider', email: 'Pat@example.org' }),
      row({ itemId: '2', name: 'Pat  Rider', email: 'pat@example.org', status: 'Completed', dateISO: '2026-01-01' }),
      row({ itemId: '3', name: 'Sam Spoke', email: 'sam@example.org' }),
      row({ itemId: '4', name: 'sam spoke', email: 'SAM@example.org' }),
    ], '2026-12-20');
    expect(shared.map((r) => r.itemId)).toEqual(['1']);
    expect(toLink.map((r) => r.itemId)).toEqual(['3', '4']);
    expect(counts.sharedEmail).toBe(1);
  });
  it('leaves Completed, Canceled, past, Historical, linked, non-Eventbrite and email-less rows alone', () => {
    const { toLink, counts } = planLinks([
      row({ status: 'Completed' }), row({ status: 'Canceled' }), row({ status: '' }), row({ dateISO: '2026-12-19' }),
      row({ historical: true }), row({ linked: true }), row({ attendeeId: '' }), row({ email: '' }),
    ], '2026-12-20');
    expect(toLink).toEqual([]);
    expect(counts).toEqual({ linked: 1, notEventbrite: 1, historical: 1, notOpen: 3, past: 1, noEmail: 1, sharedEmail: 0 });
  });
});

describe('backfill-volunteer-links run', () => {
  const board = [
    volunteer('1', { mail: 'known@example.org' }),
    volunteer('2', { st: 'Confirmed', mail: 'new@example.org', name: 'Sam Spoke' }),
    volunteer('3', { st: 'Completed' }),
    volunteer('4', { date: '2026-11-01' }),
    volunteer('5', { linked: ['88'] }),
  ];

  it('dry run by default: writes nothing, says who would match and who would be created', async () => {
    const r = await backfill([], board, { known: { 'known@example.org': '42' } });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([]);
    expect(r.people.created).toEqual([]);
    expect(r.out).toContain('open sign-ups from 2026-12-20 to link: 2: 1, 2');
    expect(r.out).toContain('1 sign-up(s) would link to an existing person; 1 would link to 1 new People item(s): 2');
    expect(r.out).toContain('nothing written');
  });

  it('counts one new person per address in a dry run, however many sign-ups share it', async () => {
    const r = await backfill([], [volunteer('6', { mail: 'w@example.org' }), volunteer('7', { mail: 'W@example.org' })]);
    expect(r.out).toContain('2 would link to 1 new People item(s): 6, 7');
    expect(r.people.finds).toBe(1);
  });

  it('logs shared-email sign-ups for staff and writes nothing to them', async () => {
    const r = await backfill(['--apply'], [volunteer('8', { mail: 'c@example.org', name: 'Ben Rider' }), volunteer('9', { mail: 'C@example.org', name: 'Cat Rider' })]);
    expect(r.writes).toEqual([]);
    expect(r.people.created).toEqual([]);
    expect(r.out).toContain('for staff to link by hand, email on another name\'s sign-up too: 8, 9');
  });

  it('with --apply links matches and creates the rest, as the Worker does', async () => {
    const r = await backfill(['--apply'], board, { known: { 'known@example.org': '42' } });
    expect(r.code).toBe(0);
    expect(r.writes).toEqual([
      { board: VOL_BOARD, item: '1', values: { [vc.volunteerLinkColumn]: { item_ids: [42] } } },
      { board: VOL_BOARD, item: '2', values: { [vc.volunteerLinkColumn]: { item_ids: [500] } } },
    ]);
    expect(r.people.created).toEqual([{ board: PEOPLE_BOARD, name: 'Sam Spoke', values: { [config.attendeeSync.peopleEmailColumn]: { email: 'new@example.org', text: 'new@example.org' } } }]);
    expect(r.people.names).toEqual([{ item: '500', values: { first_col: 'Sam', last_col: 'Spoke' } }]);
    expect(r.out).toContain('linked 2 items');
  });

  it('never replaces a link set since the read, and skips items gone since', async () => {
    const r = await backfill(['--apply'], board.slice(0, 2), { linkedNow: { 1: 'linked', 2: 'gone' } });
    expect(r.writes).toEqual([]);
    expect(r.out).toContain('linked or gone since the read: 2: 1, 2');
  });

  it('--from moves the cut-off, and --limit caps the writes', async () => {
    const r = await backfill(['--apply', '--from', '2026-10-01', '--limit', '1'], board, { known: { 'known@example.org': '42' } });
    expect(r.out).toContain('open sign-ups from 2026-10-01 to link: 3');
    expect(r.writes).toHaveLength(1);
    expect(r.out).toContain('2 left (--limit)');
  });

  it('rejects a --from that is not a date', async () => {
    const r = await backfill(['--from', 'soon'], board);
    expect(r.code).toBe(1);
  });

  it('logs a failure by kind, never the message, and exits 1', async () => {
    const r = await backfill(['--apply'], board.slice(0, 1), { known: { 'known@example.org': '42' }, failFor: new Set(['1']) });
    expect(r.code).toBe(1);
    expect(r.out).toContain('item 1: write failed, MondayApiError HTTP 500');
    expect(r.out).not.toContain('Pat Rider');
  });

  it('prints no names or email addresses', async () => {
    const r = await backfill(['--apply'], board, { known: { 'known@example.org': '42' } });
    expect(r.out).not.toMatch(/@example\.org|Pat Rider|Sam Spoke/);
  });

  it('the real configs name every column it reads', () => {
    for (const c of [production, sandbox]) {
      const v = c.attendeeSync.volunteers;
      for (const k of ['attendeeIdColumn', 'attendeeNameColumn', 'attendeeEmailColumn', 'statusColumn', 'dateColumn', 'historicalColumn', 'volunteerLinkColumn']) {
        expect(v[k], k).toMatch(/^[a-z_]+_[a-z0-9]+$/);
      }
      expect(c.monday.boards['people-live']).toBeTruthy();
    }
  });
});
