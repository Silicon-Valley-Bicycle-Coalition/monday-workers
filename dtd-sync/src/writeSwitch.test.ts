import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { dryRunDb } from './writeSwitch';
import { DEFAULT_PII_KEYS, type SkipContext } from './flags';
import { setReviewSweep } from './db/state';

const ctx: SkipContext = {
  worker: 'dtd-sync', environment: 'sandbox', mode: 'off', logLevel: 'normal', deliveryId: 'test', piiKeys: DEFAULT_PII_KEYS,
};

let logs: string[];
beforeEach(() => {
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
});
afterEach(() => vi.restoreAllMocks());

describe('dryRunDb', () => {
  it('passes SELECT statements through to the real database', async () => {
    await setReviewSweep(env.DB, '2026-11-01T00:00:00.000Z');
    const db = dryRunDb(env.DB, ctx);
    const row = await db.prepare('  select value from sync_state where key = ?').bind('pairing-review-sweep').first<{ value: string }>();
    expect(row?.value).toBe('2026-11-01T00:00:00.000Z');
    expect(logs).toEqual([]);
  });

  it('logs and drops a write, resolving an empty success result', async () => {
    const db = dryRunDb(env.DB, ctx);
    const result = await db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').bind('dry', 'x').run();
    expect(result.success).toBe(true);
    expect(result.results).toEqual([]);
    expect(await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'dry'").first()).toBeNull();
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ writeSwitch: 'skipped', sink: 'D1', operation: 'INSERT', args: 2 });
  });

  it('drops UPDATE and DELETE through all()/first() too', async () => {
    const db = dryRunDb(env.DB, ctx);
    expect((await db.prepare('UPDATE sync_state SET value = ?').bind('y').all()).results).toEqual([]);
    expect(await db.prepare('DELETE FROM sync_state').first()).toBeNull();
    expect(logs.map((l) => JSON.parse(l).operation)).toEqual(['UPDATE', 'DELETE']);
  });

  it('batch drops writes, runs reads, and returns one result per statement', async () => {
    await setReviewSweep(env.DB, 'seen');
    const db = dryRunDb(env.DB, ctx);
    const results = await db.batch([
      db.prepare('INSERT INTO sync_state (key, value) VALUES (?, ?)').bind('b', '1'),
      db.prepare('SELECT value FROM sync_state WHERE key = ?').bind('pairing-review-sweep'),
    ]);
    expect(results).toHaveLength(2);
    expect(results[0]!.results).toEqual([]);
    expect(results[1]!.results).toEqual([{ value: 'seen' }]);
    expect(await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'b'").first()).toBeNull();
    expect(logs).toHaveLength(1);
  });

  it('exec is logged and not executed', async () => {
    const db = dryRunDb(env.DB, ctx);
    const result = await db.exec("INSERT INTO sync_state (key, value) VALUES ('ex', '1')");
    expect(result).toEqual({ count: 0, duration: 0 });
    expect(await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'ex'").first()).toBeNull();
    expect(JSON.parse(logs[0]!)).toMatchObject({ sink: 'D1', operation: 'exec' });
  });

  it('withSession returns a session that also drops writes', async () => {
    const session = dryRunDb(env.DB, ctx).withSession();
    await session.prepare("INSERT INTO sync_state (key, value) VALUES ('ws', '1')").run();
    expect(await env.DB.prepare("SELECT value FROM sync_state WHERE key = 'ws'").first()).toBeNull();
    expect(JSON.parse(logs[0]!)).toMatchObject({ sink: 'D1', operation: 'INSERT' });
  });
});
