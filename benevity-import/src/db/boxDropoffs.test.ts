import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { D1DropoffStore } from './boxDropoffs';
import { applyMigrations } from '../../test/apply-migrations';

describe('D1DropoffStore', () => {
  beforeEach(async () => {
    await applyMigrations(env.DB);
  });

  it('record creates once and returns created=false on repeat', async () => {
    const store = new D1DropoffStore(env.DB);
    const first = await store.record('f1', 'v1', '2026-12-10T00:00:00Z');
    expect(first.created).toBe(true);
    expect(first.row).toMatchObject({
      boxFileId: 'f1',
      boxVersionId: 'v1',
      status: 'received',
      mondayItemId: null,
      mondayAssetId: null,
      workbooks: '[]',
      receivedAt: '2026-12-10T00:00:00Z',
      reason: null,
    });

    const again = await store.record('f1', 'v1', '2026-12-10T05:00:00Z');
    expect(again.created).toBe(false);
    expect(again.row.id).toBe(first.row.id);
    expect(again.row.receivedAt).toBe('2026-12-10T00:00:00Z');
  });

  it('a new version of the same file is a new row', async () => {
    const store = new D1DropoffStore(env.DB);
    const v1 = await store.record('f1', 'v1', '2026-12-10T00:00:00Z');
    const v2 = await store.record('f1', 'v2', '2026-12-10T01:00:00Z');
    expect(v2.created).toBe(true);
    expect(v2.row.id).not.toBe(v1.row.id);
    expect(await store.get('f1', 'v2')).toMatchObject({ id: v2.row.id });
    expect(await store.get('f1', 'v3')).toBeNull();
  });

  it('update persists status, ids and workbooks', async () => {
    const store = new D1DropoffStore(env.DB);
    const { row } = await store.record('f1', 'v1', '2026-12-10T00:00:00Z');
    const workbooks = JSON.stringify([{ disbursementId: 'D1', outcome: 'written' }]);
    await store.update(row.id, { status: 'attached', mondayItemId: 'item-1', mondayAssetId: 'asset-1', workbooks });
    expect(await store.get('f1', 'v1')).toMatchObject({
      status: 'attached',
      mondayItemId: 'item-1',
      mondayAssetId: 'asset-1',
      workbooks,
      reason: null,
    });

    await store.update(row.id, { status: 'kept', reason: 'header error' });
    expect(await store.get('f1', 'v1')).toMatchObject({
      status: 'kept',
      reason: 'header error',
      mondayItemId: 'item-1',
      workbooks,
    });
  });

  it('hasUnfiledDisbursement finds a disbursement another drop-off left pending, never the row itself', async () => {
    const store = new D1DropoffStore(env.DB);
    const a = await store.record('f1', 'v1', '2026-12-10T00:00:00Z');
    const b = await store.record('f1', 'v2', '2026-12-10T01:00:00Z');
    await store.update(a.row.id, {
      status: 'error',
      workbooks: JSON.stringify([
        { blockIndex: 0, disbursementId: 'D1', outcome: 'pending' },
        { blockIndex: 1, disbursementId: 'D2', outcome: 'written' },
      ]),
    });

    expect(await store.hasUnfiledDisbursement('D1', b.row.id)).toBe(true);
    expect(await store.hasUnfiledDisbursement('D2', b.row.id)).toBe(false); // filed
    expect(await store.hasUnfiledDisbursement('D3', b.row.id)).toBe(false); // unknown
    expect(await store.hasUnfiledDisbursement('D1', a.row.id)).toBe(false); // only itself
  });

  it('hasUnfiledDisbursement is false once any drop-off has filed the disbursement', async () => {
    const store = new D1DropoffStore(env.DB);
    const a = await store.record('f1', 'v1', '2026-12-10T00:00:00Z');
    const b = await store.record('f1', 'v2', '2026-12-10T01:00:00Z');
    const c = await store.record('f1', 'v3', '2026-12-10T02:00:00Z');
    await store.update(a.row.id, { status: 'error', workbooks: JSON.stringify([{ blockIndex: 0, disbursementId: 'D1', outcome: 'pending' }]) });
    await store.update(b.row.id, { status: 'done', workbooks: JSON.stringify([{ blockIndex: 0, disbursementId: 'D1', outcome: 'written' }]) });

    expect(await store.hasUnfiledDisbursement('D1', c.row.id)).toBe(false);

    await store.update(b.row.id, { workbooks: JSON.stringify([{ blockIndex: 0, disbursementId: 'D1', outcome: 'exists' }]) });
    expect(await store.hasUnfiledDisbursement('D1', c.row.id)).toBe(false);
  });
});
