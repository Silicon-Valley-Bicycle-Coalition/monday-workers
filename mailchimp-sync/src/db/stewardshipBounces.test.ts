import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { markBounceWritten, readPauses, recordBounce, type BounceRecord } from './stewardshipBounces';

const record = (over: Partial<BounceRecord> = {}): BounceRecord => ({
  eventId: 'ev-1', itemId: 'b1', stage: 'lapsed', cycleKey: '2026-11-22', addressHash: 'hash-1',
  kind: 'hard', reason: '550 5.1.1 User unknown', bouncedAt: '2026-12-01T23:33:15.000Z', ...over,
});
const count = async (eventId: string) =>
  (await env.DB.prepare('SELECT count(*) AS n FROM stewardship_bounces WHERE event_id = ?1').bind(eventId).first<{ n: number }>())?.n;

describe('recordBounce', () => {
  it('stores an event once and reports whether its timeline entry is written', async () => {
    const r = record({ eventId: 'ev-once' });
    expect(await recordBounce(env.DB, r)).toEqual({ writtenAt: null });
    await markBounceWritten(env.DB, 'ev-once', '2026-12-01T23:34:00.000Z');
    expect(await recordBounce(env.DB, { ...r, reason: 'different' })).toEqual({ writtenAt: '2026-12-01T23:34:00.000Z' });
    expect(await count('ev-once')).toBe(1);
  });
});

describe('readPauses', () => {
  it('pauses a hard bounce by address, a complaint by address and item, and a soft bounce not at all', async () => {
    await recordBounce(env.DB, record({ eventId: 'p-hard', itemId: 'p1', addressHash: 'h-hard', kind: 'hard' }));
    await recordBounce(env.DB, record({ eventId: 'p-comp', itemId: 'p2', addressHash: 'h-comp', kind: 'complaint', reason: null }));
    await recordBounce(env.DB, record({ eventId: 'p-soft', itemId: 'p3', addressHash: 'h-soft', kind: 'soft' }));
    const pauses = await readPauses(env.DB);
    expect(pauses.addressHashes.has('h-hard')).toBe(true);
    expect(pauses.addressHashes.has('h-comp')).toBe(true);
    expect(pauses.addressHashes.has('h-soft')).toBe(false);
    expect(pauses.itemIds.has('p2')).toBe(true);
    expect(pauses.itemIds.has('p1')).toBe(false);
    expect(pauses.itemIds.has('p3')).toBe(false);
  });
});
