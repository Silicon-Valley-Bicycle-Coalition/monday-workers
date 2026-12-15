import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { D1MembershipRunsStore } from './membershipRuns';
import type { MembershipRun } from '../membership/derive';

const T1 = '2026-12-15T10:00:00Z';
const T2 = '2026-12-16T10:00:00Z';
const run = (start: string, over: Partial<MembershipRun> = {}): MembershipRun =>
  ({ start, end: '2027-12-03', kind: 'new', activities: 1, ...over });

describe('D1MembershipRunsStore', () => {
  it('stores an owner\'s runs and reads them back oldest first', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    const runs = [run('2026-11-03'), run('2020-01-01', { end: null, kind: 'lifetime', activities: 3 })];
    expect(await store.replaceForOwner('o-read', 'people', runs, T1)).toEqual({ changed: 2 });
    expect((await store.forOwner('o-read')).map((r) => [r.start, r.end, r.kind, r.activities, r.removed, r.termItemId]))
      .toEqual([['2020-01-01', null, 'lifetime', 3, false, null], ['2026-11-03', '2027-12-03', 'new', 1, false, null]]);
  });

  it('writes nothing when the runs are unchanged', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    await store.replaceForOwner('o-same', 'people', [run('2026-11-03')], T1);
    expect(await store.replaceForOwner('o-same', 'people', [run('2026-11-03')], T2)).toEqual({ changed: 0 });
  });

  it('clears the mirrored hash of a run that changed and keeps its board item', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    await store.replaceForOwner('o-chg', 'people', [run('2026-11-03')], T1);
    await store.markMirrored('o-chg', '2026-11-03', 'term-9', 'h1');
    expect((await store.forOwner('o-chg'))[0]).toMatchObject({ termItemId: 'term-9', mirroredHash: 'h1' });
    await store.replaceForOwner('o-chg', 'people', [run('2026-11-03', { end: '2028-07-01', activities: 2 })], T2);
    expect((await store.forOwner('o-chg'))[0]).toMatchObject({ end: '2028-07-01', activities: 2, termItemId: 'term-9', mirroredHash: null });
  });

  it('marks a run no longer derived as removed, forgets it once archived, and revives it if it comes back', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    await store.replaceForOwner('o-rm', 'people', [run('2025-01-01', { end: '2026-02-01' }), run('2026-11-03')], T1);
    await store.markMirrored('o-rm', '2025-01-01', 'term-1', 'h');
    expect(await store.replaceForOwner('o-rm', 'people', [run('2026-11-03')], T2)).toEqual({ changed: 1 });
    const removed = (await store.forOwner('o-rm')).find((r) => r.start === '2025-01-01')!;
    expect(removed).toMatchObject({ removed: true, termItemId: 'term-1', mirroredHash: null });
    // Removed stays removed: a second pass doesn't rewrite it.
    expect(await store.replaceForOwner('o-rm', 'people', [run('2026-11-03')], T2)).toEqual({ changed: 0 });

    await store.replaceForOwner('o-rm', 'people', [run('2025-01-01', { end: '2026-02-01' }), run('2026-11-03')], T2);
    expect((await store.forOwner('o-rm')).find((r) => r.start === '2025-01-01')).toMatchObject({ removed: false, termItemId: 'term-1' });

    await store.replaceForOwner('o-rm', 'people', [run('2026-11-03')], T2);
    await store.forget('o-rm', '2025-01-01');
    expect((await store.forOwner('o-rm')).map((r) => r.start)).toEqual(['2026-11-03']);
  });

  it('forget leaves a current run alone', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    await store.replaceForOwner('o-keep', 'people', [run('2026-11-03')], T1);
    await store.forget('o-keep', '2026-11-03');
    expect(await store.forOwner('o-keep')).toHaveLength(1);
  });

  it('rewrites a run whose owner moved boards', async () => {
    const store = new D1MembershipRunsStore(env.DB);
    await store.replaceForOwner('o-move', 'people', [run('2026-11-03')], T1);
    expect(await store.replaceForOwner('o-move', 'historical', [run('2026-11-03')], T2)).toEqual({ changed: 1 });
    expect((await store.forOwner('o-move'))[0]!.ownerBoardId).toBe('historical');
  });
});
