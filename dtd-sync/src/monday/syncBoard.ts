// The DTD Sync board: one item per week, the import file attached to it for staff to upload to DTD.
// Built on the shared Monday transport for GraphQL; the file upload is multipart to Monday's
// separate /v2/file endpoint, so it carries its own fetch with the same token provider and API-Version.
import type { DtdSyncConfig } from '../config';
import { MONDAY_API_VERSION, MondayApiError, MondayGraphQL, type MondayGraphQLOptions, type TokenProvider } from './graphql';

export interface SyncBoardAsset { id: string; name: string; publicUrl: string }

export interface SyncBoardClient {
  /** The live item with exactly this name, or null. */
  findItemByName(name: string): Promise<string | null>;
  /** Creates the item (not idempotent) and assigns it to the Monday user; 0 assigns nobody. */
  createWeeklyItem(name: string, ownerUserId: number): Promise<string>;
  /** True when the item's To DTD column holds a file. */
  hasToDtdFile(itemId: string): Promise<boolean>;
  uploadFile(itemId: string, columnId: string, fileName: string, csv: string): Promise<void>;
  /** A file on the board by asset id, or null when it is gone. */
  getAsset(assetId: string): Promise<SyncBoardAsset | null>;
  /** What the consumer checks before trusting a webhook's asset id: the item's name, its board and the assets in its From DTD column. Null when the item is gone. */
  getUploadContext(itemId: string, fromDtdColumnId: string): Promise<{ name: string; boardId: string; assetIds: string[] } | null>;
  setStatus(itemId: string, label: string): Promise<void>;
  postUpdate(itemId: string, body: string): Promise<void>;
  /** Items created before `dateISO` (YYYY-MM-DD), each with whether either file column holds a file. */
  itemsOlderThan(dateISO: string): Promise<{ id: string; hasFiles: boolean }[]>;
  /** Empties both file columns. */
  clearFiles(itemId: string): Promise<void>;
}

const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 3, requestTimeoutMs: 30_000 };
const MAX_PAGES = 20;

interface RawCol { id: string; value?: string | null }

// A file column's stored value is {"files":[...]}; null or an empty list means no file.
function holdsFiles(cv: RawCol | undefined): boolean {
  if (!cv?.value) return false;
  try {
    const files = (JSON.parse(cv.value) as { files?: unknown } | null)?.files;
    return Array.isArray(files) && files.length > 0;
  } catch {
    return false;
  }
}

export class HttpSyncBoardClient implements SyncBoardClient {
  private readonly transport: MondayGraphQL;
  private readonly fileUrl: string;
  private readonly tokenFor: TokenProvider;
  private readonly apiVersion: string;
  private readonly fetchFn: typeof fetch;
  private readonly board: DtdSyncConfig['dtdSyncBoard'];

  constructor(apiUrl: string, apiToken: TokenProvider, board: DtdSyncConfig['dtdSyncBoard'], options: MondayGraphQLOptions = {}) {
    this.transport = new MondayGraphQL(apiUrl, apiToken, { ...DEFAULT_OPTIONS, ...options });
    this.fileUrl = `${apiUrl.replace(/\/$/, '')}/file`;
    this.tokenFor = apiToken;
    this.apiVersion = options.apiVersion ?? MONDAY_API_VERSION;
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.board = board;
  }

  async findItemByName(name: string): Promise<string | null> {
    const data = await this.transport.request<{ items_page_by_column_values: { items: { id: string; name: string; state?: string | null }[] } }>(
      `query ($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!]!) {
        items_page_by_column_values(board_id: $boardId, limit: 100, columns: $columns) { items { id name state } }
      }`,
      { boardId: this.board.boardId, columns: [{ column_id: 'name', column_values: [name] }] },
    );
    return data.items_page_by_column_values.items.find((i) => i.name === name && i.state !== 'deleted')?.id ?? null;
  }

  async createWeeklyItem(name: string, ownerUserId: number): Promise<string> {
    const values = ownerUserId > 0 ? { [this.board.owner]: { personsAndTeams: [{ id: ownerUserId, kind: 'person' }] } } : {};
    // Not idempotent: a create that may have committed throws AmbiguousWriteError. A rerun the same
    // Monday would adopt the item by name; otherwise the orphan is left empty and its gifts roll
    // into next week's file.
    const data = await this.transport.request<{ create_item: { id: string } }>(
      `mutation ($boardId: ID!, $itemName: String!, $columnValues: JSON!) {
        create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues, create_labels_if_missing: false) { id }
      }`,
      { boardId: this.board.boardId, itemName: name, columnValues: JSON.stringify(values) },
      { idempotent: false },
    );
    return data.create_item.id;
  }

  async hasToDtdFile(itemId: string): Promise<boolean> {
    const data = await this.transport.request<{ items: { column_values: RawCol[] }[] }>(
      `query ($ids: [ID!], $columnIds: [String!]) { items(ids: $ids) { column_values(ids: $columnIds) { id value } } }`,
      { ids: [itemId], columnIds: [this.board.toDtd] },
    );
    return holdsFiles(data.items[0]?.column_values.find((c) => c.id === this.board.toDtd));
  }

  async uploadFile(itemId: string, columnId: string, fileName: string, csv: string): Promise<void> {
    if (!/^\d+$/.test(itemId)) throw new Error('monday file upload: item id must be numeric');
    // Item and column are inlined (the multipart request carries only the file as a variable);
    // the item id is checked above and the column id is JSON-quoted.
    const query = `mutation ($file: File!) { add_file_to_column(item_id: ${itemId}, column_id: ${JSON.stringify(columnId)}, file: $file) { id } }`;
    const send = async (rejected?: string): Promise<{ response: Response; token: string }> => {
      const token = rejected === undefined ? await this.tokenFor() : await this.tokenFor(rejected);
      const form = new FormData();
      form.set('query', query);
      form.set('map', JSON.stringify({ file: 'variables.file' }));
      form.set('file', new Blob([csv], { type: 'text/csv' }), fileName);
      // No Content-Type: fetch sets the multipart boundary itself.
      const response = await this.fetchFn(this.fileUrl, {
        method: 'POST',
        headers: { Authorization: token, 'API-Version': this.apiVersion },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      return { response, token };
    };
    // A 401 means the broker's token expired: ask for a fresh one once. Nothing else is retried;
    // an upload that may have committed would attach the file twice.
    let { response, token } = await send();
    if (response.status === 401) ({ response, token } = await send(token));
    const text = await response.text();
    if (!response.ok) throw new MondayApiError(`monday file upload: HTTP ${response.status}`, { httpStatus: response.status });
    type Body = { errors?: { message: string }[]; error_message?: string } | null;
    let json: Body;
    try {
      json = JSON.parse(text) as Body;
    } catch {
      throw new MondayApiError('monday file upload: response was not JSON', { httpStatus: response.status });
    }
    const failure = json?.errors?.map((e) => e.message).join('; ') || json?.error_message;
    if (failure) throw new MondayApiError(`monday file upload: ${failure}`, { httpStatus: response.status });
  }

  async getAsset(assetId: string): Promise<SyncBoardAsset | null> {
    const data = await this.transport.request<{ assets: { id: string; name: string; public_url: string }[] }>(
      `query ($ids: [ID!]!) { assets(ids: $ids) { id name public_url } }`,
      { ids: [assetId] },
    );
    const a = data.assets[0];
    return a ? { id: String(a.id), name: a.name, publicUrl: a.public_url } : null;
  }

  async getUploadContext(itemId: string, fromDtdColumnId: string): Promise<{ name: string; boardId: string; assetIds: string[] } | null> {
    const data = await this.transport.request<{ items: { name: string; board: { id: string } | null; column_values: RawCol[] }[] }>(
      `query ($ids: [ID!], $columnIds: [String!]) { items(ids: $ids) { name board { id } column_values(ids: $columnIds) { id value } } }`,
      { ids: [itemId], columnIds: [fromDtdColumnId] },
    );
    const item = data.items[0];
    if (!item) return null;
    let assetIds: string[] = [];
    try {
      const files = (JSON.parse(item.column_values.find((c) => c.id === fromDtdColumnId)?.value ?? 'null') as { files?: { assetId?: unknown }[] } | null)?.files;
      if (Array.isArray(files)) assetIds = files.map((f) => f?.assetId).filter((id): id is string | number => typeof id === 'string' || typeof id === 'number').map(String);
    } catch {
      // an unreadable column value holds no files we can vouch for
    }
    return { name: item.name, boardId: String(item.board?.id ?? ''), assetIds };
  }

  async setStatus(itemId: string, label: string): Promise<void> {
    await this.transport.request(
      `mutation ($boardId: ID!, $itemId: ID!, $columnId: String!, $label: String!) {
        change_simple_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $label, create_labels_if_missing: false) { id }
      }`,
      { boardId: this.board.boardId, itemId, columnId: this.board.status, label },
    );
  }

  async postUpdate(itemId: string, body: string): Promise<void> {
    await this.transport.request(
      `mutation ($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
      { itemId, body },
      { idempotent: false },
    );
  }

  async itemsOlderThan(dateISO: string): Promise<{ id: string; hasFiles: boolean }[]> {
    type Page = { cursor: string | null; items: { id: string; created_at: string; column_values: RawCol[] }[] };
    const columnIds = [this.board.toDtd, this.board.fromDtd];
    const out: { id: string; hasFiles: boolean }[] = [];
    let page = (await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: [ID!], $columnIds: [String!]) {
        boards(ids: $boardId) { items_page(limit: 100) { cursor items { id created_at column_values(ids: $columnIds) { id value } } } }
      }`,
      { boardId: [this.board.boardId], columnIds },
    )).boards[0]?.items_page;
    for (let n = 0; page && n < MAX_PAGES; n++) {
      for (const item of page.items) {
        if (item.created_at.slice(0, 10) < dateISO) out.push({ id: item.id, hasFiles: item.column_values.some(holdsFiles) });
      }
      if (page.cursor === null) break;
      page = (await this.transport.request<{ next_items_page: Page }>(
        `query ($cursor: String!, $columnIds: [String!]) {
          next_items_page(limit: 100, cursor: $cursor) { cursor items { id created_at column_values(ids: $columnIds) { id value } } }
        }`,
        { cursor: page.cursor, columnIds },
      )).next_items_page;
    }
    return out;
  }

  async clearFiles(itemId: string): Promise<void> {
    await this.transport.request(
      `mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues, create_labels_if_missing: false) { id }
      }`,
      {
        boardId: this.board.boardId, itemId,
        columnValues: JSON.stringify({ [this.board.toDtd]: { clear_all: true }, [this.board.fromDtd]: { clear_all: true } }),
      },
    );
  }
}
