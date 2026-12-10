import { describe, it, expect, vi, afterEach } from 'vitest';
import { dryRunMondayClient } from './writeSwitch';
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
