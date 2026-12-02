import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpMondayClient } from './client';

function mockFetchSequence(responses: unknown[]) {
  const fetchMock = vi.fn();
  for (const body of responses) {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => body });
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HttpMondayClient', () => {
  it('paginates listBoards until a short page is returned', async () => {
    const fullPage = Array.from({ length: 50 }, (_, i) => ({
      id: `${i}`,
      name: `Board ${i}`,
      workspace_id: 'ws-1',
    }));
    const shortPage = [{ id: '50', name: 'Board 50', workspace_id: 'ws-1' }];
    const fetchMock = mockFetchSequence([{ data: { boards: fullPage } }, { data: { boards: shortPage } }]);

    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    const boards = await client.listBoards();

    expect(boards).toHaveLength(51);
    expect(boards[0]).toMatchObject({ id: '0', name: 'Board 0', workspaceId: 'ws-1' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(secondBody.variables.page).toBe(2);
  });

  // Issue GL#30: archived boards and the board metadata needed to recreate a board.
  it('lists boards in every state, with the metadata a restore needs', async () => {
    const fetchMock = mockFetchSequence([
      {
        data: {
          boards: [
            {
              id: '1',
              name: 'Donations',
              workspace_id: 'ws-1',
              state: 'archived',
              type: 'board',
              board_kind: 'private',
              description: 'All gifts',
              board_folder_id: 'f-9',
              permissions: 'everyone',
              item_terminology: 'donation',
              updated_at: '2026-08-01T00:00:00Z',
            },
          ],
        },
      },
    ]);
    const boards = await new HttpMondayClient('https://api.monday.com/v2', 'token-123').listBoards();
    expect(boards).toEqual([
      {
        id: '1',
        name: 'Donations',
        workspaceId: 'ws-1',
        state: 'archived',
        type: 'board',
        boardKind: 'private',
        description: 'All gifts',
        folderId: 'f-9',
        permissions: 'everyone',
        itemTerminology: 'donation',
        updatedAt: '2026-08-01T00:00:00Z',
      },
    ]);
    const query = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string).query as string;
    expect(query).toMatch(/boards\(limit: \$limit, page: \$page, state: all\)/);
  });

  it('fetches board schema, including column descriptions and group colour/position', async () => {
    mockFetchSequence([
      {
        data: {
          boards: [
            {
              columns: [{ id: 'c1', title: 'Status', type: 'status', settings_str: '{}', description: 'Stage' }],
              groups: [{ id: 'g1', title: 'Group 1', color: '#037f4c', position: '65536' }],
            },
          ],
        },
      },
    ]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    const schema = await client.getBoardSchema('123');
    expect(schema.columns).toEqual([{ id: 'c1', title: 'Status', type: 'status', settingsStr: '{}', description: 'Stage' }]);
    expect(schema.groups).toEqual([{ id: 'g1', title: 'Group 1', color: '#037f4c', position: '65536' }]);
  });

  it('fetches schema, first items page and first updates page in one request, then serves them to the page iterators (#95)', async () => {
    const fetchMock = mockFetchSequence([
      {
        data: {
          boards: [
            {
              columns: [],
              groups: [],
              items_page: {
                cursor: null,
                items: [
                  {
                    id: 'i1',
                    name: 'Item',
                    state: 'active',
                    created_at: null,
                    updated_at: null,
                    creator_id: null,
                    group: null,
                    parent_item: null,
                    column_values: [],
                    assets: [],
                  },
                ],
              },
              updates: [
                { id: 'u1', item_id: 'i1', body: 'b', text_body: 'b', created_at: null, updated_at: null, creator_id: null, replies: [], assets: [] },
              ],
            },
          ],
        },
      },
    ]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    await client.getBoardSchema('7');
    const items: string[] = [];
    for await (const page of client.boardItemPages('7')) items.push(...page.map((i) => i.id));
    const updates: string[] = [];
    for await (const page of client.boardUpdatePages('7')) updates.push(...page.map((u) => u.id));
    expect(items).toEqual(['i1']);
    expect(updates).toEqual(['u1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws when a board is not found for schema lookup', async () => {
    mockFetchSequence([{ data: { boards: [] } }]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    await expect(client.getBoardSchema('123')).rejects.toThrow(/board 123 not found/);
  });

  it('yields boardItemPages page by page: items_page first, then next_items_page until the cursor is null', async () => {
    const rawItem = (id: string, extra: Record<string, unknown> = {}) => ({
      id,
      name: `Item ${id}`,
      state: 'active',
      created_at: '2026-01-02T03:04:05Z',
      updated_at: '2026-02-03T04:05:06Z',
      creator_id: '77',
      group: { id: 'g1' },
      parent_item: null,
      column_values: [],
      assets: [],
      ...extra,
    });
    const fetchMock = mockFetchSequence([
      { data: { boards: [{ items_page: { cursor: 'next-cursor', items: [rawItem('i1')] } }] } },
      { data: { next_items_page: { cursor: null, items: [rawItem('i2', { group: null, parent_item: { id: 'i1' } })] } } },
    ]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    const pages = [];
    for await (const page of client.boardItemPages('123')) pages.push(page);

    const common = {
      state: 'active',
      createdAt: '2026-01-02T03:04:05Z',
      updatedAt: '2026-02-03T04:05:06Z',
      creatorId: '77',
      columnValues: [],
      assets: [],
    };
    expect(pages).toEqual([
      [{ id: 'i1', name: 'Item i1', groupId: 'g1', parentItemId: null, ...common }],
      [{ id: 'i2', name: 'Item i2', groupId: null, parentItemId: 'i1', ...common }],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(second.query).toContain('next_items_page(cursor: $cursor');
    expect(second.variables.cursor).toBe('next-cursor');
  });

  // Issue GL#30: connect-boards/mirror columns return text: null on current API versions.
  it('captures linked item ids and display values for connect and dependency columns, plus asset metadata', async () => {
    const fetchMock = mockFetchSequence([
      {
        data: {
          boards: [
            {
              items_page: {
                cursor: null,
                items: [
                  {
                    id: 'i1',
                    name: 'Gift',
                    state: 'active',
                    created_at: null,
                    updated_at: null,
                    creator_id: null,
                    group: { id: 'g1' },
                    parent_item: null,
                    column_values: [
                      { id: 'donor', type: 'board_relation', text: null, value: null, linked_item_ids: ['501', 502], display_value: 'Ada, Grace' },
                      { id: 'donor_email', type: 'mirror', text: null, value: null },
                      { id: 'status', type: 'status', text: 'Received', value: '{"index":1}' },
                    ],
                    assets: [
                      {
                        id: 'a1',
                        name: 'receipt.pdf',
                        file_extension: '.pdf',
                        file_size: 1234,
                        created_at: '2026-03-01T00:00:00Z',
                        url: 'https://svbc.monday.com/protected_static/1/resources/a1/receipt.pdf',
                        uploaded_by: { id: '77' },
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
      },
    ]);
    const pages = [];
    for await (const page of new HttpMondayClient('https://api.monday.com/v2', 'token-123').boardItemPages('1')) pages.push(page);
    const item = pages[0]![0]!;
    expect(item.columnValues).toEqual([
      { id: 'donor', type: 'board_relation', text: null, value: null, linkedItemIds: ['501', '502'], displayValue: 'Ada, Grace' },
      { id: 'donor_email', type: 'mirror', text: null, value: null },
      { id: 'status', type: 'status', text: 'Received', value: '{"index":1}' },
    ]);
    expect(item.assets).toEqual([
      {
        id: 'a1',
        name: 'receipt.pdf',
        fileExtension: '.pdf',
        fileSize: 1234,
        createdAt: '2026-03-01T00:00:00Z',
        url: 'https://svbc.monday.com/protected_static/1/resources/a1/receipt.pdf',
        uploadedById: '77',
      },
    ]);
    const query = JSON.parse((fetchMock.mock.calls[0]![1] as RequestInit).body as string).query as string;
    expect(query).toContain('... on BoardRelationValue { linked_item_ids display_value }');
    expect(query).toContain('parent_item { id }');
  });

  // A mirror's display_value is resolved through the linked board on every read, and a mirror
  // that reaches a second board through it (Organizations' People, via Affiliations) took about
  // 0.9 s an item, so even a 50-item page ran past the 60 s timeout from 2026-11-20 on. Restore
  // never writes mirror values (they're derived from the connect column, whose linked ids are
  // kept), so none of the three items queries asks for it.
  it('never asks for mirror display values', async () => {
    const page = (cursor: string | null) => ({ cursor, items: [] });
    const fetchMock = mockFetchSequence([
      { data: { boards: [{ columns: [], groups: [], items_page: page('c1'), updates: [] }] } },
      { data: { next_items_page: page(null) } },
      { data: { boards: [{ items_page: page(null) }] } },
    ]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    await client.getBoardSchema('1');
    for await (const _ of client.boardItemPages('1'));
    for await (const _ of client.boardItemPages('2'));
    const queries = fetchMock.mock.calls.map((call) => JSON.parse((call[1] as RequestInit).body as string).query as string);
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      expect(query).toContain('column_values');
      expect(query).not.toContain('MirrorValue');
    }
  });

  // Issue GL#30: updates (comments) and their replies were not captured at all.
  it('pages a board’s updates, with replies and asset metadata, until a short page', async () => {
    const rawUpdate = (id: string) => ({
      id,
      item_id: 'i1',
      body: `<p>Update ${id}</p>`,
      text_body: `Update ${id}`,
      created_at: '2026-04-01T10:00:00Z',
      updated_at: '2026-04-01T10:00:00Z',
      creator_id: '77',
      replies: [{ id: `r${id}`, body: '<p>Thanks</p>', text_body: 'Thanks', created_at: '2026-04-02T10:00:00Z', updated_at: null, creator_id: '78' }],
      assets: [],
    });
    const fullPage = Array.from({ length: 100 }, (_, i) => rawUpdate(`u${i}`));
    const fetchMock = mockFetchSequence([
      { data: { boards: [{ updates: fullPage }] } },
      { data: { boards: [{ updates: [rawUpdate('u100')] }] } },
    ]);
    const pages = [];
    for await (const page of new HttpMondayClient('https://api.monday.com/v2', 'token-123').boardUpdatePages('1')) pages.push(page);

    expect(pages.map((p) => p.length)).toEqual([100, 1]);
    expect(pages[1]![0]).toEqual({
      id: 'u100',
      itemId: 'i1',
      body: '<p>Update u100</p>',
      textBody: 'Update u100',
      createdAt: '2026-04-01T10:00:00Z',
      updatedAt: '2026-04-01T10:00:00Z',
      creatorId: '77',
      replies: [{ id: 'ru100', body: '<p>Thanks</p>', textBody: 'Thanks', createdAt: '2026-04-02T10:00:00Z', updatedAt: null, creatorId: '78' }],
      assets: [],
    });
    const second = JSON.parse((fetchMock.mock.calls[1]![1] as RequestInit).body as string);
    expect(second.variables).toMatchObject({ boardId: ['1'], limit: 100, page: 2 });
  });

  it('lists docs, stopping when docs is null', async () => {
    mockFetchSequence([{ data: { docs: null } }]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    const docs = await client.listDocs();
    expect(docs).toEqual([]);
  });

  it('lists docs with the metadata a restore needs', async () => {
    mockFetchSequence([
      {
        data: {
          docs: [
            { id: 'd1', object_id: 'o1', name: 'Runbook', workspace_id: 'ws-1', url: 'https://x/docs/o1', doc_kind: 'private', doc_folder_id: 'f1', created_at: '2026-01-01T00:00:00Z' },
          ],
        },
      },
    ]);
    const docs = await new HttpMondayClient('https://api.monday.com/v2', 'token-123').listDocs();
    expect(docs).toEqual([
      { id: 'd1', objectId: 'o1', name: 'Runbook', workspaceId: 'ws-1', url: 'https://x/docs/o1', docKind: 'private', folderId: 'f1', createdAt: '2026-01-01T00:00:00Z' },
    ]);
  });

  // Issue GL#30: `blocks` defaults to 25 per page, so a single unpaginated query silently truncated
  // every long Doc. The maximum page size isn't documented, so a short page is not trusted as the
  // last one — paging stops only on an empty page (or a repeated one, if `page` were ignored).
  it('pages doc blocks until an empty page, keeping hierarchy and position', async () => {
    const block = (id: string, parent: string | null = null) => ({
      id,
      type: 'normal_text',
      content: `{"deltaFormat":[{"insert":"${id}"}]}`,
      parent_block_id: parent,
      position: 1,
      created_at: '2026-01-01',
      updated_at: '2026-01-02',
      created_by: { id: '77' },
    });
    const fetchMock = mockFetchSequence([
      { data: { docs: [{ blocks: [block('b1'), block('b2', 'b1')] }] } },
      { data: { docs: [{ blocks: [block('b3')] }] } },
      { data: { docs: [{ blocks: [] }] } },
    ]);
    const pages = [];
    for await (const page of new HttpMondayClient('https://api.monday.com/v2', 'token-123').docBlockPages('doc-1')) pages.push(page);
    expect(pages.flat().map((b) => b.id)).toEqual(['b1', 'b2', 'b3']);
    expect(pages[0]![1]).toEqual({
      id: 'b2',
      type: 'normal_text',
      content: '{"deltaFormat":[{"insert":"b2"}]}',
      parentBlockId: 'b1',
      position: 1,
      createdAt: '2026-01-01',
      updatedAt: '2026-01-02',
      createdById: '77',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const pageArgs = fetchMock.mock.calls.map((c) => JSON.parse((c[1] as RequestInit).body as string).variables.page);
    expect(pageArgs).toEqual([1, 2, 3]);
  });

  it('stops paging doc blocks if the API returns the same page again', async () => {
    const same = { data: { docs: [{ blocks: [{ id: 'b1', type: 'normal_text', content: null, parent_block_id: null, position: 1 }] }] } };
    const fetchMock = mockFetchSequence([same, same]);
    const pages = [];
    for await (const page of new HttpMondayClient('https://api.monday.com/v2', 'token-123').docBlockPages('doc-1')) pages.push(page);
    expect(pages.flat().map((b) => b.id)).toEqual(['b1']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws when the doc is not found', async () => {
    mockFetchSequence([{ data: { docs: [] } }]);
    const iterate = async () => {
      for await (const _ of new HttpMondayClient('https://api.monday.com/v2', 'token-123').docBlockPages('doc-9')) {
        // drain
      }
    };
    await expect(iterate()).rejects.toThrow(/doc doc-9 not found/);
  });

  it('throws on GraphQL errors', async () => {
    mockFetchSequence([{ errors: [{ message: 'nope' }] }]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    await expect(client.listBoards()).rejects.toThrow(/nope/);
  });

  it('throws on a non-retryable HTTP response without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => 'unauthorized', headers: new Headers() });
    vi.stubGlobal('fetch', fetchMock);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123', { sleepFn: async () => {} });
    await expect(client.listBoards()).rejects.toThrow(/HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('HttpMondayClient retry/backoff (issue #29)', () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
  const httpStatus = (status: number, headers: Record<string, string> = {}) => ({
    ok: false,
    status,
    headers: new Headers(headers),
    text: async () => `status ${status}`,
    json: async () => ({}),
  });

  function client(fetchResponses: unknown[], sleeps: number[] = []) {
    const fetchMock = vi.fn();
    for (const r of fetchResponses) {
      if (r instanceof Error) fetchMock.mockRejectedValueOnce(r);
      else fetchMock.mockResolvedValueOnce(r);
    }
    vi.stubGlobal('fetch', fetchMock);
    const c = new HttpMondayClient('https://api.monday.com/v2', 'token-123', {
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      maxAttempts: 4,
    });
    return { c, fetchMock };
  }

  it('retries HTTP 429, honouring Retry-After', async () => {
    const sleeps: number[] = [];
    const { c, fetchMock } = client([httpStatus(429, { 'Retry-After': '7' }), ok({ data: { boards: [] } })], sleeps);
    await expect(c.listBoards()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sleeps).toContain(7000);
  });

  it('retries 5xx and network errors', async () => {
    const { c, fetchMock } = client([httpStatus(502), new TypeError('network down'), ok({ data: { boards: [] } })]);
    await expect(c.listBoards()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries complexity-budget errors, waiting retry_in_seconds', async () => {
    const sleeps: number[] = [];
    const { c } = client(
      [
        ok({ errors: [{ message: 'Complexity budget exhausted', extensions: { code: 'COMPLEXITY_BUDGET_EXHAUSTED', retry_in_seconds: 23 } }] }),
        ok({ errors: [{ message: 'Complexity budget exhausted, query cost 30001 budget remaining 18961 out of 1000000 reset in 32 seconds', extensions: { code: 'ComplexityException' } }] }),
        ok({ data: { boards: [] } }),
      ],
      sleeps,
    );
    await expect(c.listBoards()).resolves.toEqual([]);
    expect(sleeps).toContain(23000);
  });

  it('retries the HTTP-200 no-data rate-limit shape', async () => {
    const { c, fetchMock } = client([ok({ error_message: 'Rate Limit Exceeded', status_code: 429 }), ok({ data: { boards: [] } })]);
    await expect(c.listBoards()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a query that exceeds the per-query complexity cap (it can never succeed)', async () => {
    const { c, fetchMock } = client([
      ok({ errors: [{ message: 'Query has complexity of 6000000, which exceeds max complexity of 5000000', extensions: { code: 'ComplexityException' } }] }),
    ]);
    await expect(c.listBoards()).rejects.toThrow(/exceeds max complexity/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry an ordinary GraphQL error', async () => {
    const { c, fetchMock } = client([ok({ errors: [{ message: 'Field x does not exist' }] })]);
    await expect(c.listBoards()).rejects.toThrow(/does not exist/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up after maxAttempts with the last error in the message', async () => {
    const { c, fetchMock } = client([httpStatus(503), httpStatus(503), httpStatus(503), httpStatus(503)]);
    await expect(c.listBoards()).rejects.toThrow(/exhausted 4 attempts.*HTTP 503/);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('sends the bare token as Authorization', async () => {
    const fetchMock = mockFetchSequence([{ data: { boards: [] } }]);
    const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
    await client.listBoards();
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe('token-123');
  });

  // GL#30/#39: a deprecated version is silently served as the maintenance one, so pin an explicit,
  // supported version — the transport's single MONDAY_API_VERSION.
  it('pins API-Version 2026-07', async () => {
    const fetchMock = mockFetchSequence([{ data: { boards: [] } }]);
    await new HttpMondayClient('https://api.monday.com/v2', 'token-123').listBoards();
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect((init.headers as Record<string, string>)['API-Version']).toBe('2026-07');
  });

  it('reads the account daily limit, per-day usage and per-user totals from platform_api', async () => {
    const fetchMock = mockFetchSequence([
      {
        data: {
          platform_api: {
            daily_limit: { total: 10_000 },
            daily_analytics: {
              last_updated: '2026-10-27T18:57:20.555Z',
              by_day: [{ day: '2026-10-27', usage: 10_499 }],
              // A deactivated user can come back without a user object.
              by_user: [{ user: { name: 'Sandbox Integration' }, usage: 300 }, { user: null, usage: 2 }, { user: null, usage: 3 }],
            },
          },
        },
      },
    ]);
    const usage = await new HttpMondayClient('https://api.monday.com/v2', 'token-123').getDailyUsage();
    expect(usage).toEqual({
      limit: 10_000,
      lastUpdated: '2026-10-27T18:57:20.555Z',
      byDay: [{ day: '2026-10-27', usage: 10_499 }],
      byUser: { 'Sandbox Integration': 300, 'Unknown user': 5 },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // Issue GL#95: 500 is items_page's maximum. A page that turns out too big for one request (over the
  // per-query complexity cap, or too slow to answer) is fetched again at half the size.
  describe('items page size', () => {
    const rawItem = (id: string) => ({ id, name: id, state: 'active', group: null, parent_item: null, column_values: [], assets: [] });
    const capError = {
      errors: [{ message: 'Query has complexity of 6000000, which exceeds max complexity of 5000000', extensions: { code: 'ComplexityException' } }],
    };
    const bodyOf = (fetchMock: ReturnType<typeof vi.fn>, n: number) =>
      JSON.parse((fetchMock.mock.calls[n]![1] as RequestInit).body as string) as { query: string; variables: Record<string, unknown> };
    const head = (cursor: string | null) => ({
      data: { boards: [{ columns: [], groups: [], items_page: { cursor, items: [rawItem('i1')] }, updates: [] }] },
    });

    it('asks for 500 items per page, in the board head query and after it', async () => {
      const fetchMock = mockFetchSequence([head('c1'), { data: { next_items_page: { cursor: null, items: [rawItem('i2')] } } }]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
      await client.getBoardSchema('7');
      for await (const _ of client.boardItemPages('7'));
      expect(bodyOf(fetchMock, 0).variables.limit).toBe(500);
      expect(bodyOf(fetchMock, 1).variables.limit).toBe(500);
    });

    it('halves a page over the complexity cap, retries the same cursor, and keeps the smaller size for that board', async () => {
      const fetchMock = mockFetchSequence([
        head('c1'),
        capError,
        { data: { next_items_page: { cursor: 'c2', items: [rawItem('i2')] } } },
        { data: { next_items_page: { cursor: null, items: [rawItem('i3')] } } },
      ]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
      await client.getBoardSchema('7');
      const ids: string[] = [];
      for await (const page of client.boardItemPages('7')) ids.push(...page.map((i) => i.id));
      expect(ids).toEqual(['i1', 'i2', 'i3']);
      expect(bodyOf(fetchMock, 2).variables).toEqual({ cursor: 'c1', limit: 250 });
      expect(bodyOf(fetchMock, 3).variables).toEqual({ cursor: 'c2', limit: 250 });
    });

    it('halves the board head query too', async () => {
      const fetchMock = mockFetchSequence([capError, head(null)]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
      await client.getBoardSchema('7');
      expect(bodyOf(fetchMock, 1).variables.limit).toBe(250);
    });

    it('gives up at 50 items rather than shrinking forever', async () => {
      const fetchMock = mockFetchSequence([capError, capError, capError, capError, capError]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
      await expect(client.getBoardSchema('7')).rejects.toThrow(/exceeds max complexity/);
      expect(fetchMock.mock.calls.map((_, n) => bodyOf(fetchMock, n).variables.limit)).toEqual([500, 250, 125, 62, 50]);
    });

    it('does not shrink on an ordinary error', async () => {
      // The single-attempt try at 500 hands the error to the full transport, still at 500, which
      // throws it straight away.
      const fetchMock = mockFetchSequence([{ errors: [{ message: 'Field x does not exist' }] }, { errors: [{ message: 'Field x does not exist' }] }]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123');
      await expect(client.getBoardSchema('7')).rejects.toThrow(/does not exist/);
      expect(fetchMock.mock.calls.map((_, n) => bodyOf(fetchMock, n).variables.limit)).toEqual([500, 500]);
    });

    it('retries a rate limit at the same size rather than shrinking for it', async () => {
      const budget = {
        errors: [{ message: 'Complexity budget exhausted, query cost 30001 budget remaining 1 out of 1000000', extensions: { code: 'ComplexityException', retry_in_seconds: 1 } }],
      };
      const fetchMock = mockFetchSequence([budget, budget, head(null)]);
      const client = new HttpMondayClient('https://api.monday.com/v2', 'token-123', { sleepFn: async () => {} });
      await client.getBoardSchema('7');
      expect(fetchMock.mock.calls.map((_, n) => bodyOf(fetchMock, n).variables.limit)).toEqual([500, 500, 500]);
    });

    // 2026-11-20 on: a 500-item Organizations page spent all five 60 s attempts before halving, so the
    // board took 25 minutes to reach the 50 floor and ran out of its step's budget. Above the floor a
    // timeout now halves at once; only the floor gets the full retries.
    describe('a timeout', () => {
      const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
      const fetchAnswering = (answers: unknown[]) => {
        const fetchMock = vi.fn();
        for (const a of answers) {
          if (a instanceof Error) fetchMock.mockRejectedValueOnce(a);
          else fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => a });
        }
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
      };
      const limits = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map((_, n) => bodyOf(fetchMock, n).variables.limit);
      const client = () => new HttpMondayClient('https://api.monday.com/v2', 'token-123', { sleepFn: async () => {} });

      it('halves the page after the first timeout instead of retrying it', async () => {
        const fetchMock = fetchAnswering([timeout(), head(null)]);
        await client().getBoardSchema('7');
        expect(limits(fetchMock)).toEqual([500, 250]);
      });

      it('halves a later page the same way, on the same cursor', async () => {
        const fetchMock = fetchAnswering([head('c1'), timeout(), { data: { next_items_page: { cursor: null, items: [rawItem('i2')] } } }]);
        const c = client();
        await c.getBoardSchema('7');
        for await (const _ of c.boardItemPages('7'));
        expect(bodyOf(fetchMock, 1).variables).toEqual({ cursor: 'c1', limit: 500 });
        expect(bodyOf(fetchMock, 2).variables).toEqual({ cursor: 'c1', limit: 250 });
      });

      it('still retries at the 50 floor, where there is no smaller page to try', async () => {
        const fetchMock = fetchAnswering([timeout(), timeout(), timeout(), timeout(), timeout(), timeout(), head(null)]);
        await client().getBoardSchema('7');
        expect(limits(fetchMock)).toEqual([500, 250, 125, 62, 50, 50, 50]);
      });

      it('gives up at the floor after the full attempts', async () => {
        const fetchMock = fetchAnswering(Array.from({ length: 9 }, timeout));
        await expect(client().getBoardSchema('7')).rejects.toThrow(/exhausted 5 attempts — last error: request timed out/);
        expect(limits(fetchMock)).toEqual([500, 250, 125, 62, 50, 50, 50, 50, 50]);
      });
    });
  });

  // boards(ids:) returns only active boards unless told otherwise, so an archived board that
  // listBoards (state: all) had found came back as "not found" when its schema was read.
  describe('an archived board', () => {
    const answerLikeMonday = () =>
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          const { query } = JSON.parse(init.body as string) as { query: string };
          const board = query.includes('settings_str')
            ? { columns: [], groups: [] }
            : query.includes('items_page')
              ? { items_page: { cursor: null, items: [{ id: 'i1', name: 'Item', state: 'active', group: null, parent_item: null, column_values: [], assets: [] }] } }
              : { updates: [{ id: 'u1', item_id: 'i1', body: '', text_body: null, created_at: null, updated_at: null, creator_id: null, replies: [], assets: [] }] };
          return Response.json({ data: { boards: query.includes('state: all') ? [board] : [] } });
        }),
      );
    const client = () => new HttpMondayClient('https://api.monday.com/v2', 'token-123');

    it('has its schema read', async () => {
      answerLikeMonday();
      await expect(client().getBoardSchema('7')).resolves.toEqual({ columns: [], groups: [] });
    });

    it('has its items paged', async () => {
      answerLikeMonday();
      const ids: string[] = [];
      for await (const page of client().boardItemPages('7')) ids.push(...page.map((i) => i.id));
      expect(ids).toEqual(['i1']);
    });

    it('has its updates paged', async () => {
      answerLikeMonday();
      const ids: string[] = [];
      for await (const page of client().boardUpdatePages('7')) ids.push(...page.map((u) => u.id));
      expect(ids).toEqual(['u1']);
    });
  });
});
