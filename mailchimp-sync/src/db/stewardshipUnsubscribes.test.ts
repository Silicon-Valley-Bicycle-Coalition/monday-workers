import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { hasUnappliedUnsubscribe, markUnsubscribeApplied, markUnsubscribeLogged, openUnsubscribes, openUnsubscribesFor, recordUnsubscribe, unappliedUnsubscribeItems } from './stewardshipUnsubscribes';

const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T11:00:00.000Z';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
});

describe('stewardship unsubscribes', () => {
  it('records once while open, and is unapplied until ticked', async () => {
    await recordUnsubscribe(env.DB, '7', 'renewalDayOf', T1);
    await recordUnsubscribe(env.DB, '7', null, T2);
    expect(await openUnsubscribes(env.DB, 10)).toEqual([{ itemId: '7', stage: 'renewalDayOf', source: 'link', requestedAt: T1, appliedAt: null, loggedAt: null }]);
    expect(await unappliedUnsubscribeItems(env.DB)).toEqual(new Set(['7']));
    await markUnsubscribeApplied(env.DB, '7', T2);
    expect(await unappliedUnsubscribeItems(env.DB)).toEqual(new Set());
    expect(await openUnsubscribes(env.DB, 10)).toHaveLength(1);
  });

  it('closes on logging, and a later click opens a new one (someone asked back in, then out again)', async () => {
    await recordUnsubscribe(env.DB, '8', null, T1);
    await markUnsubscribeLogged(env.DB, { itemId: '8', requestedAt: T1 }, T2);
    expect(await openUnsubscribes(env.DB, 10)).toEqual([]);
    const row = await env.DB.prepare('SELECT applied_at, logged_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('8').first();
    expect(row).toEqual({ applied_at: T2, logged_at: T2 });
    await recordUnsubscribe(env.DB, '8', null, '2027-01-01T00:00:00.000Z');
    expect(await openUnsubscribes(env.DB, 10)).toHaveLength(1);
  });

  it('lists oldest first, up to the limit', async () => {
    await recordUnsubscribe(env.DB, 'b', null, T2);
    await recordUnsubscribe(env.DB, 'a', null, T1);
    expect((await openUnsubscribes(env.DB, 1)).map((r) => r.itemId)).toEqual(['a']);
  });
});

describe('source and per-item reads', () => {
  it('stores the source and reads NULL as link', async () => {
    await recordUnsubscribe(env.DB, 'src-11', null, '2026-12-01T00:00:00Z', 'portal');
    await env.DB.prepare(`INSERT INTO stewardship_unsubscribes (item_id, requested_at) VALUES ('src-12', '2026-12-01T00:00:01Z')`).run();
    expect((await openUnsubscribesFor(env.DB, 'src-11'))[0]!.source).toBe('portal');
    expect((await openUnsubscribesFor(env.DB, 'src-12'))[0]!.source).toBe('link');
  });

  it('defaults the source to link', async () => {
    await recordUnsubscribe(env.DB, 'src-13', null, '2026-12-01T00:00:00Z');
    expect((await openUnsubscribesFor(env.DB, 'src-13'))[0]!.source).toBe('link');
  });

  it('hasUnappliedUnsubscribe is true only before the tick', async () => {
    await recordUnsubscribe(env.DB, 'src-21', null, '2026-12-01T00:00:00Z');
    expect(await hasUnappliedUnsubscribe(env.DB, 'src-21')).toBe(true);
    await markUnsubscribeApplied(env.DB, 'src-21', '2026-12-01T00:01:00Z');
    expect(await hasUnappliedUnsubscribe(env.DB, 'src-21')).toBe(false);
    expect(await openUnsubscribesFor(env.DB, 'src-21')).toHaveLength(1); // applied, not yet logged
  });
});
