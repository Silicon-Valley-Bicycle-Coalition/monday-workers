import { describe, it, expect, vi, afterEach } from 'vitest';
import { consumeBenevityBatch, processBenevityQueueBatch, type BenevityQueueMessage, type QueueMessageLike } from './processBatch';
import type { DropoffDeps } from './processDropoff';
import { ReportTooLargeError } from './ingestUpload';
import { BoxApiError, type BoxClient, type BoxFileInfo } from '../box/client';
import type { DropoffRow, DropoffStore } from '../db/boxDropoffs';
import type { DisbursementRow, DisbursementStore } from '../db/disbursements';
import type { UploadStore } from '../db/uploads';
import type { RowStore } from '../db/rows';
import type { BenevityImportConfig } from '../types';
import { AmbiguousWriteError, MondayApiError } from '../monday/graphql';
import { env } from 'cloudflare:test';
import { D1DropoffStore } from '../db/boxDropoffs';
import { applyMigrations } from '../../test/apply-migrations';

const FOLDER = '73661757317';
const CSV_NAME = 'DonationReport_2026-11.csv';
const RETRY = { column: 'retry_c', labels: { needsReview: 'Needs review', retry: 'Retry', queued: 'Queued', done: 'Done' } };

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeConfig(box = true): BenevityImportConfig {
  return {
    box: box ? { folderId: FOLDER, platformLabel: 'Benevity', apiUrl: '', uploadUrl: '', tokenUrl: '' } : null,
    monday: { apiUrl: '', boards: { donations: 111, organizations: 222, people: 333, affiliations: 444, benevityUploads: 777 } },
    benevityImport: {
      minDisbursementDate: '2026-07-01',
      donationsColumns: {} as never,
      organizationsNameColumn: 'name',
      peopleColumns: {} as never,
      affiliationsColumns: {} as never,
      affiliationsCurrentLabel: 'Current',
      uploadsBoard: {
        fileColumn: 'file_c',
        uploadsGroupId: 'topics',
        worklistGroupId: 'review',
        worklistColumns: { reason: 'reason_c', name: 'name_c', email: 'email_c', company: 'company_c', amount: 'amount_c', date: 'date_c' },
        worklistKeyColumn: 'key_c',
        retry: RETRY,
      },
      organizationAliases: {},
      rawRowRetentionDays: 90,
      unresolvedRowRetentionDays: 365,
    },
  };
}

interface BlockOpts {
  id?: string;
  period?: string; // Benevity's preamble format
  date?: string; // a row's Donation Date
  amount?: string; // the row's Total Donation to be Acknowledged
  gross?: string;
  net?: string;
  broken?: boolean; // no Disbursement ID: a header error
}

function block(o: BlockOpts = {}): string[] {
  const { id = 'D-1001', period = 'Mon 30 Nov 2026 0:00:00', date = '2026-11-30T10:00:00Z', amount = '1498.16', gross = amount, net = gross } = o;
  return [
    'Donations Report,',
    '"#---",',
    'Charity Name,SVBC',
    `Period Ending,${period}`,
    'Currency,USD',
    'Payment Method,EFT',
    ...(o.broken ? [] : [`Disbursement ID,${id}`]),
    '"#---",',
    'Company,Project,Donation Date,Donor First Name,Donor Last Name,Email,Address,City,State/Province,Postal Code,Activity,Comment,Transaction ID,Donation Frequency,Currency,Project Remote ID,Source,Reason,Total Donation to be Acknowledged,Match Amount,Cause Support Fee,Merchant Fee,Fee Comment',
    `"Acme, Inc.",Project,${date},Jordan,Rivera,jordan@acme.example,x,x,x,94043,,,TXN-${id},One Time,USD,,BlueSnap,User Donation,${amount},0.00,0.00,0.00,`,
    `Totals,,,,,,,,,,,,,,,,,,${amount},0.00,0.00,0.00`,
    `Total Donations (Gross),${gross}`,
    'Check Fee,0.00',
    `Net Total Payment,${net}`,
  ];
}

function report(...blocks: BlockOpts[]): string {
  return (blocks.length === 0 ? [{}] : blocks).flatMap((b) => [...block(b), '']).join('\n');
}

function disbursement(disbursementId: string): DisbursementRow {
  return {
    id: 5, uploadId: 1, blockIndex: 0, disbursementId, periodEnding: '2026-11-30', currency: 'USD', rowCount: 1,
    reportedGrossTotal: 1, reportedNetTotal: 1, needsReview: false, reviewReason: null, worklistItemId: null,
  };
}

interface HarnessOpts {
  text?: string;
  file?: Partial<BoxFileInfo> | null;
  row?: Partial<DropoffRow>;
  known?: string[]; // Disbursement IDs already in D1
  existingNames?: string[]; // names already in the Box folder
  unfiled?: string[]; // Disbursement IDs another drop-off left pending
  box?: boolean;
}

function harness(opts: HarnessOpts = {}) {
  let row: DropoffRow = {
    id: 1, boxFileId: 'F1', boxVersionId: 'V1', status: 'received', mondayItemId: null, mondayAssetId: null,
    workbooks: '[]', receivedAt: '2026-12-10T00:00:00Z', reason: null, ...opts.row,
  };
  const dropoffStore: DropoffStore = {
    record: vi.fn(async () => ({ row: { ...row }, created: false })),
    get: vi.fn(async () => ({ ...row })),
    update: vi.fn(async (_id: number, patch) => {
      row = { ...row, ...patch };
    }),
    hasUnfiledDisbursement: vi.fn(async (id: string) => (opts.unfiled ?? []).includes(id)),
  };
  const names = new Set(opts.existingNames ?? []);
  const file: BoxFileInfo | null =
    opts.file === null ? null : { id: 'F1', name: CSV_NAME, parentId: FOLDER, versionId: 'V1', size: 100, etag: '0', ...opts.file };
  const boxClient: BoxClient = {
    getFile: vi.fn().mockResolvedValue(file),
    downloadText: vi.fn().mockResolvedValue(opts.text ?? report()),
    nameExists: vi.fn(async (_folder: string, name: string) => names.has(name)),
    uploadFile: vi.fn(async (_folder: string, name: string) => {
      names.add(name);
      return { fileId: `X-${names.size}` };
    }),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
  const mondayClient = {
    findItemsByColumnValue: vi.fn().mockResolvedValue([]),
    findItemsByName: vi.fn().mockResolvedValue([]),
    getLinkedItemIds: vi.fn(),
    getStatusLabels: vi.fn(),
    createItem: vi.fn().mockResolvedValue({ id: '9001', name: 'x' }),
    changeColumnValues: vi.fn(),
    archiveItem: vi.fn(),
    fetchAsset: vi.fn(),
    fetchItemAssets: vi.fn().mockResolvedValue({ boardId: '777', assetIds: [] }),
    fetchItemStatus: vi.fn(),
    findItemsContainingText: vi.fn().mockResolvedValue([]),
    addFileToColumn: vi.fn().mockResolvedValue({ assetId: '7001' }),
  };
  const known = new Set(opts.known ?? []);
  const disbursementStore: DisbursementStore = {
    findOrCreate: vi.fn(),
    getDisbursement: vi.fn(),
    getByWorklistItemId: vi.fn(),
    findByDisbursementId: vi.fn(async (id: string) => (known.has(id) ? disbursement(id) : null)),
    claimWorklistItemId: vi.fn(),
  };
  const uploadStore: UploadStore = {
    createUpload: vi.fn().mockResolvedValue({ id: 3, mondayAssetId: '7001', uploadedAt: 'now', status: 'parsing', blockCount: 0 }),
    getUploadByAssetId: vi.fn().mockResolvedValue(null),
    markParsed: vi.fn(),
    markError: vi.fn(),
  };
  const deps: DropoffDeps = {
    uploadStore,
    rowStore: {} as RowStore,
    disbursementStore,
    aliasStore: { getAlias: vi.fn(), learnAlias: vi.fn() },
    mondayClient: mondayClient as never,
    config: fakeConfig(opts.box ?? true),
    queue: { sendBatch: vi.fn().mockResolvedValue(undefined) },
    fetchCsv: vi.fn(),
    now: () => '2026-12-10T18:00:00Z',
    boxClient,
    dropoffStore,
  };
  return { deps, box: boxClient, monday: mondayClient, dropoffStore, current: () => row };
}

function message(attempts = 1, writeStamp?: 'dropped'): QueueMessageLike<BenevityQueueMessage> {
  return { body: { boxFileId: 'F1', boxVersionId: 'V1', ...(writeStamp ? { writeStamp } : {}) }, attempts, ack: vi.fn(), retry: vi.fn() };
}

function workbooksOf(row: DropoffRow): { blockIndex: number; disbursementId: string; outcome: string }[] {
  return JSON.parse(row.workbooks) as { blockIndex: number; disbursementId: string; outcome: string }[];
}

function quietConsole() {
  return {
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
    error: vi.spyOn(console, 'error').mockImplementation(() => {}),
  };
}

function expectNoWrites(h: ReturnType<typeof harness>) {
  expect(h.box.uploadFile).not.toHaveBeenCalled();
  expect(h.box.deleteFile).not.toHaveBeenCalled();
  expect(h.monday.createItem).not.toHaveBeenCalled();
  expect(h.monday.addFileToColumn).not.toHaveBeenCalled();
  expect(h.monday.changeColumnValues).not.toHaveBeenCalled();
  expect(h.deps.queue.sendBatch).not.toHaveBeenCalled();
}

describe('processDropoff — what it ignores', () => {
  it('ignores a file outside the folder', async () => {
    quietConsole();
    const h = harness({ file: { parentId: '999' } });
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.current().status).toBe('ignored');
    expect(h.box.downloadText).not.toHaveBeenCalled();
    expectNoWrites(h);
    expect(msg.ack).toHaveBeenCalled();
  });

  it("ignores the Worker's own .xlsx upload with no Box or Monday call", async () => {
    quietConsole();
    const h = harness({ file: { name: '261130 Benevity 1498.16.xlsx' } });
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.current().status).toBe('ignored');
    expect(h.box.getFile).toHaveBeenCalledTimes(1);
    expect(h.box.downloadText).not.toHaveBeenCalled();
    expect(h.box.nameExists).not.toHaveBeenCalled();
    for (const fn of Object.values(h.monday)) expect(fn).not.toHaveBeenCalled();
    expectNoWrites(h);
    expect(msg.ack).toHaveBeenCalled();
  });

  it('ignores a file Box no longer has', async () => {
    quietConsole();
    const h = harness({ file: null });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.current().status).toBe('ignored');
    expectNoWrites(h);
  });

  it('ignores a CSV that is not a Benevity report', async () => {
    quietConsole();
    const h = harness({ text: '﻿\nDonor,Amount\nJordan,5\n' });
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.current().status).toBe('ignored');
    expectNoWrites(h);
    expect(msg.ack).toHaveBeenCalled();
  });

  it('accepts a CSV upper-cased and starting with a byte-order mark and blank lines', async () => {
    quietConsole();
    const h = harness({ file: { name: 'REPORT.CSV' }, text: `﻿\n,,,\n${report()}` });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.current().status).toBe('done');
  });

  it("accepts the Causes Portal's disbursement export and names its workbook the same way", async () => {
    quietConsole();
    const header =
      '"Nonprofit Name","Nonprofit ID","Disbursement ID","Disbursement Date","Bank Date","Bank Reference ID","Payment Method","Disbursement From (Grantor)","Company Name","Corporate / Peer Campaign","Project Name","Project ID","Project External ID","Community Investment Grant Requirements","Transaction ID","Donation Date","Donation Amount","Match Amount","Donation Currency","Foreign Exchange Rate","Cause Support Fee","Merchant Fee","Check Fee","Fee Comment","Donation Frequency","Donation Method","Donation Type","Donor First Name","Donor Last Name","Donor Email","Donor Address","Donor City","Donor State / Province","Donor Zip / Postal Code","Donor Country","Donor Comment"';
    const row =
      '"SVBC",840-1,D-1001,2026-11-30T00:00:00Z,"Not available",REF,EFT,"Grantor","Acme, Inc.",,Project,P1,,,TXN-D-1001,2026-11-30T10:00:00Z,1498.16,0.00,USD,,0.00,0.00,0.00,,"One Time",BlueSnap,"User Donation",Jordan,Rivera,jordan@acme.example,x,x,x,94043,x,';
    const h = harness({ file: { name: 'DisbursementReport-1-2026-12-11-000000.csv' }, text: `${header}\n${row}\n` });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.current().status).toBe('done');
    expect(h.box.uploadFile).toHaveBeenCalledWith(FOLDER, '261130 Benevity 1498.16.xlsx', expect.any(Uint8Array));
    expect(workbooksOf(h.current())).toEqual([{ blockIndex: 0, disbursementId: 'D-1001', outcome: 'written' }]);
  });

  it('ignores an earlier version once a newer one has been saved, with no writes', async () => {
    quietConsole();
    const h = harness({ file: { versionId: 'V2' } });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.current().status).toBe('ignored');
    expect(h.box.downloadText).not.toHaveBeenCalled();
    expectNoWrites(h);
  });
});

describe('processDropoff — importing and filing', () => {
  it('happy path: one item, one attach, one ingest enqueued, one workbook "261130 Benevity 1498.16.xlsx", CSV deleted, status done', async () => {
    const logs = quietConsole();
    const h = harness();
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    // The message's version, not whatever is current by the time of the download.
    expect(h.box.downloadText).toHaveBeenCalledWith('F1', 'V1');
    expect(h.monday.createItem).toHaveBeenCalledTimes(1);
    expect(h.monday.createItem).toHaveBeenCalledWith(777, 'Benevity 261130 1498.16', { key_c: 'dropoff-upload F1:V1' }, 'topics');
    expect(h.monday.addFileToColumn).toHaveBeenCalledTimes(1);
    expect(h.monday.addFileToColumn).toHaveBeenCalledWith('9001', 'file_c', CSV_NAME, expect.any(Uint8Array));
    expect(h.deps.uploadStore.createUpload).toHaveBeenCalledWith('7001', '2026-12-10T18:00:00Z');
    expect(h.deps.queue.sendBatch).toHaveBeenCalledTimes(1);
    expect(h.deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: '7001' }]);
    expect(h.box.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.box.uploadFile).toHaveBeenCalledWith(FOLDER, '261130 Benevity 1498.16.xlsx', expect.any(Uint8Array));
    // If-Match: Box refuses the delete if a newer version was saved after the last read.
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current()).toMatchObject({ status: 'done', mondayItemId: '9001', mondayAssetId: '7001' });
    expect(workbooksOf(h.current())).toEqual([{ blockIndex: 0, disbursementId: 'D-1001', outcome: 'written' }]);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();

    // The classification is on record before the Monday item exists (a resumed attempt reads it).
    const classified = (h.dropoffStore.update as ReturnType<typeof vi.fn>).mock.calls.findIndex(([, p]) => p.workbooks !== undefined);
    expect((h.dropoffStore.update as ReturnType<typeof vi.fn>).mock.invocationCallOrder[classified]).toBeLessThan(
      h.monday.createItem.mock.invocationCallOrder[0]!
    );
    // Logs carry ids, never the file or workbook name.
    const logged = [...logs.log.mock.calls, ...logs.warn.mock.calls, ...logs.error.mock.calls].map((c) => c.join(' ')).join('\n');
    expect(logged).not.toContain('DonationReport');
    expect(logged).not.toContain('1498.16');
  });

  it('carries the drop-off message write stamp onto the ingest message', async () => {
    quietConsole();
    const h = harness();
    const { processDropoff } = await import('./processDropoff');

    await processDropoff({ boxFileId: 'F1', boxVersionId: 'V1', writeStamp: 'dropped' }, h.deps);

    expect(h.deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: '7001', writeStamp: 'dropped' }]);
  });

  it('bundle of two new disbursements writes two workbooks', async () => {
    quietConsole();
    const h = harness({
      text: report({}, { id: 'D-1002', period: 'Tue 15 Dec 2026 0:00:00', date: '2026-12-15T10:00:00Z', amount: '12799.10' }),
    });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(1);
    expect(h.monday.addFileToColumn).toHaveBeenCalledTimes(1);
    expect((h.box.uploadFile as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual([
      '261130 Benevity 1498.16.xlsx',
      '261215 Benevity 12799.10.xlsx',
    ]);
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current().status).toBe('done');
  });

  it('a disbursement already in D1 gets no workbook and the CSV is still deleted', async () => {
    quietConsole();
    const h = harness({ text: report({ id: 'D-OLD' }, { id: 'D-NEW', period: 'Tue 15 Dec 2026 0:00:00', date: '2026-12-15T10:00:00Z', amount: '20.00' }), known: ['D-OLD'] });

    await processBenevityQueueBatch([message()], h.deps);

    expect((h.box.uploadFile as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual(['261215 Benevity 20.00.xlsx']);
    expect(workbooksOf(h.current()).map((w) => w.outcome)).toEqual(['repeat', 'written']);
    // The ingest still runs for the whole file: its per-row dedup is the import's own guard.
    expect(h.deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: '7001' }]);
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current().status).toBe('done');
  });

  it('existing workbook name is not overwritten', async () => {
    quietConsole();
    const h = harness({ existingNames: ['261130 Benevity 1498.16.xlsx'] });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.box.uploadFile).not.toHaveBeenCalled();
    expect(workbooksOf(h.current())[0]!.outcome).toBe('exists');
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current().status).toBe('done');
  });

  it('records exists when the upload itself finds the name taken (409)', async () => {
    quietConsole();
    const h = harness();
    (h.box.uploadFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new BoxApiError('box upload: HTTP 409', 409, null));

    await processBenevityQueueBatch([message()], h.deps);

    expect(workbooksOf(h.current())[0]!.outcome).toBe('exists');
    expect(h.current().status).toBe('done');
  });

  it('pre-cutoff block gets no workbook', async () => {
    quietConsole();
    const h = harness({ text: report({ period: 'Tue 16 Jun 2026 0:00:00', date: '2026-06-10T10:00:00Z' }) });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.box.uploadFile).not.toHaveBeenCalled();
    expect(workbooksOf(h.current())[0]!.outcome).toBe('pre-cutoff');
    expect(h.monday.addFileToColumn).toHaveBeenCalledTimes(1); // still imported (as a skipped notice)
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current().status).toBe('done');
  });

  it('header-error block keeps the CSV (status kept)', async () => {
    quietConsole();
    const h = harness({ text: report({}, { broken: true }) });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.monday.addFileToColumn).toHaveBeenCalledTimes(1);
    expect((h.box.uploadFile as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual(['261130 Benevity 1498.16.xlsx']);
    expect(workbooksOf(h.current()).map((w) => w.outcome)).toEqual(['written', 'header-error']);
    expect(h.box.deleteFile).not.toHaveBeenCalled();
    expect(h.current().status).toBe('kept');
  });

  it('names the Monday item after the file id when no block has a workbook name', async () => {
    quietConsole();
    const h = harness({ text: report({ broken: true }) });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledWith(777, 'Benevity drop-off F1', { key_c: 'dropoff-upload F1:V1' }, 'topics');
    expect(h.current().status).toBe('kept');
  });

  it('sumMismatch block still gets its workbook', async () => {
    quietConsole();
    const h = harness({ text: report({ amount: '100.00', gross: '1500.00', net: '1498.16' }) });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.box.uploadFile).toHaveBeenCalledWith(FOLDER, '261130 Benevity 1498.16.xlsx', expect.any(Uint8Array));
    expect(h.current().status).toBe('done');
  });

  it('keeps the CSV untouched when a newer version lands between the last read and the delete (412)', async () => {
    quietConsole();
    const h = harness();
    (h.box.deleteFile as ReturnType<typeof vi.fn>).mockRejectedValue(new BoxApiError('box delete: HTTP 412', 412, null));
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.box.deleteFile).toHaveBeenCalledTimes(1);
    expect(h.monday.createItem).toHaveBeenCalledTimes(1); // the Uploads item only, no Review item
    expect(h.current().status).toBe('kept');
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });
});

describe('processDropoff — resuming', () => {
  it('resumes after a crash between attach and workbook without a second item or attach', async () => {
    quietConsole();
    // The ingest has run since, so D1 now knows the disbursement: the recorded classification wins.
    const h = harness({
      row: {
        status: 'attached', mondayItemId: '9001', mondayAssetId: '7001',
        workbooks: JSON.stringify([{ blockIndex: 0, disbursementId: 'D-1001', outcome: 'pending' }]),
      },
      known: ['D-1001'],
    });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.monday.addFileToColumn).not.toHaveBeenCalled();
    expect(h.deps.queue.sendBatch).not.toHaveBeenCalled();
    expect(h.deps.disbursementStore.findByDisbursementId).not.toHaveBeenCalled();
    expect(h.box.uploadFile).toHaveBeenCalledWith(FOLDER, '261130 Benevity 1498.16.xlsx', expect.any(Uint8Array));
    expect(h.current().status).toBe('done');
  });

  it('adopts an asset an earlier attempt attached before it could record it', async () => {
    quietConsole();
    const h = harness({
      row: { mondayItemId: '9001', workbooks: JSON.stringify([{ blockIndex: 0, disbursementId: 'D-1001', outcome: 'pending' }]) },
    });
    h.monday.fetchItemAssets.mockResolvedValue({ boardId: '777', assetIds: ['7002'] });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.monday.fetchItemAssets).toHaveBeenCalledWith('9001', 'file_c');
    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.monday.addFileToColumn).not.toHaveBeenCalled();
    expect(h.deps.uploadStore.createUpload).toHaveBeenCalledWith('7002', expect.any(String));
    expect(h.deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: '7002' }]);
    expect(h.current()).toMatchObject({ status: 'done', mondayAssetId: '7002' });
  });

  it('attaches to the recorded item when it has no file yet', async () => {
    quietConsole();
    const h = harness({ row: { mondayItemId: '9001' } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.monday.addFileToColumn).toHaveBeenCalledWith('9001', 'file_c', CSV_NAME, expect.any(Uint8Array));
    expect(h.current().status).toBe('done');
  });

  it('does not record the upload twice when one is already on record', async () => {
    quietConsole();
    const h = harness();
    (h.deps.uploadStore.getUploadByAssetId as ReturnType<typeof vi.fn>).mockResolvedValue({ id: 3, mondayAssetId: '7001', uploadedAt: 'now', status: 'parsing', blockCount: 0 });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(h.deps.queue.sendBatch).toHaveBeenCalledWith([{ assetId: '7001' }]);
  });

  it('a finished drop-off is a no-op', async () => {
    quietConsole();
    const h = harness({ row: { status: 'done' } });
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.box.getFile).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });
});

describe('processDropoff — resuming (review fixes)', () => {
  const pending2 = JSON.stringify([
    { blockIndex: 0, disbursementId: 'D-1001', outcome: 'written' },
    { blockIndex: 1, disbursementId: 'D-1002', outcome: 'pending' },
  ]);
  const twoBlocks = () => report({}, { id: 'D-1002', period: 'Tue 15 Dec 2026 0:00:00', date: '2026-12-15T10:00:00Z', amount: '20.00' });

  it('resumes from filed: deletes only, without downloading', async () => {
    quietConsole();
    const h = harness({ row: { status: 'filed', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2.replace('pending', 'written') } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.box.downloadText).not.toHaveBeenCalled();
    expect(h.box.uploadFile).not.toHaveBeenCalled();
    expect(h.box.deleteFile).toHaveBeenCalledWith('F1', '0');
    expect(h.current().status).toBe('done');
  });

  it('resumes from filed with the CSV already gone (a crash after the delete): done', async () => {
    quietConsole();
    const h = harness({ file: null, row: { status: 'filed', mondayItemId: '9001', mondayAssetId: '7001' } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.box.deleteFile).not.toHaveBeenCalled();
    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.current().status).toBe('done');
  });

  it('an attached drop-off whose CSV is gone posts a Review item to file the workbooks by hand', async () => {
    quietConsole();
    const h = harness({ file: null, row: { status: 'attached', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2 } });
    const msg = message(2);

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(1);
    const [, , values, group] = h.monday.createItem.mock.calls[0]!;
    expect(group).toBe('review');
    expect(values.reason_c).toContain('imported into Monday');
    expect(values.reason_c).toContain('by hand');
    expect(values).not.toHaveProperty('retry_c');
    expect(h.current().status).toBe('error');
    expect(msg.ack).toHaveBeenCalled();
  });

  it('an attached drop-off still files even if the CSV was moved out of the folder', async () => {
    quietConsole();
    const h = harness({ text: twoBlocks(), file: { parentId: '999' }, row: { status: 'attached', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2 } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.current().status).not.toBe('ignored');
  });

  it('a crash midway through the workbooks writes only the pending one', async () => {
    quietConsole();
    const h = harness({ text: twoBlocks(), row: { status: 'attached', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2 } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect((h.box.uploadFile as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[1])).toEqual(['261215 Benevity 20.00.xlsx']);
    expect(h.box.nameExists).toHaveBeenCalledTimes(1);
    expect(h.current().status).toBe('done');
  });

  it('a resumed drop-off whose file has a newer version is kept, before downloading', async () => {
    quietConsole();
    const h = harness({ file: { versionId: 'V2', etag: '1' }, row: { status: 'attached', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2 } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.box.downloadText).not.toHaveBeenCalled();
    expectNoWrites(h);
    expect(h.current().status).toBe('kept');
  });

  it('a drop-off mid-attach whose file has a newer version is kept', async () => {
    quietConsole();
    const h = harness({ file: { versionId: 'V2' }, row: { mondayItemId: '9001', workbooks: pending2 } });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.box.downloadText).not.toHaveBeenCalled();
    expectNoWrites(h);
    expect(h.current().status).toBe('kept');
  });

  it('keeps the CSV when its blocks no longer match the recorded plan', async () => {
    quietConsole();
    const h = harness({
      text: report({}, { id: 'D-OTHER', period: 'Tue 15 Dec 2026 0:00:00', date: '2026-12-15T10:00:00Z', amount: '20.00' }),
      row: { status: 'attached', mondayItemId: '9001', mondayAssetId: '7001', workbooks: pending2 },
    });

    await processBenevityQueueBatch([message(2)], h.deps);

    expectNoWrites(h);
    expect(h.current().status).toBe('kept');
  });

  it('adopts an Uploads item an earlier create made before its id was recorded', async () => {
    quietConsole();
    const h = harness();
    h.monday.findItemsByColumnValue.mockImplementation(async (_b: number, _c: string, key: string) =>
      key === 'dropoff-upload F1:V1' ? [{ id: '8888', name: 'x' }] : []
    );
    h.monday.fetchItemAssets.mockResolvedValue({ boardId: '777', assetIds: ['7003'] });

    await processBenevityQueueBatch([message(2)], h.deps);

    expect(h.monday.findItemsByColumnValue).toHaveBeenCalledWith(777, 'key_c', 'dropoff-upload F1:V1');
    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.monday.fetchItemAssets).toHaveBeenCalledWith('8888', 'file_c');
    expect(h.monday.addFileToColumn).not.toHaveBeenCalled();
    expect(h.current()).toMatchObject({ status: 'done', mondayItemId: '8888', mondayAssetId: '7003' });
  });

  it('files a block another drop-off left pending, though D1 already knows the disbursement', async () => {
    quietConsole();
    const h = harness({ known: ['D-1001'], unfiled: ['D-1001'] });

    await processBenevityQueueBatch([message()], h.deps);

    expect(h.dropoffStore.hasUnfiledDisbursement).toHaveBeenCalledWith('D-1001', 1);
    expect(workbooksOf(h.current())[0]!.outcome).toBe('written');
    expect(h.current().status).toBe('done');
  });
});

describe('processDropoff — a re-save after a failure past attach (D1)', () => {
  it('drop-off A fails on its workbook upload; B, the re-saved version, writes it and deletes the CSV', async () => {
    quietConsole();
    await applyMigrations(env.DB);
    const store = new D1DropoffStore(env.DB);

    // A: imported (the ingest has put D-1001 in D1 since), then Box refuses the workbook upload.
    const a = harness();
    a.deps.dropoffStore = store;
    (a.box.uploadFile as ReturnType<typeof vi.fn>).mockRejectedValue(new BoxApiError('box upload: HTTP 403', 403, null));
    await store.record('F1', 'V1', 'now');
    await processBenevityQueueBatch([message()], a.deps);
    const rowA = await store.get('F1', 'V1');
    expect(rowA?.status).toBe('error');
    expect(JSON.parse(rowA!.workbooks)[0].outcome).toBe('pending');
    expect(a.box.deleteFile).not.toHaveBeenCalled();

    // B: Martha saves the CSV again, as the Review item says.
    const b = harness({ file: { versionId: 'V2', etag: '1' }, known: ['D-1001'] });
    b.deps.dropoffStore = store;
    const msgB: QueueMessageLike<BenevityQueueMessage> = { body: { boxFileId: 'F1', boxVersionId: 'V2' }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await processBenevityQueueBatch([msgB], b.deps);

    expect(b.box.uploadFile).toHaveBeenCalledWith(FOLDER, '261130 Benevity 1498.16.xlsx', expect.any(Uint8Array));
    expect(b.box.deleteFile).toHaveBeenCalledWith('F1', '1');
    expect((await store.get('F1', 'V2'))?.status).toBe('done');

    // C: the same report saved again after the workbook moved to a Processed folder. A's pending
    // entry stays on record, but B filed the disbursement, so C must not write a second workbook.
    const c = harness({ file: { versionId: 'V3', etag: '2' }, known: ['D-1001'] });
    c.deps.dropoffStore = store;
    const msgC: QueueMessageLike<BenevityQueueMessage> = { body: { boxFileId: 'F1', boxVersionId: 'V3' }, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await processBenevityQueueBatch([msgC], c.deps);

    expect(JSON.parse((await store.get('F1', 'V3'))!.workbooks)[0].outcome).toBe('repeat');
    expect(c.box.uploadFile).not.toHaveBeenCalled();
    expect((await store.get('F1', 'V3'))?.status).toBe('done');
  });
});

describe('processDropoff — failures', () => {
  it('a 3 MB file posts a Review item with Retry blank and keeps the CSV', async () => {
    quietConsole();
    const h = harness();
    (h.box.downloadText as ReturnType<typeof vi.fn>).mockRejectedValue(new ReportTooLargeError('over 2097152 bytes'));
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(1);
    const [board, name, values, group] = h.monday.createItem.mock.calls[0]!;
    expect(board).toBe(777);
    expect(name).toBe('Benevity drop-off F1');
    expect(group).toBe('review');
    expect(values).not.toHaveProperty('retry_c');
    expect(values).toMatchObject({ key_c: 'dropoff F1', amount_c: 0, date_c: { date: '2026-12-10' } });
    expect(values.reason_c).toContain(CSV_NAME);
    expect(values.reason_c).toContain('save the CSV into the folder again');
    expect(h.box.deleteFile).not.toHaveBeenCalled();
    expect(h.box.uploadFile).not.toHaveBeenCalled();
    expect(h.current().status).toBe('error');
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('a Box refusal (403) is permanent: Review item, status error', async () => {
    quietConsole();
    const h = harness();
    (h.box.downloadText as ReturnType<typeof vi.fn>).mockRejectedValue(new BoxApiError('box download: HTTP 403', 403, null));
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledWith(777, 'Benevity drop-off F1', expect.anything(), 'review');
    expect(h.current().status).toBe('error');
    expect(msg.ack).toHaveBeenCalled();
  });

  it('a Monday rejection that is not an outage is permanent', async () => {
    quietConsole();
    const h = harness();
    h.monday.createItem
      .mockRejectedValueOnce(new MondayApiError('monday API: invalid group', { httpStatus: 200, code: 'InvalidGroupIdException' }))
      .mockResolvedValueOnce({ id: '4242', name: 'x' });
    const msg = message();

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(2);
    expect(h.monday.createItem.mock.calls[1]![3]).toBe('review');
    expect(h.current().status).toBe('error');
    expect(h.box.deleteFile).not.toHaveBeenCalled();
    expect(msg.ack).toHaveBeenCalled();
  });

  it('an ambiguous Monday write is retried, never treated as permanent', async () => {
    quietConsole();
    const h = harness();
    h.monday.addFileToColumn.mockRejectedValue(new AmbiguousWriteError('monday file upload: response contained no asset id', { httpStatus: 200 }));
    const msg = message(1);

    await processBenevityQueueBatch([msg], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(1); // the Uploads item only, no Review item
    expect(msg.retry).toHaveBeenCalled();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(h.current().status).toBe('received');
  });

  it('a permanent delete failure says the CSV can be deleted by hand', async () => {
    quietConsole();
    const h = harness();
    (h.box.deleteFile as ReturnType<typeof vi.fn>).mockRejectedValue(new BoxApiError('box delete: HTTP 403', 403, null));

    await processBenevityQueueBatch([message()], h.deps);

    const review = h.monday.createItem.mock.calls.find((c) => c[3] === 'review')!;
    expect(review[2].reason_c).toContain('delete');
    expect(review[2].reason_c).toContain('by hand');
    expect(review[2].reason_c).not.toContain('save the CSV into the folder again');
    expect(h.current().status).toBe('error');
  });

  it('a Box outage (503 with Retry-After) retries the message with the hinted delay', async () => {
    quietConsole();
    const h = harness();
    (h.box.downloadText as ReturnType<typeof vi.fn>).mockRejectedValue(new BoxApiError('box download: HTTP 503', 503, 300));
    const msg = message(1);

    await processBenevityQueueBatch([msg], h.deps);

    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(msg.ack).not.toHaveBeenCalled();
    expect(h.monday.createItem).not.toHaveBeenCalled();
    expect(h.current().status).toBe('received');
  });

  it('a Monday outage trips the breaker and defers the rest of the batch', async () => {
    quietConsole();
    const h = harness();
    h.monday.createItem.mockRejectedValue(new MondayApiError('monday API: HTTP 503', { httpStatus: 503 }));
    const first = message(1);
    const second: QueueMessageLike<BenevityQueueMessage> = { body: { assetId: 'a2' }, attempts: 3, ack: vi.fn(), retry: vi.fn() };

    await processBenevityQueueBatch([first, second], h.deps);

    expect(h.monday.createItem).toHaveBeenCalledTimes(1); // no Review item for an outage
    expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(second.retry).toHaveBeenCalledWith({ delaySeconds: 240 });
    expect(h.deps.uploadStore.getUploadByAssetId).not.toHaveBeenCalled();
    expect(h.current().status).toBe('received');
  });

  it('retries while Box is not configured, with no calls', async () => {
    quietConsole();
    const h = harness({ box: false });
    const msg = message(1);

    await processBenevityQueueBatch([msg], h.deps);

    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(h.box.getFile).not.toHaveBeenCalled();
  });

  it('retries while the Box client is not wired up', async () => {
    quietConsole();
    const h = harness();
    const { boxClient: _b, dropoffStore: _d, ...rest } = h.deps;
    const msg = message(1);

    await processBenevityQueueBatch([msg], rest);

    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(msg.ack).not.toHaveBeenCalled();
  });
});

describe('processDropoff — write switch', () => {
  it('dry run (off) calls no Box or Monday write and leaves status received', async () => {
    quietConsole();
    const h = harness();
    const msg = message();

    await consumeBenevityBatch([msg], h.deps, { worker: 'benevity-import', environment: 'sandbox', mode: 'off', logLevel: 'normal', piiKeys: [] });

    expectNoWrites(h);
    expect(h.deps.uploadStore.createUpload).not.toHaveBeenCalled();
    expect(h.dropoffStore.update).not.toHaveBeenCalled();
    expect(h.current().status).toBe('received');
    expect(h.box.nameExists).toHaveBeenCalled(); // reads still run, so the dry run shows what it would do
    expect(msg.ack).toHaveBeenCalled();
  });
});
