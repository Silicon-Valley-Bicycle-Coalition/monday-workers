import { describe, it, expect, vi, afterEach } from 'vitest';
import { createApp, secretsMatch, type AppDeps } from './route';
import type { MondayClient } from '../monday/client';
import type { UploadStore } from '../db/uploads';
import type { DisbursementStore } from '../db/disbursements';
import type { RowStore } from '../db/rows';
import type { BenevityImportConfig } from '../types';
import type { DropoffStore, DropoffRow, DropoffStatus } from '../db/boxDropoffs';

const SECRET = 'test-secret';

function fakeConfig(): BenevityImportConfig {
  return {
    box: null,
    monday: { apiUrl: '', boards: { donations: 1, organizations: 1, people: 1, affiliations: 1, benevityUploads: 777 } },
    benevityImport: {
      minDisbursementDate: '2026-01-01',
      donationsColumns: {} as never,
      organizationsNameColumn: 'name',
      peopleColumns: {} as never,
      affiliationsColumns: {} as never,
      affiliationsCurrentLabel: 'Current',
      uploadsBoard: {
        fileColumn: 'file_col',
        uploadsGroupId: 'topics',
        worklistGroupId: 'review',
        worklistColumns: { reason: 'reason_c', name: 'name_c', email: 'email_c', company: 'company_c', amount: 'amount_c', date: 'date_c' },
      },
      organizationAliases: {},
      rawRowRetentionDays: 90,
      unresolvedRowRetentionDays: 365,
    },
  };
}

const BOX_KEY = 'box-primary-key';

function fakeDropoffStore(existing: DropoffRow | null = null): DropoffStore {
  return {
    record: vi.fn().mockImplementation((boxFileId: string, boxVersionId: string, receivedAt: string) =>
      Promise.resolve(
        existing !== null
          ? { row: existing, created: false }
          : { row: { id: 1, boxFileId, boxVersionId, status: 'received' as DropoffStatus, mondayItemId: null, mondayAssetId: null, workbooks: '[]', receivedAt, reason: null }, created: true }
      )
    ),
    get: vi.fn().mockResolvedValue(existing),
    update: vi.fn().mockResolvedValue(undefined),
    hasUnfiledDisbursement: vi.fn().mockResolvedValue(false),
  };
}

function gateFor(mode: 'on' | 'hold' | 'off' | 'unknown') {
  return { worker: 'benevity-import', environment: 'sandbox', mode, logLevel: 'normal', piiKeys: ['name', 'email'] } as const;
}

const UPLOAD_EVENT = { event: { pulseId: 1, boardId: 777, columnId: 'file_col', value: { files: [{ assetId: 'a1' }] } } };

function fakeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  const uploadStore: UploadStore = {
    createUpload: vi.fn().mockResolvedValue({ id: 1, mondayAssetId: 'a1', uploadedAt: 'now', status: 'parsing', blockCount: 0 }),
    getUploadByAssetId: vi.fn().mockResolvedValue(null),
    markParsed: vi.fn(),
    markError: vi.fn(),
  };
  const disbursementStore: DisbursementStore = {
    findOrCreate: vi
      .fn()
      .mockImplementation((input) => Promise.resolve({ disbursement: { id: 10, worklistItemId: null, ...input }, created: true })),
    getDisbursement: vi.fn(),
    getByWorklistItemId: vi.fn().mockResolvedValue(null),
    findByDisbursementId: vi.fn().mockResolvedValue(null),
    claimWorklistItemId: vi.fn().mockImplementation((_id: number, itemId: string) => Promise.resolve(itemId)),
  };
  const rowStore: RowStore = {
    upsertRows: vi.fn(),
    getRow: vi.fn(),
    getRowByWorklistItemId: vi.fn().mockResolvedValue(null),
    requeueRow: vi.fn().mockResolvedValue({ requeued: [], purged: 0 }),
    requeueDisbursementRows: vi.fn().mockResolvedValue({ requeued: [], purged: 0 }),
    updateStatus: vi.fn(),
    purgeWrittenRawRows: vi.fn(),
    purgeUnresolvedRawRows: vi.fn(),
    listDeadLetteredWithoutWorklistItem: vi.fn(),
  };
  const mondayClient: MondayClient = {
    findItemsByColumnValue: vi.fn().mockResolvedValue([]),
    findItemsByName: vi.fn().mockResolvedValue([]),
    getLinkedItemIds: vi.fn().mockResolvedValue([]),
    findItemsLinkedTo: vi.fn().mockResolvedValue([]),
    getStatusLabels: vi.fn().mockResolvedValue(new Map()),
    createItem: vi.fn().mockResolvedValue({ id: '1', name: 'x' }),
    changeColumnValues: vi.fn(),
    archiveItem: vi.fn().mockResolvedValue(undefined),
    fetchAsset: vi.fn().mockResolvedValue({ id: 'a1', name: 'report.csv', publicUrl: 'https://files.monday.com/a1' }),
    fetchItemAssets: vi.fn().mockResolvedValue({ boardId: '777', assetIds: ['a1', 'a2'] }),
    fetchItemStatus: vi.fn(),
    findItemsContainingText: vi.fn().mockResolvedValue([]),
    addFileToColumn: vi.fn(),
  };
  return {
    mondayClient,
    uploadStore,
    disbursementStore,
    rowStore,
    config: fakeConfig(),
    queue: { sendBatch: vi.fn().mockResolvedValue(undefined) },
    dropoffStore: fakeDropoffStore(),
    boxWebhookKeys: { primary: BOX_KEY },
    webhookSecret: SECRET,
    now: () => '2026-09-15T00:00:00Z',
    gate: async () => gateFor('on'),
    ...overrides,
  };
}

function post(app: ReturnType<typeof createApp>, body: unknown, secret: string | null = SECRET) {
  const url = secret === null ? '/webhooks/monday/benevity-upload' : `/webhooks/monday/benevity-upload?secret=${secret}`;
  return app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

describe('webhook route', () => {
  it('responds ok on /health', async () => {
    const app = createApp(fakeDeps());
    const res = await app.request('/health');
    expect(res.status).toBe(200);
  });

  it('rejects a request with the wrong secret', async () => {
    const app = createApp(fakeDeps());
    const res = await post(app, { event: {} }, 'wrong');
    expect(res.status).toBe(401);
  });

  it('rejects every request when no secret is configured', async () => {
    const app = createApp(fakeDeps({ webhookSecret: undefined }));
    const res = await post(app, { event: {} });
    expect(res.status).toBe(401);
  });

  it('rejects every request, including an empty ?secret=, when the configured secret is empty', async () => {
    const deps = fakeDeps({ webhookSecret: '' });
    const app = createApp(deps);
    expect((await post(app, { challenge: 'x' }, '')).status).toBe(401);
    expect((await post(app, { challenge: 'x' }, null)).status).toBe(401);
    const retry = await app.request('/webhooks/monday/benevity-retry?secret=', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ challenge: 'x' }),
    });
    expect(retry.status).toBe(401);
  });

  it('echoes the Monday subscribe handshake challenge', async () => {
    const app = createApp(fakeDeps());
    const res = await post(app, { challenge: 'abc123' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc123' });
  });

  it('ignores a column-change event for a column other than the configured file column', async () => {
    const deps = fakeDeps();
    const app = createApp(deps);
    const res = await post(app, {
      event: { pulseId: 1, boardId: 777, columnId: 'some_other_column', value: { files: [{ assetId: 'a1' }] } },
    });
    expect(res.status).toBe(200);
    expect(deps.mondayClient.fetchAsset).not.toHaveBeenCalled();
  });

  it('records a new upload and enqueues it for the consumer, without fetching or parsing the file', async () => {
    const deps = fakeDeps();
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(200);
    expect(deps.uploadStore.createUpload).toHaveBeenCalledWith('a1', '2026-09-15T00:00:00Z');
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a1' }]);
    expect(deps.mondayClient.fetchAsset).not.toHaveBeenCalled();
    expect(deps.rowStore.upsertRows).not.toHaveBeenCalled();
  });

  it('enqueues every asset of a multi-file change in one sendBatch call', async () => {
    const deps = fakeDeps();
    await post(createApp(deps), { event: { pulseId: 1, boardId: 777, columnId: 'file_col', value: { files: [{ assetId: 'a1' }, { assetId: 'a2' }] } } });
    expect(deps.queue.sendBatch).toHaveBeenCalledTimes(1);
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a1' }, { assetId: 'a2' }]);
  });

  it('asks Monday about the file column the event named', async () => {
    const deps = fakeDeps();
    await post(createApp(deps), UPLOAD_EVENT);
    expect(deps.mondayClient.fetchItemAssets).toHaveBeenCalledWith('1', 'file_col');
  });

  it('refuses an event from a board other than the Uploads board, without calling Monday', async () => {
    const deps = fakeDeps();
    const res = await post(createApp(deps), { event: { ...UPLOAD_EVENT.event, boardId: 999 } });
    expect(res.status).toBe(200);
    expect(deps.mondayClient.fetchItemAssets).not.toHaveBeenCalled();
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('refuses when Monday says the item is on another board or does not exist', async () => {
    for (const found of [{ boardId: '999', assetIds: ['a1'] }, null]) {
      const deps = fakeDeps();
      (deps.mondayClient.fetchItemAssets as ReturnType<typeof vi.fn>).mockResolvedValue(found);
      await post(createApp(deps), UPLOAD_EVENT);
      expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
      expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    }
  });

  it('drops an asset id that is not attached to the item and enqueues the rest', async () => {
    const deps = fakeDeps();
    (deps.mondayClient.fetchItemAssets as ReturnType<typeof vi.fn>).mockResolvedValue({ boardId: '777', assetIds: ['a2'] });
    await post(createApp(deps), { event: { ...UPLOAD_EVENT.event, value: { files: [{ assetId: 'a1' }, { assetId: 'a2' }] } } });
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a2' }]);
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalledWith('a1', expect.anything());
  });

  it('answers 500 so Monday redelivers when the item lookup fails', async () => {
    const deps = fakeDeps();
    (deps.mondayClient.fetchItemAssets as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday API: HTTP 500'));
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(500);
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('is a no-op for an asset already ingested', async () => {
    const deps = fakeDeps({ uploadStore: { ...fakeDeps().uploadStore, getUploadByAssetId: vi.fn().mockResolvedValue({ id: 1, mondayAssetId: 'a1', uploadedAt: 'x', status: 'parsed', blockCount: 1 }) } });
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(200);
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it.each(['parsing', 'error'] as const)('re-enqueues an asset recorded at "%s" without recording it twice', async (status) => {
    // 'parsing': a prior attempt (or this delivery's own earlier send) never finished; 'error': a
    // prior ingest failed. Either way the consumer resumes it.
    const deps = fakeDeps({
      uploadStore: {
        ...fakeDeps().uploadStore,
        getUploadByAssetId: vi.fn().mockResolvedValue({ id: 1, mondayAssetId: 'a1', uploadedAt: 'x', status, blockCount: 0 }),
      },
    });
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(200);
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a1' }]);
  });

  it('returns 500 so Monday redelivers when recording or enqueueing the upload fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps = fakeDeps({ queue: { sendBatch: vi.fn().mockRejectedValue(new Error('queue down')) } });
    expect((await post(createApp(deps), UPLOAD_EVENT)).status).toBe(500);
    err.mockRestore();
  });
});

describe('retry webhook (#34)', () => {
  const RETRY = { column: 'retry_col', labels: { needsReview: 'Needs review', retry: 'Retry', queued: 'Queued', done: 'Done' } };

  function retryDeps(overrides: Partial<AppDeps> = {}): AppDeps {
    const deps = fakeDeps(overrides);
    deps.config.benevityImport.uploadsBoard.retry = RETRY;
    (deps.mondayClient.fetchItemStatus as ReturnType<typeof vi.fn>).mockResolvedValue({ boardId: '777', label: 'Retry' });
    return deps;
  }

  function postRetry(app: ReturnType<typeof createApp>, body: unknown, secret: string | null = SECRET) {
    const url = secret === null ? '/webhooks/monday/benevity-retry' : `/webhooks/monday/benevity-retry?secret=${secret}`;
    return app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }

  const retryEvent = (itemId: number, label = 'Retry', columnId = 'retry_col') => ({
    event: { pulseId: itemId, columnId, value: { label: { index: 1, text: label } } },
  });

  function rowRecord(status: 'needs-review' | 'written' | 'skipped' | 'ingested') {
    return {
      transactionId: 'TXN001', disbursementId: 10, status, mondayEmployeeItemId: null, mondayMatchItemId: null,
      worklistItemId: '4242', rawRow: '{}', error: 'no match', ingestedAt: 't', writtenAt: null,
    };
  }

  it('rejects a request with the wrong secret, and echoes the subscribe challenge', async () => {
    const app = createApp(retryDeps());
    expect((await postRetry(app, retryEvent(1), 'wrong')).status).toBe(401);
    const res = await postRetry(app, { challenge: 'xyz' });
    expect(await res.json()).toEqual({ challenge: 'xyz' });
  });

  it('ignores every event while no retry column is configured', async () => {
    const deps = fakeDeps();
    const app = createApp(deps);
    const res = await postRetry(app, retryEvent(4242));
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
  });

  it.each([
    ['another label (including the Worker\'s own Queued write)', retryEvent(4242, 'Queued')],
    ['a cleared column', { event: { pulseId: 4242, columnId: 'retry_col', value: null } }],
    ['another column', retryEvent(4242, 'Retry', 'other_col')],
  ])('ignores %s', async (_name, body) => {
    const deps = retryDeps();
    const app = createApp(deps);
    const res = await postRetry(app, body);
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['an item on another board', { boardId: '888', label: 'Retry' }],
    ['an item that does not exist', null],
    ['an item whose Retry column is not at Retry in Monday', { boardId: '777', label: 'Needs review' }],
    ['an item whose Retry column is empty in Monday', { boardId: '777', label: null }],
  ])('refuses a delivery naming %s, and replays nothing', async (_name, found) => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = retryDeps();
    (deps.mondayClient.fetchItemStatus as ReturnType<typeof vi.fn>).mockResolvedValue(found);
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue(rowRecord('needs-review'));
    const res = await postRetry(createApp(deps), retryEvent(4242));
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(deps.mondayClient.fetchItemStatus).toHaveBeenCalledWith('4242', 'retry_col');
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
    expect(deps.rowStore.requeueRow).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('returns 500 so Monday redelivers when the item cannot be checked', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deps = retryDeps();
    (deps.mondayClient.fetchItemStatus as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday API: HTTP 500'));
    expect((await postRetry(createApp(deps), retryEvent(4242))).status).toBe(500);
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
    err.mockRestore();
  });

  it('moves a needs-review row back to ingested, enqueues it, and marks the item Queued', async () => {
    const deps = retryDeps();
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue(rowRecord('needs-review'));
    (deps.rowStore.requeueRow as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: ['TXN001'], purged: 0 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(4242));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'row', enqueued: 1 });
    expect(deps.rowStore.getRowByWorklistItemId).toHaveBeenCalledWith('4242');
    expect(deps.rowStore.requeueRow).toHaveBeenCalledWith('TXN001');
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ transactionId: 'TXN001' }]);
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '4242', { retry_col: { label: 'Queued' } });
  });

  it('does not re-enqueue a row that is already written, and marks its item Done', async () => {
    const deps = retryDeps();
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue(rowRecord('written'));
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(4242));

    expect(await res.json()).toEqual({ ok: true, outcome: 'row already written', enqueued: 0 });
    expect(deps.rowStore.requeueRow).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '4242', { retry_col: { label: 'Done' } });
  });

  it('releases every held-back row of a block-level item', async () => {
    const deps = retryDeps();
    (deps.disbursementStore.getByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 10 });
    (deps.rowStore.requeueDisbursementRows as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: ['TXN001', 'TXN002'], purged: 0 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(5000));

    expect(await res.json()).toEqual({ ok: true, outcome: 'block', enqueued: 2 });
    expect(deps.rowStore.requeueDisbursementRows).toHaveBeenCalledWith(10);
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ transactionId: 'TXN001' }, { transactionId: 'TXN002' }]);
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '5000', { retry_col: { label: 'Queued' } });
  });

  it('does not re-run a row whose raw data was purged, and says why on the item', async () => {
    const deps = retryDeps();
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue({ ...rowRecord('needs-review'), rawRow: '{}' });
    (deps.rowStore.requeueRow as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: [], purged: 1 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(4242));

    expect(await res.json()).toEqual({ ok: true, outcome: 'row purged', enqueued: 0, purged: 1 });
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '4242', {
      reason_c: expect.stringMatching(/deletes a row's Benevity details 365 days after import.*by hand/),
      retry_col: { label: 'Needs review' },
    });
  });

  it('on a block Retry, releases the rows it still can and notes the purged ones on the item', async () => {
    const deps = retryDeps();
    (deps.disbursementStore.getByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 10 });
    (deps.rowStore.requeueDisbursementRows as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: ['TXN001'], purged: 2 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(5000));

    expect(await res.json()).toEqual({ ok: true, outcome: 'block', enqueued: 1 });
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ transactionId: 'TXN001' }]);
    const calls = (deps.mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0]![2]).toMatchObject({ reason_c: expect.stringMatching(/^Can't retry 2 row\(s\) in this block/) });
    expect(calls.at(-1)![2]).toEqual({ retry_col: { label: 'Queued' } });
  });

  it('says so on a block item with nothing left to release', async () => {
    const deps = retryDeps();
    (deps.disbursementStore.getByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 10 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(5000));

    expect(await res.json()).toEqual({ ok: true, outcome: 'nothing to retry', enqueued: 0, purged: 0 });
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '5000', {
      reason_c: expect.stringMatching(/^Nothing to retry/),
      retry_col: { label: 'Needs review' },
    });
  });

  it('enqueues nothing for an item with no D1 record (pre-0003 or hand-made), and says why on it', async () => {
    const deps = retryDeps();
    const app = createApp(deps);
    const res = await postRetry(app, retryEvent(9999));
    expect(await res.json()).toEqual({ ok: true, outcome: 'unknown item', enqueued: 0 });
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).toHaveBeenCalledWith(777, '9999', {
      reason_c: expect.stringMatching(/^Can't retry this item: the Worker has no record/),
      retry_col: { label: 'Needs review' },
    });
  });

  it('marks the item Queued before enqueueing, so the consumer\'s Done/Needs review always lands last', async () => {
    const order: string[] = [];
    const deps = retryDeps({
      queue: { sendBatch: vi.fn().mockImplementation(async () => { order.push('send'); }) },
    });
    (deps.mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push('label'); });
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue(rowRecord('needs-review'));
    (deps.rowStore.requeueRow as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: ['TXN001'], purged: 0 });
    const app = createApp(deps);

    await postRetry(app, retryEvent(4242));

    expect(order).toEqual(['label', 'send']);
  });

  it('returns 500 so Monday redelivers when the enqueue fails', async () => {
    const deps = retryDeps({ queue: { sendBatch: vi.fn().mockRejectedValue(new Error('queue down')) } });
    (deps.rowStore.getRowByWorklistItemId as ReturnType<typeof vi.fn>).mockResolvedValue(rowRecord('needs-review'));
    (deps.rowStore.requeueRow as ReturnType<typeof vi.fn>).mockResolvedValue({ requeued: ['TXN001'], purged: 0 });
    const app = createApp(deps);

    const res = await postRetry(app, retryEvent(4242));

    expect(res.status).toBe(500);
  });
});

describe('secretsMatch', () => {
  it('matches only the exact configured secret, and never an unset or empty one', async () => {
    expect(await secretsMatch('s3cret', 's3cret')).toBe(true);
    expect(await secretsMatch('s3cre', 's3cret')).toBe(false);
    expect(await secretsMatch('s3cretX', 's3cret')).toBe(false);
    expect(await secretsMatch(undefined, 's3cret')).toBe(false);
    expect(await secretsMatch('', '')).toBe(false);
    expect(await secretsMatch('anything', undefined)).toBe(false);
  });
});

// The write switch (src/flags.ts): hold/unknown refuse before any store or Monday call; off stamps
// what the upload route enqueues and answers the retry route with a skip.
describe('write switch', () => {
  const RETRY = { column: 'retry_col', labels: { retry: 'Retry', queued: 'Queued', done: 'Done', needsReview: 'Needs review' } };
  const retryEvent = { event: { pulseId: 4242, columnId: 'retry_col', value: { label: { index: 1, text: 'Retry' } } } };
  const postRetry = (app: ReturnType<typeof createApp>, body: unknown) =>
    app.request(`/webhooks/monday/benevity-retry?secret=${SECRET}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });

  afterEach(() => vi.restoreAllMocks());

  it.each(['hold', 'unknown'] as const)('answers the upload route 503 under %s, before any store or Monday call', async (mode) => {
    const deps = fakeDeps({ gate: async () => gateFor(mode) });
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(503);
    expect(deps.uploadStore.getUploadByAssetId).not.toHaveBeenCalled();
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(deps.mondayClient.fetchAsset).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it.each(['hold', 'unknown'] as const)('answers the retry route 503 under %s, before any store or Monday call', async (mode) => {
    const deps = fakeDeps({ gate: async () => gateFor(mode) });
    deps.config.benevityImport.uploadsBoard.retry = RETRY;
    const res = await postRetry(createApp(deps), retryEvent);
    expect(res.status).toBe(503);
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).not.toHaveBeenCalled();
  });

  it.each(['hold', 'off'] as const)('still echoes the subscribe challenge under %s', async (mode) => {
    const deps = fakeDeps({ gate: async () => gateFor(mode) });
    const app = createApp(deps);
    const upload = await post(app, { challenge: 'xyz' });
    expect(upload.status).toBe(200);
    expect(await upload.json()).toEqual({ challenge: 'xyz' });
    expect(await (await postRetry(app, { challenge: 'abc' })).json()).toEqual({ challenge: 'abc' });
  });

  it('under off records the upload and stamps its message, so the consumer dry-runs it', async () => {
    const deps = fakeDeps({ gate: async () => gateFor('off') });
    const res = await post(createApp(deps), UPLOAD_EVENT);
    expect(res.status).toBe(200);
    expect(deps.uploadStore.createUpload).toHaveBeenCalled();
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a1', writeStamp: 'dropped' }]);
  });

  it('under on stamps nothing', async () => {
    const deps = fakeDeps();
    await post(createApp(deps), UPLOAD_EVENT);
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: 'a1' }]);
  });

  it('under off the retry route logs a skip and returns 200, doing nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const deps = fakeDeps({ gate: async () => gateFor('off') });
    deps.config.benevityImport.uploadsBoard.retry = RETRY;
    const res = await postRetry(createApp(deps), retryEvent);
    expect(res.status).toBe(200);
    expect(deps.rowStore.getRowByWorklistItemId).not.toHaveBeenCalled();
    expect(deps.rowStore.requeueRow).not.toHaveBeenCalled();
    expect(deps.rowStore.requeueDisbursementRows).not.toHaveBeenCalled();
    expect(deps.mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
    const lines = (log.mock.calls as unknown[][]).map((c) => JSON.parse(String(c[0])) as Record<string, unknown>).filter((l) => l.writeSwitch === 'skipped');
    expect(lines).toHaveLength(1);
    log.mockRestore();
  });
});

describe('webhook route — app JWT (src/mondayJwt.ts)', () => {
  const RETRY_URL = `/webhooks/monday/benevity-retry?secret=${SECRET}`;
  const send = (app: ReturnType<typeof createApp>, url: string, body: unknown, authorization?: string) => app.request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
    body: JSON.stringify(body),
  });

  it('rejects upload and retry deliveries with no JWT once one is required', async () => {
    const deps = fakeDeps({ jwtPolicy: { signingSecret: 'sign', accountId: '1', required: true } });
    const app = createApp(deps);
    expect((await post(app, UPLOAD_EVENT)).status).toBe(401);
    expect((await send(app, RETRY_URL, { event: { pulseId: 1 } })).status).toBe(401);
    expect(deps.uploadStore.createUpload).not.toHaveBeenCalled();
  });

  it('rejects a JWT that does not verify even while a missing one is still tolerated', async () => {
    const app = createApp(fakeDeps({ jwtPolicy: { signingSecret: 'sign', accountId: '1' } }));
    expect((await send(app, RETRY_URL, { event: { pulseId: 1 } }, 'aaa.bbb.ccc')).status).toBe(401);
  });

  it('still answers the subscription handshake', async () => {
    const app = createApp(fakeDeps({ jwtPolicy: { signingSecret: 'sign', accountId: '1', required: true } }));
    const res = await post(app, { challenge: 'abc123' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc123' });
  });
});

describe('Box drop-off webhook route', () => {
  const URL = '/webhooks/box/benevity-dropoff';
  const FOLDER = '555';
  const boxConfig = { folderId: FOLDER, platformLabel: 'Benevity', apiUrl: '', uploadUrl: '', tokenUrl: '' };
  const withBox = (): BenevityImportConfig => ({ ...fakeConfig(), box: boxConfig });
  const payload = (over: Record<string, unknown> = {}) => ({
    trigger: 'FILE.UPLOADED',
    source: { id: 'f1', name: 'DonationReport.csv', type: 'file', file_version: { id: 'v1' }, parent: { id: FOLDER } },
    ...over,
  });

  async function sign(body: string, timestamp: string, key = BOX_KEY): Promise<string> {
    const enc = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(body + timestamp)));
    let bin = '';
    for (const b of mac) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  async function deliver(app: ReturnType<typeof createApp>, body: unknown, opts: { signed?: boolean; raw?: string } = {}) {
    const text = opts.raw ?? JSON.stringify(body);
    const timestamp = new Date().toISOString();
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (opts.signed !== false) {
      headers['box-delivery-timestamp'] = timestamp;
      headers['box-signature-primary'] = await sign(text, timestamp);
    }
    return app.request(URL, { method: 'POST', headers, body: text });
  }

  const doneRow = (status: DropoffStatus): DropoffRow => ({
    id: 1, boxFileId: 'f1', boxVersionId: 'v1', status, mondayItemId: null, mondayAssetId: null, workbooks: '[]', receivedAt: 't', reason: null,
  });

  it('refuses an unsigned delivery with 401', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload(), { signed: false });
    expect(res.status).toBe(401);
    expect(deps.dropoffStore.record).not.toHaveBeenCalled();
  });

  it('refuses a delivery signed with the wrong key with 401', async () => {
    const deps = fakeDeps({ config: withBox(), boxWebhookKeys: { primary: 'other' } });
    expect((await deliver(createApp(deps), payload())).status).toBe(401);
  });

  it('answers 400 for malformed JSON after a valid signature', async () => {
    const deps = fakeDeps({ config: withBox() });
    expect((await deliver(createApp(deps), null, { raw: '{nope' })).status).toBe(400);
  });

  it('ignores FILE.UPLOADED in a subfolder (source.parent.id differs from folderId) with 200 and no enqueue', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload({ source: { id: 'f1', name: 'a.csv', type: 'file', file_version: { id: 'v1' }, parent: { id: '999' } } }));
    expect(res.status).toBe(200);
    expect(deps.dropoffStore.record).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('ignores a different trigger with 200 and no enqueue', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload({ trigger: 'FILE.TRASHED' }));
    expect(res.status).toBe(200);
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('ignores a non-.csv name with 200 and no enqueue', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload({ source: { id: 'f1', name: 'notes.xlsx', type: 'file', file_version: { id: 'v1' }, parent: { id: FOLDER } } }));
    expect(res.status).toBe(200);
    expect(deps.dropoffStore.record).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('accepts "DonationReport.CSV" (case-insensitive extension)', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload({ source: { id: 'f1', name: 'DonationReport.CSV', type: 'file', file_version: { id: 'v1' }, parent: { id: FOLDER } } }));
    expect(res.status).toBe(200);
    expect(deps.queue.sendBatch).toHaveBeenCalledTimes(1);
  });

  it('records and enqueues {boxFileId, boxVersionId} once', async () => {
    const deps = fakeDeps({ config: withBox() });
    const res = await deliver(createApp(deps), payload());
    expect(res.status).toBe(200);
    expect(deps.dropoffStore.record).toHaveBeenCalledWith('f1', 'v1', '2026-09-15T00:00:00Z');
    expect(deps.queue.sendBatch).toHaveBeenCalledTimes(1);
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ boxFileId: 'f1', boxVersionId: 'v1' }]);
  });

  it.each(['done', 'ignored', 'kept', 'error'] as const)('enqueues nothing on a redelivery of a %s drop-off', async (status) => {
    const deps = fakeDeps({ config: withBox(), dropoffStore: fakeDropoffStore(doneRow(status)) });
    const res = await deliver(createApp(deps), payload());
    expect(res.status).toBe(200);
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it.each(['received', 'attached', 'filed'] as const)('re-enqueues a redelivery of a %s drop-off', async (status) => {
    const deps = fakeDeps({ config: withBox(), dropoffStore: fakeDropoffStore(doneRow(status)) });
    expect((await deliver(createApp(deps), payload())).status).toBe(200);
    expect(deps.queue.sendBatch).toHaveBeenCalledTimes(1);
  });

  it('stamps writeStamp "dropped" under off', async () => {
    const deps = fakeDeps({ config: withBox(), gate: async () => gateFor('off') });
    await deliver(createApp(deps), payload());
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ boxFileId: 'f1', boxVersionId: 'v1', writeStamp: 'dropped' }]);
  });

  // Unlike the Monday routes, the Box route doesn't 503 under a hold: Box redelivers only for a
  // limited window, so a long hold would lose the drop-off. The queue holds it instead.
  it.each(['hold', 'unknown'] as const)('records and enqueues unstamped under %s, answering 200', async (mode) => {
    const deps = fakeDeps({ config: withBox(), gate: async () => gateFor(mode) });
    expect((await deliver(createApp(deps), payload())).status).toBe(200);
    expect(deps.dropoffStore.record).toHaveBeenCalledWith('f1', 'v1', '2026-09-15T00:00:00Z');
    expect(deps.queue.sendBatch).toHaveBeenCalledWith([{ boxFileId: 'f1', boxVersionId: 'v1' }]);
  });

  it('returns 200 for a signed webhook whose box config is null', async () => {
    const deps = fakeDeps(); // fakeConfig().box is null
    const res = await deliver(createApp(deps), payload());
    expect(res.status).toBe(200);
    expect(deps.dropoffStore.record).not.toHaveBeenCalled();
    expect(deps.queue.sendBatch).not.toHaveBeenCalled();
  });

  it('answers 500 when recording fails, so Box redelivers', async () => {
    const dropoffStore = fakeDropoffStore();
    dropoffStore.record = vi.fn().mockRejectedValue(new Error('d1 down'));
    const deps = fakeDeps({ config: withBox(), dropoffStore });
    expect((await deliver(createApp(deps), payload())).status).toBe(500);
  });
});
