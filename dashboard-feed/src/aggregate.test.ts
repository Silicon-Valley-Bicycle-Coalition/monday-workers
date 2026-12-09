import { describe, expect, it } from 'vitest';
import sandbox from '../config/sandbox.json';
import { ALL, blankedDollars, CSV_HEADER, emailRows, eventRows, givingRows, monthWindow, parseNumber, toCsv, type Row } from './aggregate';
import { validateConfig } from './config';
import type { Cell, Item } from './monday/client';

const config = validateConfig(sandbox);
const D = config.donations.columns;
const E = config.events.columns;
const R = config.registrations.columns;
const M = config.emailResults.columns;

const cell = (over: Partial<Cell>): Cell => ({ text: null, date: null, linkedIds: [], ...over });
const item = (id: string, cells: Record<string, Partial<Cell>>): Item => ({ id, cells: new Map(Object.entries(cells).map(([k, v]) => [k, cell(v)])) });

const gift = (id: string, date: string, amount: string, donor: string | null, stream = 'Individual Giving', status = 'Received') =>
  item(id, {
    [D.status]: { text: status },
    [D.date]: { date },
    [D.amount]: { text: amount },
    [D.donor]: { linkedIds: donor === null ? [] : [donor] },
    [D.fundingStream]: { text: stream },
  });

const value = (rows: Row[], month: string, metric: string, breakdown = ALL) =>
  rows.find((r) => r.month === month && r.metric === metric && r.breakdown === breakdown)?.value;

describe('monthWindow', () => {
  it('ends at the current SVBC month, oldest first', () => {
    // 2027-01-01 03:00 UTC is still Dec 31 in California.
    expect(monthWindow(new Date('2027-01-01T03:00:00Z'), 3)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(monthWindow(new Date('2027-01-15T12:00:00Z'), 2)).toEqual(['2026-12', '2027-01']);
  });
});

describe('parseNumber', () => {
  it('reads Monday numeric text and tolerates separators', () => {
    expect(parseNumber('1,250.5')).toBe(1250.5);
    expect(parseNumber('')).toBeNull();
    expect(parseNumber(null)).toBeNull();
    expect(parseNumber('n/a')).toBeNull();
  });
});

describe('givingRows', () => {
  const months = ['2026-10', '2026-11'];
  const items = [
    gift('1', '2025-03-02', '50', 'd1'), // before the window: makes d1 a returning donor
    gift('2', '2026-11-02', '50', 'd1'),
    gift('3', '2026-11-05', '100', 'd2'),
    gift('4', '2026-11-09', '25.25', 'd2'),
    gift('5', '2026-11-20', '5000', 'org1', 'Grants & Contracts'),
    gift('6', '2026-11-21', '75', 'd3', 'Individual Giving', 'Pledged'), // not received: left out
    gift('7', '2026-11-22', '30', null, 'Individual Giving', 'Refunded'),
  ];
  const rows = givingRows(items, config, months);

  it('counts received gifts, dollars, distinct donors and donors new to SVBC', () => {
    expect(value(rows, '2026-11', 'gifts')).toBe(4);
    // 97% of November is one $5,000 grant, so All's dollars would show it: blank.
    expect(value(rows, '2026-11', 'dollars')).toBeNull();
    expect(value(rows, '2026-11', 'donors')).toBe(3);
    expect(value(rows, '2026-11', 'new_donors')).toBe(2); // d2 and org1; d1 gave in 2025
  });

  it('breaks down by funding stream and blanks dollars built from too few gifts', () => {
    expect(value(rows, '2026-11', 'gifts', 'Individual Giving')).toBe(3);
    expect(value(rows, '2026-11', 'gifts', 'Grants & Contracts')).toBe(1);
    expect(value(rows, '2026-11', 'dollars', 'Grants & Contracts')).toBeNull();
    // All is blank, so Individual Giving can show: nothing is left to subtract it from.
    expect(value(rows, '2026-11', 'dollars', 'Individual Giving')).toBe(175.25);
    expect(rows.some((r) => r.metric === 'new_donors' && r.breakdown !== ALL)).toBe(false);
  });

  it('writes zero rows for an empty month, with dollars blank', () => {
    expect(value(rows, '2026-10', 'gifts')).toBe(0);
    expect(value(rows, '2026-10', 'dollars')).toBeNull();
    expect(value(rows, '2026-10', 'donors')).toBe(0);
  });
});

describe('blankedDollars', () => {
  type Gifts = { month: string; amount: number; donor: null; stream: string }[];
  const g = (n: number, amount: number): Gifts => Array.from({ length: n }, () => ({ month: '2026-11', amount, donor: null, stream: '' }));
  const groups = (streams: Record<string, Gifts>) => new Map<string, Gifts>([[ALL, Object.values(streams).flat()], ...Object.entries(streams)]);
  const blanked = (streams: Record<string, Gifts>) => [...blankedDollars(groups(streams), 3, 0.8)].sort();

  it('covers a hidden stream with a shown one at least as large, not merely the smallest', () => {
    // Small ($200) would leave Grant + Small = $700, which gives the $500 grant away.
    expect(blanked({ Big: g(10, 100), Small: g(4, 50), Grant: g(1, 500) })).toEqual(['Big', 'Grant']);
  });

  it('blanks every dollar cell, All included, when no shown stream is large enough to cover', () => {
    expect(blanked({ Big: g(10, 10), Grant: g(2, 300) })).toEqual([ALL, 'Big', 'Grant'].sort());
  });

  it('blanks a cell one gift dominates, even with enough gifts', () => {
    const lumpy = [...g(1, 1000), ...g(4, 10)];
    // Lumpy is $1,040, so A ($1,000) is too small to cover it and B ($1,200) is used.
    expect(blanked({ Lumpy: lumpy, A: g(10, 100), B: g(10, 120) })).toEqual(['B', 'Lumpy']);
  });

  it('adds nothing when no cell is under a rule', () => {
    expect(blanked({ Big: g(10, 100), Mid: g(5, 20) })).toEqual([]);
  });

  it('keeps covering while the hidden streams hold fewer than min gifts between them', () => {
    // A and B pass the share rule ($500 + $400) but are two gifts: one donor could subtract theirs.
    expect(blanked({ Big: g(10, 100), A: g(1, 500), B: g(1, 400) })).toEqual(['A', 'B', 'Big']);
  });

  it('blanks everything when All itself is under the threshold', () => {
    expect(blanked({ A: g(1, 5), B: g(1, 9) })).toEqual(['A', ALL, 'B'].sort());
  });

  it('never leaves a hidden total that one stream dominates or few gifts make, beside a shown All', () => {
    for (let seed = 1; seed <= 2000; seed++) {
      let x = seed;
      const rand = (n: number) => ((x = (x * 1103515245 + 12345) % 2147483648), x % n);
      const streams: Record<string, Gifts> = {};
      const count = 1 + rand(6);
      for (let i = 0; i < count; i++) {
        const gifts: Gifts = [];
        for (let j = 0, n = 1 + rand(8); j < n; j++) gifts.push(...g(1, 5 + rand(i === 0 ? 20_000 : 500)));
        streams[`S${i}`] = gifts;
      }
      const map = groups(streams);
      const blank = blankedDollars(map, 3, 0.8);
      if (blank.has(ALL)) continue;
      const hidden = [...blank].map((k) => map.get(k)!.reduce((sum, gift) => sum + gift.amount, 0));
      if (hidden.length === 0) continue;
      expect(hidden.length, `seed ${seed}`).toBeGreaterThanOrEqual(2);
      expect(Math.max(...hidden), `seed ${seed}`).toBeLessThanOrEqual(0.8 * hidden.reduce((a, b) => a + b, 0));
      expect([...blank].reduce((n, k) => n + map.get(k)!.length, 0), `seed ${seed}`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe('eventRows', () => {
  const months = ['2026-11', '2026-12'];
  const events = [
    item('e1', { [E.date]: { date: '2026-11-08' }, [E.program]: { text: 'Group Rides' } }),
    item('e2', { [E.date]: { date: '2026-11-15' }, [E.program]: { text: 'Education' } }),
    item('e3', { [E.date]: { date: '2025-01-01' }, [E.program]: { text: 'Education' } }), // outside window
    item('e4', { [E.program]: { text: 'Education' } }), // no date
  ];
  const reg = (id: string, event: string | null, attendance: string) =>
    item(id, { [R.event]: { linkedIds: event === null ? [] : [event] }, [R.attendance]: { text: attendance } });
  const registrations = [
    reg('r1', 'e1', 'Attended'),
    reg('r2', 'e1', 'Registered'),
    reg('r3', 'e1', 'Canceled'),
    reg('r4', 'e2', 'Attended'),
    reg('r5', 'e3', 'Attended'),
    reg('r6', 'e4', 'Attended'),
    reg('r7', null, 'Attended'),
  ];
  const rows = eventRows(events, registrations, config, months);

  it('counts registrations in their event month, by program, canceled apart', () => {
    expect(value(rows, '2026-11', 'registrations')).toBe(3);
    expect(value(rows, '2026-11', 'attended')).toBe(2);
    expect(value(rows, '2026-11', 'canceled')).toBe(1);
    expect(value(rows, '2026-11', 'events')).toBe(2);
    expect(value(rows, '2026-11', 'registrations', 'Group Rides')).toBe(2);
    expect(value(rows, '2026-11', 'attended', 'Education')).toBe(1);
  });

  it('gives an empty month its All rows', () => {
    expect(value(rows, '2026-12', 'registrations')).toBe(0);
    expect(value(rows, '2026-12', 'events')).toBe(0);
  });
});

describe('emailRows', () => {
  const months = ['2026-11'];
  const result = (id: string, month: string, stage: string, gave: string, giftTotal: string) =>
    item(id, {
      [M.month]: { date: month },
      [M.stage]: { text: stage },
      [M.sent]: { text: '120' },
      [M.gave]: { text: gave },
      [M.giftTotal]: { text: giftTotal },
    });
  const rows = emailRows([result('1', '2026-11-01', 'Welcome', '4', '310.5'), result('2', '2026-11-01', 'Renewal', '1', '500'), result('3', '2026-09-01', 'Welcome', '9', '900')], config, months);

  it('copies each stage, renames giftTotal and blanks it under the gift threshold', () => {
    expect(value(rows, '2026-11', 'sent', 'Welcome')).toBe(120);
    expect(value(rows, '2026-11', 'gift_dollars', 'Welcome')).toBe(310.5);
    expect(value(rows, '2026-11', 'gift_dollars', 'Renewal')).toBeNull();
    expect(value(rows, '2026-11', 'bounced', 'Welcome')).toBeNull(); // blank on the board
  });

  it('makes no All row, and skips months outside the window', () => {
    expect(rows.some((r) => r.breakdown === ALL)).toBe(false);
    expect(rows.some((r) => r.month === '2026-09')).toBe(false);
  });
});

describe('toCsv', () => {
  it('writes long rows sorted by month, with the first day of the month as the date', () => {
    const csv = toCsv([
      { month: '2026-11', section: 'giving', metric: 'gifts', breakdown: 'Membership', value: 2 },
      { month: '2026-10', section: 'giving', metric: 'dollars', breakdown: ALL, value: null },
      { month: '2026-11', section: 'giving', metric: 'gifts', breakdown: ALL, value: 5 },
    ]);
    expect(csv).toBe(`${CSV_HEADER}\n2026-10-01,giving,dollars,All,\n2026-11-01,giving,gifts,All,5\n2026-11-01,giving,gifts,Membership,2\n`);
  });

  it('quotes commas and defuses labels a Sheet would run as a formula', () => {
    const csv = toCsv([
      { month: '2026-11', section: 'events', metric: 'events', breakdown: 'Rides, Group', value: 1 },
      { month: '2026-11', section: 'events', metric: 'events', breakdown: '=HYPERLINK("x")', value: 1 },
    ]);
    expect(csv).toContain(',"Rides, Group",1');
    expect(csv).toContain(`,"'=HYPERLINK(""x"")",1`);
  });
});
