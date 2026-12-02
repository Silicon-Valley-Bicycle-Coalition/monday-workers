import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { getPush, recordPush, recordPushFailure, recordExports, confirmExport, getExport, unconfirmedSince } from './pushes';

beforeEach(async () => { await env.DB.prepare('DELETE FROM pushes').run(); });

describe('pushes', () => {
  it('returns null for an unknown item', async () => {
    expect(await getPush(env.DB, 'm-1')).toBeNull();
  });
  it('recordPush stores a sent row', async () => {
    await recordPush(env.DB, 'm-1', 'd-1', '2026-03-01T00:00:00Z');
    expect(await getPush(env.DB, 'm-1')).toEqual({
      mondayItemId: 'm-1', dtdIdentifier: 'd-1', state: 'sent', attempts: 1, lastError: null, sentAt: '2026-03-01T00:00:00Z',
    });
  });
  it('recordPushFailure increments attempts and redacts emails', async () => {
    await recordPushFailure(env.DB, 'm-1', 'd-1', 'bad donor ada@example.org rejected; cc bob.x+y@mail.example.org');
    let row = await getPush(env.DB, 'm-1');
    expect(row).toMatchObject({ state: 'failed', attempts: 1, sentAt: null });
    expect(row?.lastError).toBe('bad donor [email] rejected; cc [email]');
    await recordPushFailure(env.DB, 'm-1', 'd-1', 'timeout');
    row = await getPush(env.DB, 'm-1');
    expect(row).toMatchObject({ state: 'failed', attempts: 2, lastError: 'timeout' });
  });
  it('recordPush after a failure flips state to sent, clears the error, and counts the attempt', async () => {
    await recordPushFailure(env.DB, 'm-1', 'd-1', 'timeout');
    await recordPush(env.DB, 'm-1', 'd-1', '2026-03-02T00:00:00Z');
    expect(await getPush(env.DB, 'm-1')).toEqual({
      mondayItemId: 'm-1', dtdIdentifier: 'd-1', state: 'sent', attempts: 2, lastError: null, sentAt: '2026-03-02T00:00:00Z',
    });
  });
});

describe('export ledger', () => {
  it('recordExports twice keeps firstExportedAt and bumps lastExportedAt', async () => {
    await recordExports(env.DB, [{ mondayItemId: 'm-1', giftDate: '2026-11-20' }], '2026-12-01T00:00:00Z');
    await recordExports(env.DB, [{ mondayItemId: 'm-1', giftDate: '2026-11-20' }], '2026-12-08T00:00:00Z');
    expect(await getExport(env.DB, 'm-1')).toEqual({
      mondayItemId: 'm-1', firstExportedAt: '2026-12-01T00:00:00Z', lastExportedAt: '2026-12-08T00:00:00Z',
      confirmedAt: null, giftDate: '2026-11-20',
    });
  });
  it('getExport returns null for an unknown item', async () => {
    expect(await getExport(env.DB, 'nope')).toBeNull();
  });
  it('confirmExport returns true once, then false', async () => {
    await recordExports(env.DB, [{ mondayItemId: 'm-1', giftDate: '2026-11-20' }], '2026-12-01T00:00:00Z');
    expect(await confirmExport(env.DB, 'm-1', '2026-12-02T00:00:00Z')).toBe(true);
    expect(await confirmExport(env.DB, 'm-1', '2026-12-03T00:00:00Z')).toBe(false);
    expect((await getExport(env.DB, 'm-1'))?.confirmedAt).toBe('2026-12-02T00:00:00Z');
  });
  it('confirmExport returns false for an item that was never exported', async () => {
    expect(await confirmExport(env.DB, 'nope', '2026-12-02T00:00:00Z')).toBe(false);
  });
  it('unconfirmedSince excludes confirmed and gifts older than the floor', async () => {
    await recordExports(env.DB, [
      { mondayItemId: 'old', giftDate: '2026-01-05' },
      { mondayItemId: 'done', giftDate: '2026-11-10' },
      { mondayItemId: 'open-b', giftDate: '2026-11-20' },
      { mondayItemId: 'open-a', giftDate: '2026-11-15' },
    ], '2026-12-01T00:00:00Z');
    await confirmExport(env.DB, 'done', '2026-12-02T00:00:00Z');
    const rows = await unconfirmedSince(env.DB, '2026-11-01');
    expect(rows.map((r) => r.mondayItemId)).toEqual(['open-a', 'open-b']);
  });
  it('exporting an item with an API-era failed row sets firstExportedAt and lists it as unconfirmed', async () => {
    await recordPushFailure(env.DB, 'm-1', 'd-1', 'timeout');
    expect(await unconfirmedSince(env.DB, '2026-01-01')).toEqual([]);
    await recordExports(env.DB, [{ mondayItemId: 'm-1', giftDate: '2026-11-20' }], '2026-12-01T00:00:00Z');
    expect(await getExport(env.DB, 'm-1')).toMatchObject({ firstExportedAt: '2026-12-01T00:00:00Z', lastExportedAt: '2026-12-01T00:00:00Z' });
    expect((await unconfirmedSince(env.DB, '2026-01-01')).map((r) => r.mondayItemId)).toEqual(['m-1']);
  });
  it("an existing 'sent' row from the API era migrates as confirmed", async () => {
    const migrations = env.TEST_MIGRATIONS as { name: string; queries: string[] }[];
    const m = migrations.find((x) => x.name.startsWith('0005'));
    const backfill = m?.queries.find((q) => /UPDATE\s+pushes/i.test(q));
    expect(backfill).toBeDefined();
    await recordPush(env.DB, 'm-sent', 'd-1', '2026-03-01T00:00:00Z');
    await recordPushFailure(env.DB, 'm-failed', 'd-2', 'timeout');
    // Reset the columns 0005 added, then re-run its backfill over a 0001-shape row.
    await env.DB.prepare("UPDATE pushes SET confirmed_at = NULL, first_exported_at = '', last_exported_at = ''").run();
    await env.DB.prepare(backfill as string).run();
    expect(await getExport(env.DB, 'm-sent')).toMatchObject({
      confirmedAt: '2026-03-01T00:00:00Z', firstExportedAt: '2026-03-01T00:00:00Z', lastExportedAt: '2026-03-01T00:00:00Z',
    });
    expect((await getExport(env.DB, 'm-failed'))?.confirmedAt).toBeNull();
  });
});
