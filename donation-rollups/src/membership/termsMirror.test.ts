import { describe, it, expect, vi } from 'vitest';
import { mirrorOwnerRuns, runKey, termItemValues, MAX_TERM_BOARD_WRITES_PER_RECOMPUTE } from './termsMirror';
import type { MembershipRunsStore, StoredRun } from '../db/membershipRuns';
import type { DonationRollupsMondayClient } from '../monday/client';
import { MondayRateLimitError } from '../monday/client';
import { AmbiguousWriteError } from '../monday/graphql';
import type { MembershipTermsConfig } from '../types';

const cfg: MembershipTermsConfig = {
  boardId: 77,
  columns: { person: 'person', start: 'start', end: 'end', kind: 'kind', activities: 'acts', runKey: 'key' },
  kindLabels: { new: 'New', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime' },
};
const stored = (start: string, over: Partial<StoredRun> = {}): StoredRun => ({
  ownerItemId: '42', ownerBoardId: 'people', start, end: '2027-12-03', kind: 'new', activities: 1,
  termItemId: null, mirroredHash: null, removed: false, ...over,
});
function fakeStore(runs: StoredRun[]): MembershipRunsStore {
  return {
    forOwner: vi.fn().mockResolvedValue(runs), replaceForOwner: vi.fn().mockResolvedValue({ changed: 0 }),
    markMirrored: vi.fn().mockResolvedValue(undefined), forget: vi.fn().mockResolvedValue(undefined),
  };
}
function fakeClient(over: Partial<DonationRollupsMondayClient> = {}): DonationRollupsMondayClient {
  return {
    createItem: vi.fn().mockResolvedValue('new-item'), changeColumnValues: vi.fn().mockResolvedValue(undefined),
    archiveItem: vi.fn().mockResolvedValue(undefined), findItemIdsByColumnText: vi.fn().mockResolvedValue([]),
    ...over,
  } as unknown as DonationRollupsMondayClient;
}

describe('termItemValues', () => {
  it('names the item after the person and the start, and links the person', () => {
    expect(termItemValues(stored('2026-11-03'), 'Ada Lovelace', cfg)).toEqual({
      name: 'Ada Lovelace, 2026-11-03',
      values: { person: { item_ids: [42] }, start: { date: '2026-11-03' }, end: { date: '2027-12-03' },
        kind: { label: 'New' }, acts: '1', key: '42:2026-11-03' },
    });
  });
  it('leaves End empty for Lifetime', () => {
    expect(termItemValues(stored('2020-01-01', { end: null, kind: 'lifetime' }), 'A', cfg).values).toMatchObject({ end: null, kind: { label: 'Lifetime' } });
  });
});

describe('mirrorOwnerRuns', () => {
  it('creates an item for a new run, without the empty End, and records it', async () => {
    const store = fakeStore([stored('2020-01-01', { end: null, kind: 'lifetime' })]);
    const client = fakeClient();
    expect(await mirrorOwnerRuns(store, client, cfg, '42', 'Ada')).toEqual({ writes: 1, failed: 0, pending: 0 });
    expect(client.createItem).toHaveBeenCalledWith(77, 'Ada, 2020-01-01', expect.not.objectContaining({ end: null }));
    expect(store.markMirrored).toHaveBeenCalledWith('42', '2020-01-01', 'new-item', expect.stringMatching(/^[0-9a-f]{64}$/));
  });

  it('skips a run whose item already holds the same values', async () => {
    const first = fakeStore([stored('2026-11-03')]);
    await mirrorOwnerRuns(first, fakeClient(), cfg, '42', 'Ada');
    const hash = vi.mocked(first.markMirrored).mock.calls[0]![3];
    const client = fakeClient();
    const result = await mirrorOwnerRuns(fakeStore([stored('2026-11-03', { termItemId: 't', mirroredHash: hash })]), client, cfg, '42', 'Ada');
    expect(result.writes).toBe(0);
    expect(client.changeColumnValues).not.toHaveBeenCalled();
  });

  it('updates the existing item of a changed run, name included', async () => {
    const client = fakeClient();
    await mirrorOwnerRuns(fakeStore([stored('2026-11-03', { termItemId: 't', mirroredHash: null })]), client, cfg, '42', 'Ada L.');
    expect(client.changeColumnValues).toHaveBeenCalledWith(77, 't', expect.objectContaining({ name: 'Ada L., 2026-11-03' }));
    expect(client.createItem).not.toHaveBeenCalled();
  });

  it('archives a removed run\'s item, then forgets the run', async () => {
    const store = fakeStore([stored('2025-01-01', { removed: true, termItemId: 't-old' }), stored('2024-01-01', { removed: true })]);
    const client = fakeClient();
    await mirrorOwnerRuns(store, client, cfg, '42', 'Ada');
    expect(client.archiveItem).toHaveBeenCalledTimes(1);
    expect(client.archiveItem).toHaveBeenCalledWith('t-old');
    expect(store.forget).toHaveBeenCalledWith('42', '2025-01-01');
    expect(store.forget).toHaveBeenCalledWith('42', '2024-01-01');
  });

  it('finds the item a lost create made instead of making a second one', async () => {
    const store = fakeStore([stored('2026-11-03')]);
    const client = fakeClient({
      createItem: vi.fn().mockRejectedValue(new AmbiguousWriteError('lost')),
      findItemIdsByColumnText: vi.fn().mockResolvedValue(['found-1']),
    });
    await mirrorOwnerRuns(store, client, cfg, '42', 'Ada');
    expect(client.findItemIdsByColumnText).toHaveBeenCalledWith(77, 'key', runKey('42', '2026-11-03'));
    expect(store.markMirrored).toHaveBeenCalledWith('42', '2026-11-03', 'found-1', expect.any(String));
  });

  it('logs a failed write and carries on with the next run', async () => {
    const store = fakeStore([stored('2024-01-01'), stored('2026-11-03')]);
    const client = fakeClient({ createItem: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue('ok') });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await mirrorOwnerRuns(store, client, cfg, '42', 'Ada')).toEqual({ writes: 1, failed: 1, pending: 0 });
    expect(store.markMirrored).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('lets a rate limit through so the queue backs off', async () => {
    const client = fakeClient({ createItem: vi.fn().mockRejectedValue(new MondayRateLimitError('slow down', 30)) });
    await expect(mirrorOwnerRuns(fakeStore([stored('2026-11-03')]), client, cfg, '42', 'Ada')).rejects.toBeInstanceOf(MondayRateLimitError);
  });

  it('stops at the per-recompute cap and leaves the rest for next time', async () => {
    const runs = Array.from({ length: MAX_TERM_BOARD_WRITES_PER_RECOMPUTE + 2 }, (_, i) => stored(`20${10 + i}-01-01`));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await mirrorOwnerRuns(fakeStore(runs), fakeClient(), cfg, '42', 'Ada'))
      .toEqual({ writes: MAX_TERM_BOARD_WRITES_PER_RECOMPUTE, failed: 0, pending: 2 });
    log.mockRestore();
  });
});
