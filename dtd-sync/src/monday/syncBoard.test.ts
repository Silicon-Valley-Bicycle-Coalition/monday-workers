import { describe, it, expect } from 'vitest';
import { HttpSyncBoardClient } from './syncBoard';
import { MONDAY_API_VERSION } from './graphql';

const BOARD = { boardId: 99, toDtd: 'files_to', fromDtd: 'files_from', status: 'status_1', owner: 'people_1', ownerUserId: 7 };

interface Call { url: string; init: RequestInit }
function client(respond: (call: Call, n: number) => unknown, calls: Call[] = []) {
  const fetchFn = (async (url: string, init: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return new Response(JSON.stringify(respond(call, calls.length)), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return new HttpSyncBoardClient('https://api.monday.com/v2', async () => 'tok', BOARD, { fetchFn, maxAttempts: 1 });
}

describe('HttpSyncBoardClient.uploadFile', () => {
  it("sends multipart with the query and map fields Monday's file API expects", async () => {
    const calls: Call[] = [];
    const c = client(() => ({ data: { add_file_to_column: { id: '1' } } }), calls);
    await c.uploadFile('123', 'files_to', 'dtd-import-2026-12-07.csv', 'a,b\n1,2\n');
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0]!;
    expect(url).toBe('https://api.monday.com/v2/file');
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('tok');
    expect(headers['API-Version']).toBe(MONDAY_API_VERSION);
    // fetch must set the multipart boundary itself.
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain('content-type');
    const form = init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const query = form.get('query') as string;
    expect(query).toContain('add_file_to_column');
    expect(query).toContain('$file: File!');
    expect(query).toContain('item_id: 123');
    expect(query).toContain('column_id: "files_to"');
    expect(JSON.parse(form.get('map') as string)).toEqual({ file: 'variables.file' });
    const file = form.get('file') as File;
    expect(file.name).toBe('dtd-import-2026-12-07.csv');
    expect(file.type).toBe('text/csv');
    expect(await file.text()).toBe('a,b\n1,2\n');
  });

  it('throws on a GraphQL error and refuses a non-numeric item id', async () => {
    const c = client(() => ({ errors: [{ message: 'nope' }] }));
    await expect(c.uploadFile('123', 'files_to', 'x.csv', 'a')).rejects.toThrow(/nope/);
    await expect(c.uploadFile('1; drop', 'files_to', 'x.csv', 'a')).rejects.toThrow(/item id/);
  });

  it('throws on an HTTP failure without retrying the upload', async () => {
    const calls: Call[] = [];
    const fetchFn = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('bad gateway', { status: 502 }); }) as unknown as typeof fetch;
    const c = new HttpSyncBoardClient('https://api.monday.com/v2', async () => 'tok', BOARD, { fetchFn });
    await expect(c.uploadFile('123', 'files_to', 'x.csv', 'a')).rejects.toThrow(/502/);
    expect(calls).toHaveLength(1);
  });
});

describe('HttpSyncBoardClient reads and writes', () => {
  it('findItemByName returns the live item with that exact name', async () => {
    const c = client(() => ({ data: { items_page_by_column_values: { items: [
      { id: '1', name: 'DTD sync 2026-12-07 (copy)', state: 'active' }, { id: '2', name: 'DTD sync 2026-12-07', state: 'deleted' },
      { id: '3', name: 'DTD sync 2026-12-07', state: 'active' },
    ] } } }));
    expect(await c.findItemByName('DTD sync 2026-12-07')).toBe('3');
  });

  it('createWeeklyItem assigns the owner, and omits the owner for 0', async () => {
    const calls: Call[] = [];
    const c = client(() => ({ data: { create_item: { id: '55' } } }), calls);
    expect(await c.createWeeklyItem('DTD sync 2026-12-07', 7)).toBe('55');
    const vars = JSON.parse(calls[0]!.init.body as string).variables;
    expect(vars.boardId).toBe(99);
    expect(JSON.parse(vars.columnValues)).toEqual({ people_1: { personsAndTeams: [{ id: 7, kind: 'person' }] } });
    await c.createWeeklyItem('DTD sync 2026-12-14', 0);
    expect(JSON.parse(JSON.parse(calls[1]!.init.body as string).variables.columnValues)).toEqual({});
  });

  it('hasFile reads the To DTD column', async () => {
    const withFile = client(() => ({ data: { items: [{ column_values: [{ id: 'files_to', value: '{"files":[{"assetId":1}]}' }] }] } }));
    expect(await withFile.hasToDtdFile('1')).toBe(true);
    const without = client(() => ({ data: { items: [{ column_values: [{ id: 'files_to', value: null }] }] } }));
    expect(await without.hasToDtdFile('1')).toBe(false);
  });

  it('itemsOlderThan lists items created before the date, with whether they hold files', async () => {
    const c = client(() => ({ data: { boards: [{ items_page: { cursor: null, items: [
      { id: '1', created_at: '2026-01-05T15:00:00Z', column_values: [{ id: 'files_to', value: '{"files":[{"assetId":1}]}' }, { id: 'files_from', value: null }] },
      { id: '2', created_at: '2026-01-12T15:00:00Z', column_values: [{ id: 'files_to', value: null }, { id: 'files_from', value: '{"files":[]}' }] },
      { id: '3', created_at: '2026-12-07T15:00:00Z', column_values: [{ id: 'files_to', value: '{"files":[{"assetId":2}]}' }] },
    ] } }] } }));
    expect(await c.itemsOlderThan('2026-10-06')).toEqual([{ id: '1', hasFiles: true }, { id: '2', hasFiles: false }]);
  });

  it('clearFiles clears both file columns; setStatus sets a label; postUpdate posts a body', async () => {
    const calls: Call[] = [];
    const c = client(() => ({ data: {} }), calls);
    await c.clearFiles('9');
    expect(JSON.parse(JSON.parse(calls[0]!.init.body as string).variables.columnValues)).toEqual({ files_to: { clear_all: true }, files_from: { clear_all: true } });
    await c.setStatus('9', 'Done');
    expect(JSON.parse(calls[1]!.init.body as string).variables).toMatchObject({ itemId: '9', columnId: 'status_1', label: 'Done' });
    await c.postUpdate('9', 'hello');
    expect(JSON.parse(calls[2]!.init.body as string).variables).toMatchObject({ itemId: '9', body: 'hello' });
  });

  it('getAsset returns the file, or null when the asset is gone', async () => {
    const found = client(() => ({ data: { assets: [{ id: '5', name: 'x.csv', public_url: 'https://files/x' }] } }));
    expect(await found.getAsset('5')).toEqual({ id: '5', name: 'x.csv', publicUrl: 'https://files/x' });
    const gone = client(() => ({ data: { assets: [] } }));
    expect(await gone.getAsset('5')).toBeNull();
  });

  it('getUploadContext returns name, board and the From DTD asset ids, or null when the item is gone', async () => {
    const calls: Call[] = [];
    const c = client(() => ({ data: { items: [{ name: 'DTD sync 2026-12-07', board: { id: '99' }, column_values: [{ id: 'files_from', value: '{"files":[{"assetId":11,"name":"a.csv"},{"assetId":"12"}]}' }] }] } }), calls);
    expect(await c.getUploadContext('5', 'files_from')).toEqual({ name: 'DTD sync 2026-12-07', boardId: '99', assetIds: ['11', '12'] });
    expect(JSON.parse(calls[0]!.init.body as string).variables).toEqual({ ids: ['5'], columnIds: ['files_from'] });
    const empty = client(() => ({ data: { items: [{ name: 'x', board: { id: '99' }, column_values: [{ id: 'files_from', value: null }] }] } }));
    expect((await empty.getUploadContext('5', 'files_from'))!.assetIds).toEqual([]);
    expect(await client(() => ({ data: { items: [] } })).getUploadContext('5', 'files_from')).toBeNull();
  });
});
