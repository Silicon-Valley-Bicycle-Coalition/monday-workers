import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import {
  readSendsSince, readBouncesFor, readUnsubscribesSince, readResultItems, saveResultItem,
} from './emailResults';

const SINCE = '2026-11-01T00:00:00.000Z';

const send = (itemId: string, state: string, sentAt: string | null, stage = 'welcomeDayAfter', renewedAt: string | null = null) =>
  env.DB.prepare(`INSERT INTO stewardship_sends (item_id, stage, cycle_key, state, created_at, sent_at, renewed_at)
                  VALUES (?1, ?2, '2026-10-30', ?3, '2026-10-30T00:00:00.000Z', ?4, ?5)`)
    .bind(itemId, stage, state, sentAt, renewedAt).run();
const bounce = (eventId: string, itemId: string, kind: string, stage = 'welcomeDayAfter') =>
  env.DB.prepare(`INSERT INTO stewardship_bounces (event_id, item_id, stage, cycle_key, address_hash, kind, bounced_at)
                  VALUES (?1, ?2, ?3, '2026-10-30', 'h', ?4, '2026-11-05T00:00:00.000Z')`)
    .bind(eventId, itemId, stage, kind).run();

describe('readSendsSince', () => {
  it('returns sent and written rows at or after since, skipping pending, failed and older ones', async () => {
    await send('rs-sent', 'sent', '2026-11-02T00:00:00.000Z');
    await send('rs-written', 'written', SINCE, 'renewal1Week', '2026-11-09T00:00:00.000Z');
    await send('rs-pending', 'pending', null);
    await send('rs-failed', 'failed', null);
    await send('rs-old', 'sent', '2026-10-31T23:59:59.000Z');
    const rows = (await readSendsSince(env.DB, SINCE)).filter((r) => r.itemId.startsWith('rs-'));
    expect(rows.map((r) => r.itemId).sort()).toEqual(['rs-sent', 'rs-written']);
    expect(rows.find((r) => r.itemId === 'rs-written')).toEqual({
      itemId: 'rs-written', stage: 'renewal1Week', cycleKey: '2026-10-30', sentAt: SINCE, renewedAt: '2026-11-09T00:00:00.000Z',
    });
    expect(rows.find((r) => r.itemId === 'rs-sent')?.renewedAt).toBeNull();
  });
});

describe('readBouncesFor', () => {
  it('returns only bounces joined to an accepted send at or after since', async () => {
    await send('rb-in', 'sent', '2026-11-03T00:00:00.000Z');
    await send('rb-old', 'sent', '2026-10-01T00:00:00.000Z');
    await send('rb-failed', 'failed', null);
    await bounce('rb-e1', 'rb-in', 'hard');
    await bounce('rb-e2', 'rb-old', 'soft');
    await bounce('rb-e3', 'rb-failed', 'complaint');
    await bounce('rb-e4', 'rb-nosend', 'hard');
    await bounce('rb-e5', 'rb-in', 'soft', 'renewalDayOf'); // different stage: no matching send
    const rows = (await readBouncesFor(env.DB, SINCE)).filter((r) => r.itemId.startsWith('rb-'));
    expect(rows).toEqual([{ itemId: 'rb-in', stage: 'welcomeDayAfter', cycleKey: '2026-10-30', kind: 'hard' }]);
  });
});

describe('readUnsubscribesSince', () => {
  it('skips rows with no stage and rows before since', async () => {
    const ins = (itemId: string, stage: string | null, at: string) =>
      env.DB.prepare(`INSERT INTO stewardship_unsubscribes (item_id, stage, requested_at) VALUES (?1, ?2, ?3)`)
        .bind(itemId, stage, at).run();
    await ins('ru-stage', 'lapsed', '2026-11-10T00:00:00.000Z');
    await ins('ru-null', null, '2026-11-10T00:00:00.000Z');
    await ins('ru-old', 'lapsed', '2026-10-10T00:00:00.000Z');
    const rows = (await readUnsubscribesSince(env.DB, SINCE)).filter((r) => r.itemId.startsWith('ru-'));
    expect(rows).toEqual([{ itemId: 'ru-stage', stage: 'lapsed', requestedAt: '2026-11-10T00:00:00.000Z' }]);
  });
});

describe('result items', () => {
  it('maps `${stage}|${month}` to the item id, and a second save replaces the first', async () => {
    await saveResultItem(env.DB, 'lapsed', '2026-11', 'item-a', '2026-12-01T00:00:00.000Z');
    await saveResultItem(env.DB, 'lapsed', '2026-12', 'item-c', '2026-12-01T00:00:00.000Z');
    await saveResultItem(env.DB, 'lapsed', '2026-11', 'item-b', '2026-12-02T00:00:00.000Z');
    const map = await readResultItems(env.DB);
    expect(map.get('lapsed|2026-11')).toBe('item-b');
    expect(map.get('lapsed|2026-12')).toBe('item-c');
  });
});
