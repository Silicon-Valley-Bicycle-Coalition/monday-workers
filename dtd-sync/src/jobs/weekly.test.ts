import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { runWeekly, FILE_RETENTION_DAYS, STATUS } from './weekly';
import type { SyncBoardClient } from '../monday/syncBoard';
import { validateConfig, type DtdSyncConfig } from '../config';
import sandbox from '../../config/sandbox.json';

// Monday 2026-12-07, 15:00 UTC = 07:00 in Los Angeles.
const NOW = new Date('2026-12-07T15:00:00Z');

function config(boardId = 99): DtdSyncConfig {
  const c = validateConfig(sandbox);
  return { ...c, dtdSyncBoard: { boardId, fromDtd: 'files_from', status: 'status_1', owner: 'people_1', ownerUserId: 7 } };
}

interface Fake extends SyncBoardClient { calls: string[]; updates: string[]; statuses: string[] }
function fakeBoard(opts: { existing?: string; old?: { id: string; hasFiles: boolean }[] } = {}): Fake {
  const f: Fake = {
    calls: [], updates: [], statuses: [],
    findItemByName: async (name) => { f.calls.push(`find:${name}`); return opts.existing ?? null; },
    createWeeklyItem: async (name, owner) => { f.calls.push(`create:${name}:${owner}`); return 'new1'; },
    getAsset: async () => null,
    getUploadContext: async () => null,
    setStatus: async (_id, label) => { f.calls.push(`status:${label}`); f.statuses.push(label); },
    postUpdate: async (_id, body) => { f.calls.push('update'); f.updates.push(body); },
    itemsOlderThan: async (date) => { f.calls.push(`older:${date}`); return opts.old ?? []; },
    clearFiles: async (id) => { f.calls.push(`clear:${id}`); },
    itemsWithStatus: async () => [],
  };
  return f;
}

let logSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { logSpy = vi.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('runWeekly', () => {
  it('the status labels are exactly Waiting for export, Done, Needs review', () => {
    expect(Object.values(STATUS)).toEqual(['Waiting for export', 'Done', 'Needs review']);
  });

  it('creates DTD sync <LA date> assigned to the owner, Waiting for export, with one instruction update', async () => {
    const board = fakeBoard();
    const res = await runWeekly({ board, config: config(), dryRun: false }, NOW);
    expect(res).toEqual({ itemId: 'new1' });
    expect(board.calls).toContain('create:DTD sync 2026-12-07:7');
    expect(board.statuses).toEqual(['Waiting for export']);
    expect(board.updates).toHaveLength(1);
    expect(board.updates[0]).toMatch(/Donations/);
    expect(board.updates[0]).toMatch(/CSV/);
    expect(board.updates[0]).toMatch(/From DTD/);
  });

  it('names the item by the Los Angeles date, not the UTC date', async () => {
    const board = fakeBoard();
    await runWeekly({ board, config: config(), dryRun: false }, new Date('2026-12-08T03:00:00Z'));
    expect(board.calls).toContain('find:DTD sync 2026-12-07');
  });

  it('a second run the same Monday reuses the item: no new item, status or update', async () => {
    const board = fakeBoard({ existing: 'old1' });
    const res = await runWeekly({ board, config: config(), dryRun: false }, NOW);
    expect(res.itemId).toBe('old1');
    expect(board.calls.some((c) => c.startsWith('create:'))).toBe(false);
    expect(board.statuses).toEqual([]);
    expect(board.updates).toEqual([]);
  });

  it('still creates the item when the write switch is off (staff need it)', async () => {
    const board = fakeBoard();
    await runWeekly({ board, config: config(), dryRun: true }, NOW);
    expect(board.calls).toContain('create:DTD sync 2026-12-07:7');
    expect(board.statuses).toEqual(['Waiting for export']);
  });

  it('clears files on items older than 56 days', async () => {
    expect(FILE_RETENTION_DAYS).toBe(56);
    const board = fakeBoard({ old: [{ id: 'a', hasFiles: true }, { id: 'b', hasFiles: false }] });
    await runWeekly({ board, config: config(), dryRun: false }, NOW);
    expect(board.calls).toContain('older:2026-10-12');
    expect(board.calls).toContain('clear:a');
    expect(board.calls).not.toContain('clear:b');
  });

  it('off: does not clear old files', async () => {
    const board = fakeBoard({ old: [{ id: 'a', hasFiles: true }] });
    await runWeekly({ board, config: config(), dryRun: true }, NOW);
    expect(board.calls.some((c) => c.startsWith('clear:'))).toBe(false);
    expect(logSpy).toHaveBeenCalledWith('dtd-sync: weekly would clear files on item a');
  });

  it('a cleanup failure does not fail the run', async () => {
    const board = fakeBoard();
    board.itemsOlderThan = async () => { throw new Error('boom'); };
    await expect(runWeekly({ board, config: config(), dryRun: false }, NOW)).resolves.toEqual({ itemId: 'new1' });
  });

  it('skips with a log line when the board is not set up yet', async () => {
    const board = fakeBoard();
    const res = await runWeekly({ board, config: config(0), dryRun: false }, NOW);
    expect(res).toEqual({ itemId: '' });
    expect(board.calls).toEqual([]);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('dtdSyncBoard.boardId'));
  });
});
