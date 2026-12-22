import { describe, it, expect } from 'vitest';
import { classTimes, columnValues, eventTypeFromName, EXTRA_COLUMNS, ON_BIKE, parseOptions, planRow, PRESENTATION, run } from './backfill-tracker-numbers.mjs';
import production from '../config/svbc.json';

const { tracker: t, events: ec, registrations: rc } = production.attendeeSync;
const REGISTRATIONS = production.monday.boards['event-registrations'];

const text = (id, value) => ({ id, text: value, value: value === '' ? null : JSON.stringify(value) });
// Monday can send a label's text with a null value for a blank status cell.
const status = (id, label) => ({ id, text: label || 'Other', value: label === '' ? null : '{"index":1}' });
const hour = (id, value) => ({ id, text: value === null ? '' : 'x', value: value === null ? null : JSON.stringify(value) });
const link = (id, ids) => ({ id, text: null, value: null, linked_item_ids: ids });

const trackerItem = (id, { name = '2026-01-17 Learn to Ride Class (VTA)', date = '2026-01-17', st = 'Archived', event = ['900'], numbers = ['', '', ''], type = '', start = null, end = null } = {}) => ({
  id, name, state: 'active',
  column_values: [
    text(t.dateColumn, date), status(t.statusColumn, st), status(t.funderColumn, 'VTA'), link(t.crmEventColumn, event),
    text(t.registeredColumn, numbers[0]), text(t.checkedInColumn, numbers[1]), text(t.noShowColumn, numbers[2]),
    status(EXTRA_COLUMNS.eventType, type), hour(EXTRA_COLUMNS.start, start), hour(EXTRA_COLUMNS.end, end),
  ],
});
const eventItem = (id, { date = '2026-01-17', program = 'Public', st = 'Completed', eventbriteId = `1${id}`, state = 'active' } = {}) => ({
  id, name: 'x', state, column_values: [text(ec.dateColumn, date), status(ec.programColumn, program), status(ec.eventStatusColumn, st), text(ec.eventbriteIdColumn, eventbriteId)],
});
const registration = (event, attendance) => ({ id: 'r', name: 'Secret Person', column_values: [link(rc.eventLinkColumn, [event]), status(rc.attendanceColumn, attendance)] });

const TIMES = { startsAt: '2026-01-17T18:00:00Z', endsAt: '2026-01-17T21:00:00Z' };
const PEOPLE = [...Array(8).fill('Attended'), ...Array(4).fill('Registered'), ...Array(4).fill('Canceled')].map((a) => registration('900', a));

async function backfill(argv, { rows = [trackerItem('1')], events = [eventItem('900')], people = PEOPLE, now = {}, fail = false, times = TIMES } = {}) {
  const lines = [];
  const writes = [];
  const reads = [];
  const monday = {
    async request(query, vars) {
      if (query.includes('change_multiple_column_values')) {
        if (fail) throw Object.assign(new Error('Secret Person echoed'), { name: 'MondayApiError', httpStatus: 500 });
        writes.push({ board: vars.board, item: vars.item, values: JSON.parse(vars.values) });
        return {};
      }
      if (query.includes('items(ids:')) return { items: vars.ids.flatMap((id) => now[id] ?? [...rows, ...events].filter((i) => i.id === id)) };
      if (vars.board === t.boardId) return { boards: [{ items_page: { cursor: null, items: rows } }] };
      if (vars.board === REGISTRATIONS) {
        const ids = vars.params.rules[0].compare_value.map(String);
        return { boards: [{ items_page: { cursor: null, items: people.filter((p) => ids.includes(p.column_values[0].linked_item_ids[0])) } }] };
      }
      throw new Error(`unexpected request: ${query}`);
    },
  };
  const eventbrite = { async getTimes(id) { reads.push(id); return times; } };
  const code = await run({ argv, config: production, monday, eventbrite, io: { log: (l) => lines.push(l), sleep: async () => {} } });
  return { code, writes, reads, out: lines.join('\n') };
}

describe('eventTypeFromName', () => {
  it('gives each class the type staff give it', () => {
    for (const name of ['Adults and Teens (14+) Learn to Ride Class (VTA)', 'Basic Bike Maintenance Class (VTA)', 'Curso Básico de Reparació / Basic Bike Repair Class (Commute.org)', 'Smart Cycling Part 2 - South San Francisco', 'Smart Cycling 2 (VTA)']) {
      expect(eventTypeFromName(name), name).toBe(ON_BIKE);
    }
    for (const name of [
      'Smart Cycling Part 1 - Everyday Riding Skills (VTA)', 'Winter Biking Class (VTA)', 'Intro to E-Bikes Class (Commute.org TA C/CAG)', 'E-Bike Basics (VTA)', 'Bike Commuting Class (VTA)', 'Biking Basics Class (VTA)',
      'Women and Biking (Online) (VTA)', 'Bicycle Security and Theft Prevention Class (VTA)', 'Clase de seguridad de bicicletas y prevención de robos (VTA)', 'Clase de Bicicleta Como Modo de Transporte (Commute.org)',
      'How to Haul Anything By Bike (VTA and SVBC)', 'Bike Maintenance - Online Class (VTA)',
    ]) expect(eventTypeFromName(name), name).toBe(PRESENTATION);
  });
  it('leaves a name it does not know to a person', () => {
    expect(eventTypeFromName('Community Bike Party (VTA)')).toBeNull();
  });
});

describe('classTimes', () => {
  it('gives Pacific hours, in winter and in summer', () => {
    expect(classTimes(TIMES, '2026-01-17')).toEqual({ start: { hour: 10, minute: 0 }, end: { hour: 13, minute: 0 } });
    expect(classTimes({ startsAt: '2026-07-16T01:00:00Z', endsAt: '2026-07-16T03:30:00Z' }, '2026-07-15')).toEqual({ start: { hour: 18, minute: 0 }, end: { hour: 20, minute: 30 } });
  });
  it('refuses times that are missing, on another day or out of order', () => {
    expect(classTimes(null, '2026-01-17')).toBeNull();
    expect(classTimes({ ...TIMES, endsAt: null }, '2026-01-17')).toBeNull();
    expect(classTimes(TIMES, '2026-01-18')).toBeNull();
    expect(classTimes({ ...TIMES, endsAt: '2026-01-18T21:00:00Z' }, '2026-01-17')).toBeNull();
    expect(classTimes({ startsAt: TIMES.endsAt, endsAt: TIMES.startsAt }, '2026-01-17')).toBeNull();
  });
});

describe('parseOptions', () => {
  it('keeps to past rows the Worker leaves alone', () => {
    expect(parseOptions([], '2026-11-24')).toEqual({ apply: false, from: '2023-01-01', to: '2026-09-27', pauseMs: 250 });
    expect(() => parseOptions(['--to', '2026-11-24'], '2026-11-24')).toThrow('--to must be before 2026-11-24');
    expect(() => parseOptions(['--from', '2026-10-01'], '2026-11-24')).toThrow('is after --to');
    expect(() => parseOptions(['--aply'], '2026-11-24')).toThrow('unknown argument');
  });
});

describe('planRow', () => {
  const row = { name: 'Learn to Ride', date: '2026-01-17', numbers: ['', '', ''], eventType: '', start: null, end: null };
  it('leaves the numbers blank when nobody was checked in, and says so', () => {
    const { fill, notes } = planRow(row, { attendance: ['Registered', 'Canceled'], times: TIMES });
    expect(fill.totals).toBeUndefined();
    expect(fill.eventType).toBe(ON_BIKE);
    expect(notes).toEqual(['nobody checked in of 2 registered, so no numbers']);
  });
  it('never adds to numbers or times a person began', () => {
    const { fill, notes } = planRow({ ...row, numbers: ['', '12', ''], eventType: PRESENTATION, start: '{"hour":9}' }, { attendance: ['Attended'], times: TIMES });
    expect(fill).toEqual({});
    expect(notes).toHaveLength(2);
  });
});

describe('run', () => {
  it('writes nothing without --apply', async () => {
    const { code, writes, out } = await backfill([]);
    expect(code).toBe(0);
    expect(writes).toEqual([]);
    expect(out).toContain('16 registered, 8 checked in, 4 no-shows; Class (on-bike); 10:00 to 13:00');
    expect(out).toContain('To fill: 1 rows');
  });
  it('fills the numbers, the Event Type and the times', async () => {
    const { code, writes, reads } = await backfill(['--apply']);
    expect(code).toBe(0);
    expect(reads).toEqual(['1900']);
    expect(writes).toEqual([{
      board: t.boardId, item: '1',
      values: {
        [t.registeredColumn]: '16', [t.checkedInColumn]: '8', [t.noShowColumn]: '4',
        [EXTRA_COLUMNS.eventType]: { label: ON_BIKE }, [EXTRA_COLUMNS.start]: { hour: 10, minute: 0 }, [EXTRA_COLUMNS.end]: { hour: 13, minute: 0 },
      },
    }]);
  });
  it('fills only what is blank', async () => {
    const { writes, reads } = await backfill(['--apply'], { rows: [trackerItem('1', { numbers: ['20', '9', '7'], start: { hour: 9 }, end: { hour: 10 } })] });
    expect(reads).toEqual([]);
    expect(writes[0].values).toEqual({ [EXTRA_COLUMNS.eventType]: { label: ON_BIKE } });
  });
  it('skips full rows, canceled rows and rows outside the dates', async () => {
    const full = { numbers: ['20', '9', '7'], type: ON_BIKE, start: { hour: 9 }, end: { hour: 10 } };
    const { writes, out } = await backfill(['--apply'], { rows: [trackerItem('1', full), trackerItem('2', { st: 'Canceled' }), trackerItem('3', { date: '2026-10-08' })] });
    expect(writes).toEqual([]);
    expect(out).toContain('1, of which 0 have something blank');
  });
  it('leaves a row alone when its event does not fit it', async () => {
    const cases = [
      [{ event: [] }, {}, 'no event linked'], [{ event: ['900', '901'] }, {}, 'more than one event'], [{ date: '2026-01-18' }, {}, 'not the event\'s date'],
      [{}, { st: 'Live' }, 'not Completed'], [{}, { program: 'Volunteering' }, 'volunteer'], [{}, { eventbriteId: '' }, 'not an Eventbrite event'], [{}, { state: 'archived' }, 'gone'],
    ];
    for (const [row, event, why] of cases) {
      const { writes, out } = await backfill(['--apply'], { rows: [trackerItem('1', row)], events: [eventItem('900', event)] });
      expect(writes, why).toEqual([]);
      expect(out).toContain(why);
    }
  });
  it('leaves a row that changed since the read', async () => {
    const { writes, out } = await backfill(['--apply'], { now: { 1: [trackerItem('1', { numbers: ['', '5', ''] })] } });
    expect(writes).toEqual([]);
    expect(out).toContain('Left alone, changed since the read: 1');
  });
  it('reports a failed write by kind only, and prints no person', async () => {
    const { code, out } = await backfill(['--apply'], { fail: true });
    expect(code).toBe(1);
    expect(out).toContain('write failed, MondayApiError HTTP 500');
    expect(out).not.toContain('Secret');
  });
  it('stops when a column is missing from the answer', async () => {
    const broken = trackerItem('1');
    broken.column_values.pop();
    await expect(backfill([], { rows: [broken] })).rejects.toThrow(`came back without column ${EXTRA_COLUMNS.end}`);
  });
});

it('columnValues sends nothing for what is not filled', () => {
  expect(columnValues({}, t)).toEqual({});
});
