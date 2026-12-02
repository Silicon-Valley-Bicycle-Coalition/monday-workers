import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import {
  claimSend, markSent, markFailed, markWritten, releaseClaim, unwrittenSends, stuckSends, welcomeClaims,
  findSendByMessageId, findRecentSendByAddressHash,
  type SendKey,
} from './stewardshipSends';

const NOW = '2026-11-29T15:00:00.000Z';
const key = (over: Partial<SendKey> = {}): SendKey => ({
  itemId: 'item-1', stage: 'welcomeDayAfter', cycleKey: '2026-11-28', ...over,
});
const rowState = (k: SendKey) =>
  env.DB.prepare('SELECT state, attempts, error FROM stewardship_sends WHERE item_id=?1 AND stage=?2 AND cycle_key=?3')
    .bind(k.itemId, k.stage, k.cycleKey).first<{ state: string; attempts: number; error: string | null }>();

describe('claimSend', () => {
  it('claims once; a second claim of the same key exists', async () => {
    const k = key({ itemId: 'c1' });
    expect(await claimSend(env.DB, k, NOW)).toBe('claimed');
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
    expect(await rowState(k)).toMatchObject({ state: 'pending', attempts: 1 });
  });

  it('treats a different cycle key, stage or item as a new send', async () => {
    expect(await claimSend(env.DB, key({ itemId: 'c2' }), NOW)).toBe('claimed');
    expect(await claimSend(env.DB, key({ itemId: 'c2', cycleKey: '2027-11-28' }), NOW)).toBe('claimed');
    expect(await claimSend(env.DB, key({ itemId: 'c2', stage: 'welcome3Weeks' }), NOW)).toBe('claimed');
    expect(await claimSend(env.DB, key({ itemId: 'c2b' }), NOW)).toBe('claimed');
  });

  it('never re-claims a pending row', async () => {
    const k = key({ itemId: 'c3' });
    await claimSend(env.DB, k, NOW);
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
    expect((await rowState(k))?.attempts).toBe(1);
  });

  it('re-claims a failed row with fewer than 3 attempts, counting the attempt', async () => {
    const k = key({ itemId: 'c4' });
    await claimSend(env.DB, k, NOW);
    await markFailed(env.DB, k, 'boom');
    expect(await claimSend(env.DB, k, NOW)).toBe('claimed');
    expect(await rowState(k)).toMatchObject({ state: 'pending', attempts: 2 });
    await markFailed(env.DB, k, 'boom again');
    expect(await claimSend(env.DB, k, NOW)).toBe('claimed');
    expect((await rowState(k))?.attempts).toBe(3);
  });

  it('does not re-claim a failed row at 3 attempts', async () => {
    const k = key({ itemId: 'c5' });
    await claimSend(env.DB, k, NOW);
    for (let i = 0; i < 2; i++) { await markFailed(env.DB, k, 'x'); await claimSend(env.DB, k, NOW); }
    await markFailed(env.DB, k, 'third');
    expect(await rowState(k)).toMatchObject({ state: 'failed', attempts: 3, error: 'third' });
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
  });

  it('never re-claims a sent or written row', async () => {
    const k = key({ itemId: 'c6' });
    await claimSend(env.DB, k, NOW);
    await markSent(env.DB, k, NOW, 'v1');
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
    await markWritten(env.DB, k, NOW);
    expect(await claimSend(env.DB, k, NOW)).toBe('exists');
  });
});

describe('markFailed', () => {
  it('only fails a pending row', async () => {
    const k = key({ itemId: 'f1' });
    await claimSend(env.DB, k, NOW);
    await markSent(env.DB, k, NOW, 'v1');
    await markFailed(env.DB, k, 'late');
    expect(await rowState(k)).toMatchObject({ state: 'sent', error: null });
  });
});

describe('unwrittenSends', () => {
  it('lists sent rows until they are written', async () => {
    const k = key({ itemId: 'u1' });
    await claimSend(env.DB, k, NOW);
    expect((await unwrittenSends(env.DB, 100)).map((r) => r.itemId)).not.toContain('u1');
    await markSent(env.DB, k, NOW, 'v1');
    const rows = await unwrittenSends(env.DB, 100);
    expect(rows.find((r) => r.itemId === 'u1')).toMatchObject({
      itemId: 'u1', stage: 'welcomeDayAfter', cycleKey: '2026-11-28', state: 'sent', sentAt: NOW,
    });
    await markWritten(env.DB, k, NOW);
    expect((await unwrittenSends(env.DB, 100)).map((r) => r.itemId)).not.toContain('u1');
    expect(await env.DB.prepare('SELECT written_at FROM stewardship_sends WHERE item_id=?1').bind('u1').first('written_at')).toBe(NOW);
  });

  it('honors the limit', async () => {
    for (const id of ['l1', 'l2', 'l3']) {
      await claimSend(env.DB, key({ itemId: id }), NOW);
      await markSent(env.DB, key({ itemId: id }), NOW, 'v1');
    }
    expect((await unwrittenSends(env.DB, 2)).length).toBe(2);
  });

  it('leaves out the stages it is told to skip, before the limit', async () => {
    await env.DB.prepare('DELETE FROM stewardship_sends').run();
    for (const [id, stage] of [['x1', 'lapsed'], ['x2', 'lapsed'], ['x3', 'renewal1Week']] as const) {
      await claimSend(env.DB, key({ itemId: id, stage }), NOW);
      await markSent(env.DB, key({ itemId: id, stage }), NOW, 'v1');
    }
    expect((await unwrittenSends(env.DB, 1, ['lapsed'])).map((r) => r.itemId)).toEqual(['x3']);
    expect((await unwrittenSends(env.DB, 5, ['lapsed', 'renewal1Week'])).map((r) => r.itemId)).toEqual([]);
    expect((await unwrittenSends(env.DB, 5, [])).length).toBe(3);
  });
});

describe('stuckSends', () => {
  it('lists pending rows older than an hour only', async () => {
    const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
    await claimSend(env.DB, key({ itemId: 's-old' }), old);
    await claimSend(env.DB, key({ itemId: 's-new' }), new Date().toISOString());
    await claimSend(env.DB, key({ itemId: 's-sent' }), old);
    await markSent(env.DB, key({ itemId: 's-sent' }), old, 'v1');
    const ids = (await stuckSends(env.DB)).map((r) => r.itemId);
    expect(ids).toContain('s-old');
    expect(ids).not.toContain('s-new');
    expect(ids).not.toContain('s-sent');
  });
});

describe('releaseClaim', () => {
  it('deletes a pending row so the key can be claimed again', async () => {
    const k = key({ itemId: 'r1' });
    await claimSend(env.DB, k, NOW);
    await releaseClaim(env.DB, k);
    expect(await rowState(k)).toBeNull();
    expect(await claimSend(env.DB, k, NOW)).toBe('claimed');
  });

  it('leaves sent, written and failed rows alone', async () => {
    const sent = key({ itemId: 'r2' });
    await claimSend(env.DB, sent, NOW); await markSent(env.DB, sent, NOW, 'v1');
    const failed = key({ itemId: 'r3' });
    await claimSend(env.DB, failed, NOW); await markFailed(env.DB, failed, 'x');
    const written = key({ itemId: 'r4' });
    await claimSend(env.DB, written, NOW); await markSent(env.DB, written, NOW, 'v1'); await markWritten(env.DB, written, NOW);
    for (const k of [sent, failed, written]) await releaseClaim(env.DB, k);
    expect((await rowState(sent))?.state).toBe('sent');
    expect((await rowState(failed))?.state).toBe('failed');
    expect((await rowState(written))?.state).toBe('written');
  });
});

describe('welcomeClaims', () => {
  it('lists every welcomeDayAfter row, whatever its state, and no other stage', async () => {
    await env.DB.prepare('DELETE FROM stewardship_sends').run();
    await claimSend(env.DB, key({ itemId: 'w1' }), NOW);
    await claimSend(env.DB, key({ itemId: 'w2', cycleKey: '2026-10-01' }), '2026-10-09T18:00:00.000Z');
    await markSent(env.DB, key({ itemId: 'w2', cycleKey: '2026-10-01' }), NOW, 'v1');
    await claimSend(env.DB, key({ itemId: 'w3', stage: 'welcome3Weeks' }), NOW);
    await claimSend(env.DB, key({ itemId: 'w4', stage: 'renewal3Weeks' }), NOW);
    const claims = await welcomeClaims(env.DB);
    expect(claims.sort((a, b) => a.itemId.localeCompare(b.itemId))).toEqual([
      { itemId: 'w1', cycleKey: '2026-11-28', createdAt: NOW },
      { itemId: 'w2', cycleKey: '2026-10-01', createdAt: '2026-10-09T18:00:00.000Z' },
    ]);
  });
});

describe('message id and address fingerprint', () => {
  const sendAt = async (k: SendKey, at: string, delivery: { messageId: string | null; addressHash: string }) => {
    await claimSend(env.DB, k, at);
    await markSent(env.DB, k, at, 'v1', delivery);
  };

  it('markSent stores them, and findSendByMessageId finds the row', async () => {
    const k = key({ itemId: 'm1' });
    await sendAt(k, NOW, { messageId: 'msg-m1', addressHash: 'hash-m1' });
    expect(await findSendByMessageId(env.DB, 'msg-m1')).toMatchObject({ itemId: 'm1', messageId: 'msg-m1', addressHash: 'hash-m1', state: 'sent' });
    expect(await findSendByMessageId(env.DB, 'msg-nobody')).toBeNull();
  });

  it('markSent without them leaves both null', async () => {
    const k = key({ itemId: 'm2' });
    await claimSend(env.DB, k, NOW);
    await markSent(env.DB, k, NOW, 'v1');
    const row = await env.DB.prepare('SELECT message_id, address_hash FROM stewardship_sends WHERE item_id = ?1').bind('m2').first();
    expect(row).toEqual({ message_id: null, address_hash: null });
  });

  it('findRecentSendByAddressHash returns the latest send in the window', async () => {
    const before = '2026-12-01T12:00:00.000Z';
    await sendAt(key({ itemId: 'r-old', stage: 'renewal3Weeks' }), '2026-11-23T11:00:00.000Z', { messageId: null, addressHash: 'hash-r' });
    await sendAt(key({ itemId: 'r-a', stage: 'renewal1Week' }), '2026-11-28T10:00:00.000Z', { messageId: null, addressHash: 'hash-r' });
    await sendAt(key({ itemId: 'r-b', stage: 'renewalDayOf' }), '2026-11-30T10:00:00.000Z', { messageId: null, addressHash: 'hash-r' });
    const failed = key({ itemId: 'r-failed', stage: 'lapsed' });
    await claimSend(env.DB, failed, '2026-12-01T11:00:00.000Z');
    await markFailed(env.DB, failed, 'boom');
    expect((await findRecentSendByAddressHash(env.DB, 'hash-r', before, 7))?.itemId).toBe('r-b');
    expect(await findRecentSendByAddressHash(env.DB, 'hash-r', '2026-11-22T00:00:00.000Z', 7)).toBeNull();
    expect((await findRecentSendByAddressHash(env.DB, 'hash-r', '2026-11-30T09:30:00.000Z', 1))?.itemId).toBe('r-b');
    expect(await findRecentSendByAddressHash(env.DB, 'hash-other', before, 7)).toBeNull();
  });
});
