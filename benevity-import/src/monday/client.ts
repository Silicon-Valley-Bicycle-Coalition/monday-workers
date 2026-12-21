import {
  AmbiguousWriteError,
  MONDAY_API_VERSION,
  MondayApiError,
  MondayGraphQL,
  type MondayGraphQLOptions,
  type TokenProvider,
} from './graphql';

export interface MondayItem {
  id: string;
  name: string;
}

export interface MondayItemWithText extends MondayItem {
  text: string;
}

export interface MondayAsset {
  id: string;
  name: string;
  publicUrl: string;
}

export interface MondayClient {
  findItemsByColumnValue(boardId: number, columnId: string, value: string): Promise<MondayItem[]>;
  findItemsByName(boardId: number, name: string): Promise<MondayItem[]>;
  // The items whose text column contains a string, ignoring case, each with that column's text. A
  // substring match only narrows the candidates: the caller compares the text itself.
  findItemsContainingText(boardId: number, columnId: string, value: string): Promise<MondayItemWithText[]>;
  // The ids linked from one board-relation column across several items, flattened (one request
  // per 100 items; none for an empty list).
  getLinkedItemIds(itemIds: string[], columnId: string): Promise<string[]>;
  // The ids of the items on a board whose board-relation column links to one item. Monday's
  // items_page_by_column_values refuses board-relation columns ("not yet supported as a
  // filter"), so this filters items_page with query_params and follows the cursor.
  findItemsLinkedTo(boardId: number, columnId: string, linkedItemId: string): Promise<string[]>;
  // Each item's label in one status column, keyed by item id (null when unset); one request per
  // 100 items, none for an empty list.
  getStatusLabels(itemIds: string[], columnId: string): Promise<Map<string, string | null>>;
  createItem(
    boardId: number,
    itemName: string,
    columnValues: Record<string, unknown>,
    groupId?: string
  ): Promise<MondayItem>;
  changeColumnValues(boardId: number, itemId: string, columnValues: Record<string, unknown>): Promise<void>;
  // Archive, not delete: reversible from the board's archive if it was ever the wrong item.
  archiveItem(itemId: string): Promise<void>;
  fetchAsset(assetId: string): Promise<MondayAsset>;
  // The board an item lives on and the ids of the assets in one of its file columns; null when
  // the item doesn't exist. Lets the upload webhook refuse an asset id that isn't in the Uploads
  // board's file column (GL#106).
  fetchItemAssets(itemId: string, fileColumnId: string): Promise<{ boardId: string; assetIds: string[] } | null>;
  // The board an item lives on and its label in one status column (null when unset); null when
  // the item doesn't exist. Lets the retry webhook confirm the item really is a worklist item at
  // Retry before replaying it, rather than trusting the payload's label and item id.
  fetchItemStatus(itemId: string, columnId: string): Promise<{ boardId: string; label: string | null } | null>;
  // Uploads bytes into one of an item's file columns and returns the new asset's id. Not
  // idempotent: on a 5xx or timeout it throws AmbiguousWriteError, so the caller re-checks
  // fetchItemAssets before trying again.
  addFileToColumn(itemId: string, columnId: string, fileName: string, bytes: Uint8Array): Promise<{ assetId: string }>;
}

// Monday's file upload is a separate multipart endpoint, not part of the GraphQL transport.
const FILE_UPLOAD_TIMEOUT_MS = 30_000;

// API-Version comes from the transport's single pin (MONDAY_API_VERSION in graphql.ts, GL#39).
// Queue-consumer tuning (GL#35): a few quick in-process retries ride out a Monday blip or the
// per-minute complexity budget; anything longer fails the message, and the consumer's own
// backoff (1 minute doubling to an hour — retryDelaySeconds in flags.ts) takes over rather than holding a batch.
// items(ids:) accepts at most 100 ids per call.
const ITEMS_BATCH_SIZE = 100;
// Monday's largest items_page / next_items_page page.
const ITEMS_PAGE_SIZE = 500;

const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 3, requestTimeoutMs: 20_000 };

export class HttpMondayClient implements MondayClient {
  private readonly transport: MondayGraphQL;
  private readonly apiUrl: string;
  private readonly tokenFor: TokenProvider;
  // Only a provider can mint a different token after a 401 (mirrors MondayGraphQL).
  private readonly refreshable: boolean;
  private readonly apiVersion: string;
  private readonly fetchFn: typeof fetch;

  // A fixed token, or the MONDAY_AUTH broker's provider (tokenProviderFor) — passed through to
  // MondayGraphQL, which re-asks a provider once on a 401.
  constructor(apiUrl: string, apiToken: string | TokenProvider, options: MondayGraphQLOptions = {}) {
    this.transport = new MondayGraphQL(apiUrl, apiToken, { ...DEFAULT_OPTIONS, ...options });
    this.apiUrl = apiUrl;
    this.tokenFor = typeof apiToken === 'function' ? apiToken : async () => apiToken;
    this.refreshable = typeof apiToken === 'function';
    this.apiVersion = options.apiVersion ?? MONDAY_API_VERSION;
    // Looked up per call: a stored native fetch invoked as a method throws "Illegal invocation".
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  }

  async addFileToColumn(
    itemId: string,
    columnId: string,
    fileName: string,
    bytes: Uint8Array
  ): Promise<{ assetId: string }> {
    // Monday's documented multipart shape: the ids inline as literals and the file as the one
    // variable, so only `query` and `variables[file]` are sent. Inlined, so checked first: both
    // come from D1 and config, but nothing reaches the mutation text unchecked.
    if (!/^\d+$/.test(itemId)) throw new Error('monday file upload: item id is not numeric');
    if (!/^[a-z0-9_]+$/.test(columnId)) throw new Error('monday file upload: column id is not [a-z0-9_]');
    const form = new FormData();
    form.set(
      'query',
      `mutation ($file: File!) { add_file_to_column (item_id: ${itemId}, column_id: ${JSON.stringify(columnId)}, file: $file) { id } }`
    );
    form.set('variables[file]', new Blob([new Uint8Array(bytes)], { type: 'text/csv' }), fileName);

    // A 401 on a broker token (expired or revoked) re-asks the provider once with the token Monday
    // rejected, as the GraphQL transport does; a fixed token would only fail again. A 401 is
    // refused before the upload runs, so the retry can't duplicate the file.
    let response: Response;
    let rejected: string | undefined;
    for (;;) {
      const token = rejected === undefined ? await this.tokenFor() : await this.tokenFor(rejected);
      try {
        // No Content-Type: fetch sets the multipart boundary itself.
        response = await this.fetchFn(`${this.apiUrl}/file`, {
          method: 'POST',
          headers: { Authorization: token, 'API-Version': this.apiVersion },
          body: form,
          signal: AbortSignal.timeout(FILE_UPLOAD_TIMEOUT_MS),
        });
      } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        throw new AmbiguousWriteError(
          `monday file upload: ${timedOut ? `timed out after ${FILE_UPLOAD_TIMEOUT_MS}ms` : `network error: ${String(err)}`}`
        );
      }
      if (response.status === 401 && this.refreshable && rejected === undefined) {
        await response.body?.cancel();
        rejected = token;
        continue;
      }
      break;
    }

    if (!response.ok) {
      const details = { httpStatus: response.status };
      if (response.status >= 500) throw new AmbiguousWriteError(`monday file upload: HTTP ${response.status}`, details);
      const retryAfter = Number(response.headers?.get('Retry-After'));
      throw new MondayApiError(`monday file upload: HTTP ${response.status}`, {
        ...details,
        ...(response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      });
    }

    let json: { data?: { add_file_to_column?: { id?: string | number | null } }; errors?: { message: string }[] };
    try {
      json = (await response.json()) as typeof json;
    } catch (err) {
      // Monday answered 2xx, so the upload probably landed.
      throw new AmbiguousWriteError(`monday file upload: unreadable response body: ${String(err)}`, {
        httpStatus: response.status,
      });
    }
    if (json.errors && json.errors.length > 0) {
      throw new MondayApiError(`monday file upload: ${json.errors.map((e) => e.message).join('; ')}`, {
        httpStatus: response.status,
      });
    }
    const id = json.data?.add_file_to_column?.id;
    if (id === undefined || id === null || id === '') {
      throw new AmbiguousWriteError('monday file upload: response contained no asset id', { httpStatus: response.status });
    }
    return { assetId: String(id) };
  }

  async findItemsByColumnValue(boardId: number, columnId: string, value: string): Promise<MondayItem[]> {
    const data = await this.transport.request<{ items_page_by_column_values: { items: MondayItem[] } }>(
      `query ($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!]!) {
        items_page_by_column_values(board_id: $boardId, columns: $columns) {
          items { id name }
        }
      }`,
      { boardId, columns: [{ column_id: columnId, column_values: [value] }] }
    );
    return data.items_page_by_column_values.items;
  }

  // Monday's item name is filterable through the same items_page_by_column_values query using
  // the reserved column_id "name" — no separate query shape needed.
  findItemsByName(boardId: number, name: string): Promise<MondayItem[]> {
    return this.findItemsByColumnValue(boardId, 'name', name);
  }

  async findItemsContainingText(boardId: number, columnId: string, value: string): Promise<MondayItemWithText[]> {
    interface Page {
      cursor: string | null;
      items: { id: string; name: string; column_values: { text: string | null }[] }[];
    }
    const found: MondayItemWithText[] = [];
    const first = await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: ID!, $query: ItemsQuery, $columnIds: [String!]) {
        boards(ids: [$boardId]) {
          items_page(limit: ${ITEMS_PAGE_SIZE}, query_params: $query) {
            cursor
            items { id name column_values(ids: $columnIds) { text } }
          }
        }
      }`,
      {
        boardId,
        query: { rules: [{ column_id: columnId, compare_value: value, operator: 'contains_text' }] },
        columnIds: [columnId],
      }
    );
    let page = first.boards[0]?.items_page;
    while (page) {
      found.push(
        ...page.items.map((item) => ({ id: String(item.id), name: item.name, text: item.column_values[0]?.text ?? '' }))
      );
      if (!page.cursor) break;
      const next: { next_items_page: Page } = await this.transport.request<{ next_items_page: Page }>(
        `query ($cursor: String!, $columnIds: [String!]) {
          next_items_page(limit: ${ITEMS_PAGE_SIZE}, cursor: $cursor) {
            cursor
            items { id name column_values(ids: $columnIds) { text } }
          }
        }`,
        { cursor: page.cursor, columnIds: [columnId] }
      );
      page = next.next_items_page;
    }
    return found;
  }

  async getLinkedItemIds(itemIds: string[], columnId: string): Promise<string[]> {
    const linked: string[] = [];
    for (let i = 0; i < itemIds.length; i += ITEMS_BATCH_SIZE) {
      const ids = itemIds.slice(i, i + ITEMS_BATCH_SIZE);
      const data = await this.transport.request<{
        items: { column_values: { linked_item_ids?: string[] }[] }[];
      }>(
        // limit: without it items(ids:) returns at most 25 (Monday's default page size).
        `query ($ids: [ID!], $columnId: [String!]) {
          items(ids: $ids, limit: ${ITEMS_BATCH_SIZE}) {
            column_values(ids: $columnId) {
              ... on BoardRelationValue { linked_item_ids }
            }
          }
        }`,
        { ids, columnId: [columnId] }
      );
      for (const item of data.items) linked.push(...(item.column_values[0]?.linked_item_ids ?? []));
    }
    return linked;
  }

  async findItemsLinkedTo(boardId: number, columnId: string, linkedItemId: string): Promise<string[]> {
    const ids: string[] = [];
    const first = await this.transport.request<{
      boards: { items_page: { cursor: string | null; items: { id: string }[] } }[];
    }>(
      `query ($boardId: ID!, $query: ItemsQuery) {
        boards(ids: [$boardId]) {
          items_page(limit: ${ITEMS_PAGE_SIZE}, query_params: $query) {
            cursor
            items { id }
          }
        }
      }`,
      {
        boardId,
        query: { rules: [{ column_id: columnId, compare_value: [Number(linkedItemId)], operator: 'any_of' }] },
      }
    );
    const page = first.boards[0]?.items_page;
    if (!page) return ids;
    ids.push(...page.items.map((item) => String(item.id)));
    let cursor = page.cursor;
    while (cursor) {
      const next = await this.transport.request<{
        next_items_page: { cursor: string | null; items: { id: string }[] };
      }>(
        `query ($cursor: String!) {
          next_items_page(limit: ${ITEMS_PAGE_SIZE}, cursor: $cursor) {
            cursor
            items { id }
          }
        }`,
        { cursor }
      );
      ids.push(...next.next_items_page.items.map((item) => String(item.id)));
      cursor = next.next_items_page.cursor;
    }
    return ids;
  }

  async getStatusLabels(itemIds: string[], columnId: string): Promise<Map<string, string | null>> {
    const labels = new Map<string, string | null>();
    for (let i = 0; i < itemIds.length; i += ITEMS_BATCH_SIZE) {
      const ids = itemIds.slice(i, i + ITEMS_BATCH_SIZE);
      const data = await this.transport.request<{
        items: { id: string; column_values: { label?: string | null }[] }[];
      }>(
        `query ($ids: [ID!], $columnId: [String!]) {
          items(ids: $ids, limit: ${ITEMS_BATCH_SIZE}) {
            id
            column_values(ids: $columnId) {
              ... on StatusValue { label }
            }
          }
        }`,
        { ids, columnId: [columnId] }
      );
      for (const item of data.items) labels.set(String(item.id), item.column_values[0]?.label ?? null);
    }
    return labels;
  }

  async createItem(
    boardId: number,
    itemName: string,
    columnValues: Record<string, unknown>,
    groupId?: string
  ): Promise<MondayItem> {
    // Not idempotent: a create that may have committed (5xx, timeout) throws AmbiguousWriteError
    // instead of retrying in-process; the consumer's retry re-runs the lookup-then-create path
    // (gifts by Benevity Transaction ID, worklist items by key), which adopts it if it landed.
    const data = await this.transport.request<{ create_item: MondayItem }>(
      `mutation ($boardId: ID!, $itemName: String!, $columnValues: JSON!, $groupId: String) {
        create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues, group_id: $groupId) {
          id name
        }
      }`,
      { boardId, itemName, columnValues: JSON.stringify(columnValues), groupId: groupId ?? null },
      { idempotent: false }
    );
    return data.create_item;
  }

  async changeColumnValues(boardId: number, itemId: string, columnValues: Record<string, unknown>): Promise<void> {
    await this.transport.request<{ change_multiple_column_values: MondayItem }>(
      `mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues) {
          id
        }
      }`,
      { boardId, itemId, columnValues: JSON.stringify(columnValues) }
    );
  }

  async archiveItem(itemId: string): Promise<void> {
    await this.transport.request<{ archive_item: { id: string } }>(
      `mutation ($itemId: ID!) {
        archive_item(item_id: $itemId) { id }
      }`,
      { itemId }
    );
  }

  async fetchAsset(assetId: string): Promise<MondayAsset> {
    const data = await this.transport.request<{ assets: { id: string; name: string; public_url: string }[] }>(
      `query ($assetIds: [ID!]!) {
        assets(ids: $assetIds) { id name public_url }
      }`,
      { assetIds: [assetId] }
    );
    const asset = data.assets[0];
    if (!asset) {
      throw new Error(`monday API: asset "${assetId}" not found`);
    }
    return { id: asset.id, name: asset.name, publicUrl: asset.public_url };
  }

  async fetchItemAssets(itemId: string, fileColumnId: string): Promise<{ boardId: string; assetIds: string[] } | null> {
    const data = await this.transport.request<{
      items: {
        board: { id: string } | null;
        column_values: { files?: { asset_id?: string | number }[] | null }[] | null;
      }[];
    }>(
      `query ($itemIds: [ID!]!, $columnIds: [String!]) {
        items(ids: $itemIds) {
          board { id }
          column_values(ids: $columnIds) {
            ... on FileValue { files { ... on FileAssetValue { asset_id } } }
          }
        }
      }`,
      { itemIds: [itemId], columnIds: [fileColumnId] }
    );
    const item = data.items[0];
    if (!item?.board) return null;
    const assetIds = (item.column_values ?? [])
      .flatMap((value) => value.files ?? [])
      .flatMap((file) => (file.asset_id === undefined ? [] : [String(file.asset_id)]));
    return { boardId: String(item.board.id), assetIds };
  }

  async fetchItemStatus(itemId: string, columnId: string): Promise<{ boardId: string; label: string | null } | null> {
    const data = await this.transport.request<{
      items: { board: { id: string } | null; column_values: { label?: string | null }[] | null }[];
    }>(
      `query ($itemIds: [ID!]!, $columnIds: [String!]) {
        items(ids: $itemIds) {
          board { id }
          column_values(ids: $columnIds) {
            ... on StatusValue { label }
          }
        }
      }`,
      { itemIds: [itemId], columnIds: [columnId] }
    );
    const item = data.items[0];
    if (!item?.board) return null;
    return { boardId: String(item.board.id), label: item.column_values?.[0]?.label ?? null };
  }
}
