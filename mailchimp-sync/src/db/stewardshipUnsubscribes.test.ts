import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { markUnsubscribeApplied, markUnsubscribeLogged, openUnsubscribes, recordUnsubscribe, unappliedUnsubscribeItems } from './stewardshipUnsubscribes';

const T1 = '2026-12-01T10:00:00.000Z';
const T2 = '2026-12-01T11:00:00.000Z';

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
});

describe('stewardship unsubscribes', () => {
  it('records once while open, and is unapplied until ticked', async () => {
    await recordUnsubscribe(env.DB, '7', 'renewalDayOf', T1);
    await recordUnsubscribe(env.DB, '7', null, T2);
    expect(await openUnsubscribes(env.DB, 10)).toEqual([{ itemId: '7', stage: 'renewalDayOf', requestedAt: T1, appliedAt: null, loggedAt: null }]);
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
