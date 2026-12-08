import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { runEmailResults } from './run';
import type { EmailResultsMonday } from './monday';
import { readResultItems, saveResultItem } from '../../db/emailResults';
import type { EmailResultsConfig, StewardshipConfig } from '../../types';
import type { BatchSkipContext } from '../../writeSwitch';
import type { WriteMode } from '../../flags';

const results: EmailResultsConfig = {
  boardId: 100,
  columns: {
    stage: 'stage', month: 'month', sent: 'sent', bounced: 'bounced', spam: 'spam', unsubscribed: 'unsub',
    renewed: 'renewed', gave: 'gave', giftTotal: 'total', registered: 'reg', analytics: 'ga', updated: 'upd',
  },
  windowDays: 30, recomputeMonths: 2, gaUrlTemplate: null,
  donations: {
    boardId: 200,
    columns: { donor: 'donor', date: 'date', amount: 'amount', status: 'status', giftType: 'type', recurringGift: 'recurring' },
    receivedValue: 'Received', excludedGiftTypes: [],
  },
  registrations: { boardId: 300, columns: { person: 'person', attendance: 'att', role: 'role' }, excludedAttendance: [], excludedRoles: [] },
};
const settings = {
  plan: { labels: { welcomeDayAfter: 'Welcome: day after', renewal1Week: 'Renewal: 1 week before' } },
  results,
} as unknown as StewardshipConfig;

const gate = (mode: WriteMode): BatchSkipContext =>
  ({ worker: 'mailchimp-sync', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });
// 2026-12-08 12:00 Pacific; the two recomputed months are December and November 2026.
const now = new Date('2026-12-08T20:00:00Z');

const send = (itemId: string, stage: string, sentAt: string) =>
  env.DB.prepare(`INSERT INTO stewardship_sends (item_id, stage, cycle_key, state, created_at, sent_at)
                  VALUES (?1, ?2, '2026-10-30', 'sent', ?3, ?3)`).bind(itemId, stage, sentAt).run();

interface Fake extends EmailResultsMonday {
  calls: string[];
  groupsCreated: { title: string; before: string | null }[];
  created: { groupId: string; name: string }[];
  updated: { id: string; values: Record<string, unknown> }[];
}
function fakeMonday(board: { itemIds?: string[]; groups?: [string, string][] } = {}): Fake {
  const groups = new Map<string, string>(board.groups ?? []);
  let seq = 0;
  const f: Fake = {
    calls: [], groupsCreated: [], created: [], updated: [],
    async readGifts() { f.calls.push('readGifts'); return []; },
    async readRegistrations() { f.calls.push('readRegistrations'); return []; },
    async readBoard() { f.calls.push('readBoard'); return { itemIds: new Set(board.itemIds ?? []), groups: new Map(groups) }; },
    async createGroup(_c, title, before) {
      f.calls.push('createGroup'); f.groupsCreated.push({ title, before });
      const id = `g-new-${++seq}`; groups.set(title, id); return id;
    },
    async createItem(_c, groupId, name) { f.calls.push('createItem'); f.created.push({ groupId, name }); return `item-${++seq}`; },
    async updateItem(_c, id, values) { f.calls.push('updateItem'); f.updated.push({ id, values }); },
  };
  return f;
}

let logs: string[];
beforeEach(async () => {
  await env.DB.prepare('DELETE FROM stewardship_sends').run();
  await env.DB.prepare('DELETE FROM email_results_items').run();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((m: string) => { logs.push(String(m)); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((m: string) => { logs.push(String(m)); });
});
afterEach(() => vi.restoreAllMocks());

const run = (mode: WriteMode, monday: EmailResultsMonday, s: StewardshipConfig | null = settings) =>
  runEmailResults(gate(mode), { settings: s, monday, db: env.DB, now });

describe('runEmailResults', () => {
  it('is disabled without a results block', async () => {
    const m = fakeMonday();
    expect(await run('on', m, { ...settings, results: null })).toMatchObject({ outcome: 'disabled' });
    expect(await run('on', m, null)).toMatchObject({ outcome: 'disabled' });
    expect(m.calls).toEqual([]);
  });

  it('hold and unknown read and write nothing, and log a skip', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    for (const mode of ['hold', 'unknown'] as const) {
      const m = fakeMonday();
      expect(await run(mode, m)).toMatchObject({ outcome: 'skipped' });
      expect(m.calls).toEqual([]);
    }
    expect(logs.some((l) => l.includes('email-results-skipped'))).toBe(true);
  });

  it('off writes nothing and logs the numbers it would write', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    const m = fakeMonday();
    const out = await run('off', m);
    expect(out).toMatchObject({ outcome: 'dry-run', rows: 1, created: 0, updated: 0 });
    expect(m.calls.filter((c) => c.startsWith('create') || c === 'updateItem')).toEqual([]);
    const line = logs.find((l) => l.includes('email-results-would-write'))!;
    expect(JSON.parse(line).rows[0]).toMatchObject({ stage: 'welcomeDayAfter', month: '2026-12', sent: 1 });
    expect(await readResultItems(env.DB)).toEqual(new Map());
  });

  it('on creates one item per stage and month with sends, and saves the mapping', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    await send('b', 'welcomeDayAfter', '2026-12-03T18:00:00.000Z');
    await send('c', 'renewal1Week', '2026-11-10T18:00:00.000Z');
    const m = fakeMonday({ groups: [['October 2026', 'g-oct']] });
    const out = await run('on', m);
    expect(out).toEqual({ outcome: 'done', rows: 2, created: 2, updated: 0 });
    expect(m.created.map((c) => c.name).sort()).toEqual(['Renewal: 1 week before', 'Welcome: day after']);
    const items = await readResultItems(env.DB);
    expect([...items.keys()].sort()).toEqual(['renewal1Week|2026-11', 'welcomeDayAfter|2026-12']);
    expect(logs.some((l) => l.includes('email-results-done'))).toBe(true);
  });

  it('a second run updates the same items instead of creating', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    const first = fakeMonday({ groups: [['December 2026', 'g-dec']] });
    await run('on', first);
    const id = (await readResultItems(env.DB)).get('welcomeDayAfter|2026-12')!;
    const second = fakeMonday({ itemIds: [id], groups: [['December 2026', 'g-dec']] });
    expect(await run('on', second)).toEqual({ outcome: 'done', rows: 1, created: 0, updated: 1 });
    expect(second.updated[0]!.id).toBe(id);
    expect(second.created).toEqual([]);
  });

  it('recreates a mapped item missing from the board when it has sends, and skips it when empty', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    await saveResultItem(env.DB, 'welcomeDayAfter', '2026-12', 'gone-1', 'x');
    await saveResultItem(env.DB, 'renewal1Week', '2026-11', 'gone-2', 'x');
    const m = fakeMonday({ groups: [['December 2026', 'g-dec']] });
    const out = await run('on', m);
    expect(out).toMatchObject({ outcome: 'done', created: 1, updated: 0 });
    const items = await readResultItems(env.DB);
    expect(items.get('welcomeDayAfter|2026-12')).not.toBe('gone-1');
    expect(items.get('renewal1Week|2026-11')).toBe('gone-2');
  });

  it('a read failure writes nothing and fails', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    const m = fakeMonday();
    m.readGifts = async () => { throw Object.assign(new Error('boom a@b.org'), { name: 'MondayApiError', code: 'HTTP_500' }); };
    expect(await run('on', m)).toMatchObject({ outcome: 'failed', created: 0 });
    expect(m.calls.filter((c) => c.startsWith('create') || c === 'updateItem')).toEqual([]);
    const line = logs.find((l) => l.includes('email-results-failed'))!;
    expect(line).toContain('HTTP_500');
    expect(line).not.toContain('a@b.org');
  });

  it('a write failure stops the run as failed', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    await send('c', 'renewal1Week', '2026-11-10T18:00:00.000Z');
    const m = fakeMonday({ groups: [['December 2026', 'g-dec'], ['November 2026', 'g-nov']] });
    m.createItem = async () => { throw new Error('nope'); };
    expect(await run('on', m)).toMatchObject({ outcome: 'failed', created: 0 });
    expect(logs.some((l) => l.includes('email-results-failed'))).toBe(true);
  });

  it('creates missing month groups oldest first, each before the current top, newest ending on top', async () => {
    await send('a', 'welcomeDayAfter', '2026-12-02T18:00:00.000Z');
    await send('c', 'renewal1Week', '2026-11-10T18:00:00.000Z');
    const m = fakeMonday({ groups: [['October 2026', 'g-oct'], ['September 2026', 'g-sep']] });
    await run('on', m);
    expect(m.groupsCreated).toEqual([
      { title: 'November 2026', before: 'g-oct' },
      { title: 'December 2026', before: 'g-new-1' },
    ]);
    const byName = Object.fromEntries(m.created.map((c) => [c.name, c.groupId]));
    expect(byName['Welcome: day after']).toBe('g-new-2');
    expect(byName['Renewal: 1 week before']).toBe('g-new-1');
  });
});
