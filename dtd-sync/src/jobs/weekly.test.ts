import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { runWeekly, FILE_RETENTION_DAYS } from './weekly';
import type { SyncBoardClient } from '../monday/syncBoard';
import { getExport, recordExports } from '../db/pushes';
import { validateConfig, type DtdSyncConfig } from '../config';
import type { DonationItem, DtdMondayClient, PersonItem } from '../monday/client';
import { dryRunDb } from '../writeSwitch';
import { DEFAULT_PII_KEYS } from '../flags';
import sandbox from '../../config/sandbox.json';

// Monday 2026-12-07, 15:00 UTC = 07:00 in Los Angeles.
const NOW = new Date('2026-12-07T15:00:00Z');

function config(boardId = 99): DtdSyncConfig {
  const c = validateConfig(sandbox);
  return {
    ...c, push: { ...c.push, allowEmails: '*', backfillFromISO: null },
    dtdSyncBoard: { boardId, toDtd: 'files_to', fromDtd: 'files_from', status: 'status_1', owner: 'people_1', ownerUserId: 7 },
  };
}
function gift(id: string, over: Partial<DonationItem> = {}): DonationItem {
  return {
    id, amount: 25, date: '2026-12-01', status: 'Received', giftType: 'Donation', funraiseId: null, salesforceId: null,
    benevityTransactionId: null, anonymous: false, donorItemId: `p${id}`, matchedByItemId: null, matchesGiftItemId: null,
    matchPairing: null, matchStatus: null, sentToDtd: null, updatedAt: '', ...over,
  };
}
function person(id: string, over: Partial<PersonItem> = {}): PersonItem {
  return { id, email: `${id}@example.org`, householdEmail: null, firstName: 'Pat', lastName: 'Rivera', phone: null, ...over };
}
function fakeMonday(gifts: DonationItem[], people: PersonItem[]): DtdMondayClient {
  return {
    listDonationsDatedSince: async (floor: string) => gifts.filter((g) => g.date !== null && g.date >= floor),
    getDonations: async (ids: string[]) => gifts.filter((g) => ids.includes(g.id)),
    getPeople: async (ids: string[]) => people.filter((p) => ids.includes(p.id)),
  } as unknown as DtdMondayClient;
}

interface Fake extends SyncBoardClient { calls: string[]; uploads: { itemId: string; columnId: string; fileName: string; csv: string }[]; updates: string[]; statuses: string[] }
function fakeBoard(opts: { existing?: { id: string; hasFile: boolean }; failUpload?: boolean; old?: { id: string; hasFiles: boolean }[] } = {}): Fake {
  const f: Fake = {
    calls: [], uploads: [], updates: [], statuses: [],
    findItemByName: async (name) => { f.calls.push(`find:${name}`); return opts.existing?.id ?? null; },
    createWeeklyItem: async (name, owner) => { f.calls.push(`create:${name}:${owner}`); return 'new1'; },
    hasToDtdFile: async () => opts.existing?.hasFile ?? false,
    uploadFile: async (itemId, columnId, fileName, csv) => {
      f.calls.push('upload');
      if (opts.failUpload) throw new Error('upload failed');
      f.uploads.push({ itemId, columnId, fileName, csv });
    },
    getAsset: async () => null,
    getUploadContext: async () => null,
    setStatus: async (_id, label) => { f.calls.push(`status:${label}`); f.statuses.push(label); },
    postUpdate: async (_id, body) => { f.calls.push('update'); f.updates.push(body); },
    itemsOlderThan: async (date) => { f.calls.push(`older:${date}`); return opts.old ?? []; },
    clearFiles: async (id) => { f.calls.push(`clear:${id}`); },
  };
  return f;
}

let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await env.DB.prepare('DELETE FROM pushes').run();
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const happy = () => fakeMonday([gift('1'), gift('2')], [person('p1'), person('p2')]);

describe('runWeekly', () => {
  it('creates DTD sync <LA date> assigned to the owner with To DTD attached and Ready to upload', async () => {
    const board = fakeBoard();
    const res = await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(res).toEqual({ itemId: 'new1', rows: 2 });
    expect(board.calls).toContain('create:DTD sync 2026-12-07:7');
    expect(board.uploads).toHaveLength(1);
    expect(board.uploads[0]).toMatchObject({ itemId: 'new1', columnId: 'files_to', fileName: 'dtd-import-2026-12-07.csv' });
    expect(board.uploads[0]!.csv).toContain('p1@example.org');
    expect(board.statuses).toEqual(['Ready to upload']);
  });

  it('names the item by the Los Angeles date, not the UTC date', async () => {
    const board = fakeBoard();
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, new Date('2026-12-08T03:00:00Z'));
    expect(board.calls).toContain('find:DTD sync 2026-12-07');
  });

  it('no eligible gifts gives Nothing to send and no file', async () => {
    const board = fakeBoard();
    const res = await runWeekly({ board, monday: fakeMonday([], []), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(res).toEqual({ itemId: 'new1', rows: 0 });
    expect(board.uploads).toEqual([]);
    expect(board.statuses).toEqual(['Nothing to send']);
  });

  it('a second run the same Monday reuses the item and re-uploads nothing new', async () => {
    const board = fakeBoard({ existing: { id: 'old1', hasFile: true } });
    const res = await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(res.itemId).toBe('old1');
    expect(board.calls.some((c) => c.startsWith('create:'))).toBe(false);
    expect(board.uploads).toEqual([]);
    expect(board.statuses).toEqual([]);
    expect(await getExport(env.DB, '1')).toBeNull();
  });

  it('reuses an existing item that has no file yet, and uploads to it', async () => {
    const board = fakeBoard({ existing: { id: 'old1', hasFile: false } });
    const res = await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(res.itemId).toBe('old1');
    expect(board.calls.some((c) => c.startsWith('create:'))).toBe(false);
    expect(board.uploads[0]!.itemId).toBe('old1');
  });

  it('records exports only after the upload succeeds', async () => {
    const board = fakeBoard();
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect((await getExport(env.DB, '1'))?.giftDate).toBe('2026-12-01');
    expect(await getExport(env.DB, '2')).not.toBeNull();

    await env.DB.prepare('DELETE FROM pushes').run();
    const failing = fakeBoard({ failUpload: true });
    await expect(runWeekly({ board: failing, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW)).rejects.toThrow('upload failed');
    expect(await getExport(env.DB, '1')).toBeNull();
    expect(failing.statuses).toEqual(['Needs review']);
  });

  it('if the upload fails after the item exists, sets Needs review, tells staff, and rethrows', async () => {
    const board = fakeBoard({ failUpload: true });
    await expect(runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW)).rejects.toThrow('upload failed');
    expect(board.calls).toContain('create:DTD sync 2026-12-07:7');
    expect(board.statuses).toEqual(['Needs review']);
    expect(board.updates).toEqual(["The file could not be attached; next Monday's file will include these gifts."]);
    expect(await getExport(env.DB, '1')).toBeNull();
  });

  it('records exports straight after the upload, before Ready to upload is set', async () => {
    const board = fakeBoard();
    board.setStatus = async (_id, label) => {
      board.calls.push(`status:${label}`);
      board.statuses.push(label);
      if (label === 'Ready to upload') expect(await getExport(env.DB, '1')).not.toBeNull();
    };
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(board.statuses).toEqual(['Ready to upload']);
  });

  it('off: creates the item and file but records no exports', async () => {
    const board = fakeBoard();
    const dry = dryRunDb(env.DB, { worker: 'dtd-sync', environment: 'sandbox', mode: 'off', logLevel: 'normal', deliveryId: 't', piiKeys: DEFAULT_PII_KEYS });
    const res = await runWeekly({ board, monday: happy(), db: dry, config: config(), dryRun: true }, NOW);
    expect(res.rows).toBe(2);
    expect(board.uploads).toHaveLength(1);
    expect(await getExport(env.DB, '1')).toBeNull();
  });

  it('clears files on items older than 56 days', async () => {
    expect(FILE_RETENTION_DAYS).toBe(56);
    const board = fakeBoard({ old: [{ id: 'a', hasFiles: true }, { id: 'b', hasFiles: false }] });
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(board.calls).toContain('older:2026-10-12');
    expect(board.calls).toContain('clear:a');
    expect(board.calls).not.toContain('clear:b');
  });

  it('off: does not clear old files', async () => {
    const board = fakeBoard({ old: [{ id: 'a', hasFiles: true }] });
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: true }, NOW);
    expect(board.calls.some((c) => c.startsWith('clear:'))).toBe(false);
    expect(logSpy).toHaveBeenCalledWith('dtd-sync: weekly would clear files on item a');
  });

  it('if recording exports fails after the upload, sets Needs review, posts a note, and rethrows', async () => {
    const board = fakeBoard();
    const broken = { prepare: (sql: string) => env.DB.prepare(sql), batch: async () => { throw new Error('d1 down'); } } as unknown as D1Database;
    await expect(runWeekly({ board, monday: happy(), db: broken, config: config(), dryRun: false }, NOW)).rejects.toThrow();
    expect(board.uploads).toHaveLength(1);
    expect(board.statuses).toEqual(['Needs review']);
    expect(board.updates.join('\n')).toContain('recording its gifts failed');
    expect(board.updates.join('\n')).not.toMatch(/@/);
  });

  it('a cleanup failure does not fail the run', async () => {
    const board = fakeBoard();
    board.itemsOlderThan = async () => { throw new Error('boom'); };
    await expect(runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW)).resolves.toMatchObject({ rows: 2 });
  });

  it('posts skip counts by reason in an update, with no email addresses', async () => {
    const board = fakeBoard();
    const monday = fakeMonday([gift('1'), gift('2')], [person('p1'), person('p2', { email: '=bad@example.org' })]);
    await runWeekly({ board, monday, db: env.DB, config: config(), dryRun: false }, NOW);
    const text = board.updates.join('\n');
    expect(text).toContain('unsafe-email');
    expect(text).not.toMatch(/@example\.org/);
  });

  it('reports gifts that expired unconfirmed this week as a count', async () => {
    await recordExports(env.DB, [{ mondayItemId: 'old1', giftDate: '2026-09-05' }, { mondayItemId: 'old2', giftDate: '2026-09-03' }], '2026-09-06T00:00:00Z');
    const board = fakeBoard();
    await runWeekly({ board, monday: happy(), db: env.DB, config: config(), dryRun: false }, NOW);
    expect(board.updates.join('\n')).toContain('expired unconfirmed: 2');
  });

  it('skips with a log line when the board is not set up yet', async () => {
    const board = fakeBoard();
    const res = await runWeekly({ board, monday: happy(), db: env.DB, config: config(0), dryRun: false }, NOW);
    expect(res).toEqual({ itemId: '', rows: 0 });
    expect(board.calls).toEqual([]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('dtdSyncBoard.boardId'));
  });
});
