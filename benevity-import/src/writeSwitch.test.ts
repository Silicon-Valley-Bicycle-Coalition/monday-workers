import { describe, it, expect, vi, afterEach } from 'vitest';
import { dryRunBoxClient, dryRunDropoffStore, dryRunMondayClient } from './writeSwitch';
import type { BoxClient } from './box/client';
import type { DropoffStore } from './db/boxDropoffs';
import { HttpMondayClient } from './monday/client';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('dryRunMondayClient', () => {
  it('dry-run client does not call fetch for addFileToColumn', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = dryRunMondayClient(new HttpMondayClient('https://api.monday.com/v2', 't'), {
      worker: 'benevity-import',
      environment: 'test',
      mode: 'off',
      logLevel: 'normal',
      deliveryId: 'd1',
      piiKeys: [],
    });

    const result = await client.addFileToColumn('55', 'file_col', 'r.csv', new Uint8Array([1]));

    expect(result).toEqual({ assetId: 'dry-run' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain('addFileToColumn');
  });

  it('logs no report bytes or file name at debug level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = dryRunMondayClient(new HttpMondayClient('https://api.monday.com/v2', 't'), {
      worker: 'benevity-import',
      environment: 'test',
      mode: 'off',
      logLevel: 'debug',
      deliveryId: 'd1',
      piiKeys: [],
    });
    const csv = 'Donor Email,Amount\njane.doe@example.com,5\n';

    await client.addFileToColumn('55', 'file_col', 'secret-name.csv', new TextEncoder().encode(csv));

    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('addFileToColumn');
    expect(lines[0]).toContain(String(csv.length));
    expect(lines[0]).not.toContain('jane.doe');
    expect(lines[0]).not.toContain('secret-name');
    expect(lines[0]).not.toContain('"0":');
  });
});

describe('dryRunBoxClient', () => {
  const ctx = (logLevel: 'normal' | 'debug') =>
    ({ worker: 'benevity-import', environment: 'test', mode: 'off', logLevel, deliveryId: 'box:1', piiKeys: [] }) as const;
  function fakeBox(): BoxClient {
    return {
      getFile: vi.fn().mockResolvedValue({ id: '1', name: 'r.csv', parentId: '9', versionId: 'v1', size: 3 }),
      downloadText: vi.fn().mockResolvedValue('text'),
      nameExists: vi.fn().mockResolvedValue(false),
      uploadFile: vi.fn(),
      deleteFile: vi.fn(),
    };
  }

  it('passes reads through and records uploads and deletes without making them', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const box = fakeBox();
    const client = dryRunBoxClient(box, ctx('normal'));

    expect(await client.getFile('1')).toMatchObject({ id: '1' });
    expect(await client.downloadText('1')).toBe('text');
    expect(await client.nameExists('9', 'x.xlsx')).toBe(false);
    expect(await client.uploadFile('9', '261130 Benevity 1.00.xlsx', new Uint8Array([1, 2]))).toEqual({ fileId: 'dry-run' });
    await client.deleteFile('1');

    expect(box.uploadFile).not.toHaveBeenCalled();
    expect(box.deleteFile).not.toHaveBeenCalled();
  });

  it('logs ids and byte counts only, never a file name or bytes, at debug level', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const client = dryRunBoxClient(fakeBox(), ctx('debug'));

    await client.uploadFile('9', 'secret-name.xlsx', new TextEncoder().encode('jane.doe@example.com'));
    await client.deleteFile('1');

    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('uploadFile');
    expect(lines[0]).toContain('20'); // the byte count
    expect(lines[1]).toContain('deleteFile');
    for (const line of lines) {
      expect(line).not.toContain('secret-name');
      expect(line).not.toContain('jane.doe');
    }
  });
});

describe('dryRunDropoffStore', () => {
  it('passes record and get through and drops updates', async () => {
    const row = { id: 1, boxFileId: '1', boxVersionId: 'v1', status: 'received', mondayItemId: null, mondayAssetId: null, workbooks: '[]', receivedAt: 'now', reason: null } as const;
    const store: DropoffStore = {
      record: vi.fn().mockResolvedValue({ row, created: false }),
      get: vi.fn().mockResolvedValue(row),
      update: vi.fn(),
      hasUnfiledDisbursement: vi.fn().mockResolvedValue(false),
    };
    const dry = dryRunDropoffStore(store);

    expect(await dry.record('1', 'v1', 'now')).toEqual({ row, created: false });
    expect(await dry.get('1', 'v1')).toEqual(row);
    await dry.update(1, { status: 'done' });
    expect(store.update).not.toHaveBeenCalled();
  });
});
