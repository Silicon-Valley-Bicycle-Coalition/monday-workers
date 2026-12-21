import { describe, it, expect, vi, afterEach } from 'vitest';
import { HttpMondayClient } from './client';
import { AmbiguousWriteError, MondayApiError, MONDAY_API_VERSION } from './graphql';

// No real waits between the transport's retries.
function newClient() {
  return new HttpMondayClient('https://api.monday.com/v2', 'token-123', { sleepFn: async () => {} });
}

function mockFetchOnce(responseBody: unknown, ok = true) {
  const fetchMock = vi.fn().mockResolvedValue({
    ok,
    status: ok ? 200 : 500,
    json: async () => responseBody,
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HttpMondayClient', () => {
  it('finds items by column value', async () => {
    const fetchMock = mockFetchOnce({
      data: { items_page_by_column_values: { items: [{ id: '123', name: 'Jordan Rivera' }] } },
    });
    const client = newClient();

    const items = await client.findItemsByColumnValue(999, 'email', 'a@example.com');

    expect(items).toEqual([{ id: '123', name: 'Jordan Rivera' }]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables).toEqual({
      boardId: 999,
      columns: [{ column_id: 'email', column_values: ['a@example.com'] }],
    });
  });

  it('archives an item by id', async () => {
    const fetchMock = mockFetchOnce({ data: { archive_item: { id: '321' } } });
    const client = newClient();

    await client.archiveItem('321');

    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.query).toContain('archive_item(item_id: $itemId)');
    expect(body.variables).toEqual({ itemId: '321' });
  });

  it('returns an empty array when nothing matches', async () => {
    mockFetchOnce({ data: { items_page_by_column_values: { items: [] } } });
    const client = newClient();
    expect(await client.findItemsByColumnValue(999, 'email', 'nobody@example.com')).toEqual([]);
  });

  it('finds items by name using the "name" pseudo-column', async () => {
    const fetchMock = mockFetchOnce({
      data: { items_page_by_column_values: { items: [{ id: '456', name: 'Acme, Inc.' }] } },
    });
    const client = newClient();

    const items = await client.findItemsByName(999, 'Acme, Inc.');

    expect(items).toEqual([{ id: '456', name: 'Acme, Inc.' }]);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables.columns).toEqual([{ column_id: 'name', column_values: ['Acme, Inc.'] }]);
  });

  it('reads linked item ids from a board-relation column', async () => {
    mockFetchOnce({
      data: { items: [{ column_values: [{ linked_item_ids: ['111', '222'] }] }] },
    });
    const client = newClient();
    expect(await client.getLinkedItemIds(['789'], 'organization_link')).toEqual(['111', '222']);
  });

  // Monday refuses items_page_by_column_values on a board-relation column ("Column of type
  // board-relation is not yet supported as a filter"), so the Affiliations at an Organization
  // come from items_page with query_params, following the cursor.
  it('lists the items linked to one item through items_page query_params, following the cursor', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { boards: [{ items_page: { cursor: 'c1', items: [{ id: '1' }, { id: '2' }] } }] } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { next_items_page: { cursor: null, items: [{ id: '3' }] } } }),
      });
    vi.stubGlobal('fetch', fetchMock);

    expect(await newClient().findItemsLinkedTo(777, 'org_link', '99')).toEqual(['1', '2', '3']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(first.query).not.toContain('items_page_by_column_values');
    expect(first.variables).toEqual({
      boardId: 777,
      query: { rules: [{ column_id: 'org_link', compare_value: [99], operator: 'any_of' }] },
    });
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(second.variables).toEqual({ cursor: 'c1' });
  });

  it('finds items whose text column contains a value, with that text, following the cursor', async () => {
    const page = (cursor: string | null, id: string, text: string | null) => ({
      cursor,
      items: [{ id, name: `Org ${id}`, column_values: [{ text }] }],
    });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ data: { boards: [{ items_page: page('c1', '1', 'Acme; Acme Labs') }] } }))
      .mockResolvedValueOnce(Response.json({ data: { next_items_page: page(null, '2', null) } }));
    vi.stubGlobal('fetch', fetchMock);

    expect(await newClient().findItemsContainingText(777, 'aka_c', 'Acme')).toEqual([
      { id: '1', name: 'Org 1', text: 'Acme; Acme Labs' },
      { id: '2', name: 'Org 2', text: '' },
    ]);
    const first = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(first.variables).toEqual({
      boardId: 777,
      query: { rules: [{ column_id: 'aka_c', compare_value: 'Acme', operator: 'contains_text' }] },
      columnIds: ['aka_c'],
    });
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(second.variables).toEqual({ cursor: 'c1', columnIds: ['aka_c'] });
  });

  it('returns no linked items when the board has none', async () => {
    const fetchMock = mockFetchOnce({ data: { boards: [{ items_page: { cursor: null, items: [] } }] } });
    expect(await newClient().findItemsLinkedTo(777, 'org_link', '99')).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns an empty array when a board-relation column has no linked items', async () => {
    mockFetchOnce({ data: { items: [{ column_values: [{}] }] } });
    const client = newClient();
    expect(await client.getLinkedItemIds(['789'], 'organization_link')).toEqual([]);
  });

  it('reads the linked ids of several items in one request, flattened', async () => {
    const fetchMock = mockFetchOnce({
      data: { items: [{ column_values: [{ linked_item_ids: ['111'] }] }, { column_values: [{ linked_item_ids: ['222', '333'] }] }] },
    });
    const client = newClient();
    expect(await client.getLinkedItemIds(['a-1', 'a-2'], 'person_link')).toEqual(['111', '222', '333']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables).toEqual({ ids: ['a-1', 'a-2'], columnId: ['person_link'] });
    // Without an explicit limit items(ids:) returns at most 25.
    expect(body.query).toContain('limit: 100');
  });

  it('splits more than 100 item ids across requests, and makes none for an empty list', async () => {
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
      const { variables } = JSON.parse(init.body as string) as { variables: { ids: string[] } };
      return { ok: true, status: 200, json: async () => ({ data: { items: variables.ids.map((id) => ({ column_values: [{ linked_item_ids: [`p-${id}`] }] })) } }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const client = newClient();
    const ids = Array.from({ length: 150 }, (_, i) => String(i));
    const linked = await client.getLinkedItemIds(ids, 'person_link');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(linked).toHaveLength(150);
    expect(await client.getLinkedItemIds([], 'person_link')).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('creates an item, optionally in a group', async () => {
    const fetchMock = mockFetchOnce({ data: { create_item: { id: '456', name: 'Jane - Donation' } } });
    const client = newClient();

    const item = await client.createItem(999, 'Jane - Donation', { amount: 50 }, 'review');

    expect(item).toEqual({ id: '456', name: 'Jane - Donation' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables.itemName).toBe('Jane - Donation');
    expect(body.variables.groupId).toBe('review');
    expect(JSON.parse(body.variables.columnValues)).toEqual({ amount: 50 });
  });

  it('changes column values on an existing item', async () => {
    const fetchMock = mockFetchOnce({ data: { change_multiple_column_values: { id: '456' } } });
    const client = newClient();
    await client.changeColumnValues(999, '456', { amount: 75 });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(JSON.parse(body.variables.columnValues)).toEqual({ amount: 75 });
  });

  it('fetches an asset by id', async () => {
    mockFetchOnce({
      data: { assets: [{ id: 'a1', name: 'report.csv', public_url: 'https://files.monday.com/a1' }] },
    });
    const client = newClient();
    const asset = await client.fetchAsset('a1');
    expect(asset).toEqual({ id: 'a1', name: 'report.csv', publicUrl: 'https://files.monday.com/a1' });
  });

  it('throws when the requested asset is not found', async () => {
    mockFetchOnce({ data: { assets: [] } });
    const client = newClient();
    await expect(client.fetchAsset('missing')).rejects.toThrow(/not found/);
  });

  it("fetches an item's board and the asset ids in its file column", async () => {
    const fetchMock = mockFetchOnce({
      data: { items: [{ board: { id: '777' }, column_values: [{ files: [{ asset_id: 'a1' }, { asset_id: 2 }, {}] }] }] },
    });
    expect(await newClient().fetchItemAssets('5', 'file_col')).toEqual({ boardId: '777', assetIds: ['a1', '2'] });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables).toEqual({ itemIds: ['5'], columnIds: ['file_col'] });
  });

  it('returns null for an item that does not exist', async () => {
    mockFetchOnce({ data: { items: [] } });
    expect(await newClient().fetchItemAssets('5', 'file_col')).toBeNull();
  });

  it('fetchItemStatus returns the item\'s board and its label in one status column', async () => {
    const fetchMock = mockFetchOnce({ data: { items: [{ board: { id: '777' }, column_values: [{ label: 'Retry' }] }] } });
    expect(await newClient().fetchItemStatus('5', 'retry_col')).toEqual({ boardId: '777', label: 'Retry' });
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string);
    expect(body.variables).toEqual({ itemIds: ['5'], columnIds: ['retry_col'] });
  });

  it('fetchItemStatus returns a null label for an unset column, and null for a missing item', async () => {
    mockFetchOnce({ data: { items: [{ board: { id: '777' }, column_values: [{ label: null }] }] } });
    expect(await newClient().fetchItemStatus('5', 'retry_col')).toEqual({ boardId: '777', label: null });
    mockFetchOnce({ data: { items: [] } });
    expect(await newClient().fetchItemStatus('5', 'retry_col')).toBeNull();
  });

  it('throws with the server message when the API returns GraphQL errors', async () => {
    mockFetchOnce({ errors: [{ message: 'Invalid board id' }] });
    const client = newClient();
    await expect(client.findItemsByColumnValue(999, 'email', 'x')).rejects.toThrow(/Invalid board id/);
  });
});

describe('HttpMondayClient transport (#35)', () => {
  it('sends the transport\'s single pinned API-Version (#39)', async () => {
    const fetchMock = mockFetchOnce({ data: { items_page_by_column_values: { items: [] } } });
    await newClient().findItemsByColumnValue(1, 'x', 'y');
    expect(fetchMock.mock.calls[0]![1].headers['API-Version']).toBe(MONDAY_API_VERSION);
  });

  it('retries a 429 in-process and succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'Retry-After': '1' } }))
      .mockResolvedValueOnce(Response.json({ data: { items_page_by_column_values: { items: [{ id: '7', name: 'A' }] } } }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(newClient().findItemsByColumnValue(1, 'x', 'y')).resolves.toEqual([{ id: '7', name: 'A' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after 3 attempts, leaving longer waits to the queue backoff', async () => {
    const fetchMock = vi.fn(async () => new Response('down', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(newClient().findItemsByColumnValue(1, 'x', 'y')).rejects.toThrow(/exhausted 3 attempts — last error: HTTP 503/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('never retries a create that may have committed', async () => {
    const fetchMock = vi.fn(async () => new Response('oops', { status: 502 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(newClient().createItem(1, 'x', {})).rejects.toBeInstanceOf(AmbiguousWriteError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('addFileToColumn', () => {
    const bytes = new TextEncoder().encode('a,b\n1,2\n');

    it('posts multipart to /file with the ids inline and only the query and file parts', async () => {
      const fetchMock = mockFetchOnce({ data: { add_file_to_column: { id: '777' } } });
      await newClient().addFileToColumn('55', 'file_col', 'report.csv', bytes);

      const [url, init] = fetchMock.mock.calls[0]! as [string, RequestInit];
      expect(url).toBe('https://api.monday.com/v2/file');
      expect(init.method).toBe('POST');
      const headers = init.headers as Record<string, string>;
      expect(headers.Authorization).toBe('token-123');
      expect(headers['API-Version']).toBe(MONDAY_API_VERSION);
      expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('content-type');
      const form = init.body as FormData;
      expect(form).toBeInstanceOf(FormData);
      // Monday's documented shape: the ids as literals, the file as the one variable.
      expect([...form.keys()]).toEqual(['query', 'variables[file]']);
      expect(form.get('query')).toBe(
        'mutation ($file: File!) { add_file_to_column (item_id: 55, column_id: "file_col", file: $file) { id } }'
      );
      const file = form.get('variables[file]') as File;
      expect(file.name).toBe('report.csv');
      expect(file.type).toBe('text/csv');
      expect(await file.text()).toBe('a,b\n1,2\n');
    });

    it('returns the asset id from add_file_to_column.id', async () => {
      mockFetchOnce({ data: { add_file_to_column: { id: '777' } } });
      expect(await newClient().addFileToColumn('55', 'file_col', 'r.csv', bytes)).toEqual({ assetId: '777' });
    });

    it('throws AmbiguousWriteError on 502', async () => {
      mockFetchOnce({}, false);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 502, headers: new Headers(), text: async () => '' }));
      await expect(newClient().addFileToColumn('55', 'file_col', 'r.csv', bytes)).rejects.toBeInstanceOf(AmbiguousWriteError);
    });

    it('throws a plain MondayApiError when Monday returns GraphQL errors', async () => {
      mockFetchOnce({ errors: [{ message: 'bad column' }] });
      const err = await newClient().addFileToColumn('55', 'x', 'r.csv', bytes).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MondayApiError);
      expect(err).not.toBeInstanceOf(AmbiguousWriteError);
    });

    it('carries Retry-After on a 429', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue({ ok: false, status: 429, headers: new Headers({ 'Retry-After': '12' }), text: async () => '' })
      );
      const err = await newClient().addFileToColumn('55', 'x', 'r.csv', bytes).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MondayApiError);
      expect(err).not.toBeInstanceOf(AmbiguousWriteError);
      expect((err as MondayApiError).retryAfterSeconds).toBe(12);
    });

    it.each([{}, { id: null }, { id: '' }])('throws AmbiguousWriteError when the response has no asset id (%j)', async (asset) => {
      mockFetchOnce({ data: { add_file_to_column: asset } });
      await expect(newClient().addFileToColumn('55', 'x', 'r.csv', bytes)).rejects.toBeInstanceOf(AmbiguousWriteError);
    });

    it('throws AmbiguousWriteError on a network error', async () => {
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('boom')));
      await expect(newClient().addFileToColumn('55', 'x', 'r.csv', bytes)).rejects.toBeInstanceOf(AmbiguousWriteError);
    });

    it.each(['abc', '55 ) { id } }', '', '5.5'])('refuses a non-numeric item id %j without calling Monday', async (itemId) => {
      const fetchMock = mockFetchOnce({ data: { add_file_to_column: { id: '777' } } });
      await expect(newClient().addFileToColumn(itemId, 'file_col', 'r.csv', bytes)).rejects.toThrow(/item id/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(['File_Col', 'file"col', '', 'a b'])('refuses a column id %j outside [a-z0-9_] without calling Monday', async (columnId) => {
      const fetchMock = mockFetchOnce({ data: { add_file_to_column: { id: '777' } } });
      await expect(newClient().addFileToColumn('55', columnId, 'r.csv', bytes)).rejects.toThrow(/column id/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    const unauthorized = () => ({ ok: false, status: 401, headers: new Headers(), text: async () => '' });
    const uploaded = () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ data: { add_file_to_column: { id: '777' } } }) });

    it('on a 401 re-asks the token provider once with the rejected token and retries', async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(unauthorized()).mockResolvedValueOnce(uploaded());
      vi.stubGlobal('fetch', fetchMock);
      const provider = vi.fn(async (rejected?: string) => (rejected === undefined ? 'stale' : 'fresh'));
      const client = new HttpMondayClient('https://api.monday.com/v2', provider, { sleepFn: async () => {} });

      expect(await client.addFileToColumn('55', 'file_col', 'r.csv', bytes)).toEqual({ assetId: '777' });
      expect(provider.mock.calls).toEqual([[], ['stale']]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect((fetchMock.mock.calls[1]![1] as RequestInit).headers).toMatchObject({ Authorization: 'fresh' });
    });

    it('throws MondayApiError on a second 401', async () => {
      const fetchMock = vi.fn().mockResolvedValue(unauthorized());
      vi.stubGlobal('fetch', fetchMock);
      const client = new HttpMondayClient('https://api.monday.com/v2', async () => 'tok', { sleepFn: async () => {} });

      const err = await client.addFileToColumn('55', 'file_col', 'r.csv', bytes).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MondayApiError);
      expect((err as MondayApiError).httpStatus).toBe(401);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('does not retry a 401 on a fixed token', async () => {
      const fetchMock = vi.fn().mockResolvedValue(unauthorized());
      vi.stubGlobal('fetch', fetchMock);
      await expect(newClient().addFileToColumn('55', 'file_col', 'r.csv', bytes)).rejects.toBeInstanceOf(MondayApiError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
