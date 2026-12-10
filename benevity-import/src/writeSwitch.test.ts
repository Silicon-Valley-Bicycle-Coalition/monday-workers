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
});
