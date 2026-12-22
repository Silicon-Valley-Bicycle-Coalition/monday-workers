import { linkedItemId } from '../util/itemId';
import { MondayGraphQL, type MondayGraphQLOptions, type TokenProvider } from './graphql';

export interface MondayItem {
  id: string;
}

export interface WriteOptions {
  // Monday's create_labels_if_missing: a status or dropdown label not on the column yet is created.
  createLabelsIfMissing?: boolean;
}

export interface MondayClient {
  findItemByColumnValue(boardId: number, columnId: string, value: string): Promise<MondayItem | null>;
  // Every item whose columns all hold the given values (items_page_by_column_values; `name` is the
  // item name), with the requested columns as getItems reads them.
  findItemsByColumnValues(boardId: number, match: { columnId: string; value: string }[], columnIds: string[]): Promise<MondayItemColumns[]>;
  createItem(boardId: number, itemName: string, columnValues: Record<string, unknown>, options?: WriteOptions): Promise<MondayItem>;
  // A subitem under an item (create_subitem). Not idempotent, like createItem: the caller looks it up
  // by a key column first. Optional so fakes needn't have it.
  createSubitem?(parentItemId: string, itemName: string, columnValues: Record<string, unknown>): Promise<MondayItem>;
  changeColumnValues(boardId: number, itemId: string, columnValues: Record<string, unknown>, options?: WriteOptions): Promise<void>;
  // The id of the board's dropdown with this title and description, created when there is none.
  // Optional so fakes needn't have it.
  ensureDropdownColumn?(boardId: number, title: string, description: string): Promise<string>;
  // Every active item on a board with the requested columns. Optional so fakes needn't have it.
  listBoardItems?(boardId: number, columnIds: string[]): Promise<MondayItemColumns[]>;
  // Item names, state, and the `text` (blank -> '') and raw stored `value` (JSON string, or null when
  // the cell is empty) of the requested columns. Read a status column with statusText, never its
  // text: Monday shows label id 5's text for an EMPTY status cell. items(ids:) also
  // returns archived and deleted items, so callers must check `state === 'active'` (isActive) rather
  // than treat an omitted id as the only way an item can be gone; an id Monday has purged is omitted.
  getItems(boardId: number, itemIds: string[], columnIds: string[]): Promise<MondayItemColumns[]>;
  // An update (comment) on an item's page (create_update). Not retried: a retry after an
  // ambiguous failure could post it twice.
  postUpdate(itemId: string, body: string): Promise<void>;
  // One Emails & Activities entry. Not idempotent, and an entry can't be looked up to dedupe.
  createTimelineItem(input: TimelineItemInput): Promise<string>;
}

// One Emails & Activities entry (create_timeline_item).
export interface TimelineItemInput {
  itemId: string;
  customActivityId: string;
  title: string;
  summary: string;
  content: string;
  timestamp: string;
}

export interface MondayItemColumns {
  id: string;
  name: string;
  // Monday's item state: 'active', 'archived' or 'deleted'.
  state: string;
  // Each requested column's text — for text-like columns (email, names, link text).
  columns: Record<string, string>;
  // Each requested column's raw stored value: a JSON string, or null for an empty cell.
  values: Record<string, string | null>;
}

// A status cell's label, or '' when the cell is empty. Monday's `text` for an EMPTY status cell is
// label id 5's text (its empty-cell default), so a real label at id 5 makes every blank cell read
// as labelled; only the stored value tells them apart — null, or no numeric label index, is blank.
export function statusText(item: MondayItemColumns, columnId: string): string {
  const raw = item.values[columnId];
  if (raw === null || raw === undefined || raw.trim() === '') return '';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return '';
  }
  if (typeof parsed !== 'object' || parsed === null || typeof (parsed as { index?: unknown }).index !== 'number') return '';
  return (item.columns[columnId] ?? '').trim();
}

export function isActive(item: MondayItemColumns | undefined): item is MondayItemColumns {
  return item !== undefined && item.state === 'active';
}

interface RawItem {
  id: string;
  name: string;
  state: string;
  column_values: { id: string; text: string | null; value: string | null; linked_item_ids?: string[] }[];
}

// $columnIds is the query's own variable.
const ITEM_FIELDS = 'id name state column_values(ids: $columnIds) { id text value ... on BoardRelationValue { linked_item_ids } }';

function toItemColumns(item: RawItem): MondayItemColumns {
  return {
    id: item.id,
    name: item.name,
    state: item.state,
    // A linked board_relation cell has no text or value, only linked_item_ids: expose them as
    // comma-joined ids ('' when none) so every caller's blank check on a link column holds.
    columns: Object.fromEntries(item.column_values.map((c) => [c.id, Array.isArray(c.linked_item_ids) ? c.linked_item_ids.join(',') : (c.text ?? '')])),
    values: Object.fromEntries(item.column_values.map((c) => [c.id, c.value ?? null])),
  };
}

// items(ids:) accepts at most 100 ids per call.
const ITEMS_BATCH_SIZE = 100;

// API-Version comes from the transport's single pin (MONDAY_API_VERSION in graphql.ts, GL#39).
// Queue-consumer tuning (GL#35): a few quick in-process retries ride out a Monday blip or the
// per-minute complexity budget; anything longer fails the message, and the consumer's own
// backoff (1 minute doubling to an hour — retryDelaySeconds in flags.ts) takes over rather than holding a batch.
const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 3, requestTimeoutMs: 20_000 };

export class HttpMondayClient implements MondayClient {
  private readonly transport: MondayGraphQL;

  // A fixed token, or the MONDAY_AUTH broker's provider (tokenProviderFor) — passed through to
  // MondayGraphQL, which re-asks a provider once on a 401.
  constructor(apiUrl: string, apiToken: string | TokenProvider, options: MondayGraphQLOptions = {}) {
    this.transport = new MondayGraphQL(apiUrl, apiToken, { ...DEFAULT_OPTIONS, ...options });
  }

  async findItemByColumnValue(boardId: number, columnId: string, value: string): Promise<MondayItem | null> {
    const data = await this.transport.request<{ items_page_by_column_values: { items: MondayItem[] } }>(
      `query ($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!]!) {
        items_page_by_column_values(board_id: $boardId, columns: $columns) {
          items { id }
        }
      }`,
      { boardId, columns: [{ column_id: columnId, column_values: [value] }] }
    );
    const items = data.items_page_by_column_values.items;
    return items.length > 0 ? (items[0] as MondayItem) : null;
  }

  async findItemsByColumnValues(boardId: number, match: { columnId: string; value: string }[], columnIds: string[]): Promise<MondayItemColumns[]> {
    type Page = { cursor: string | null; items: RawItem[] };
    const fields = `cursor items { ${ITEM_FIELDS} }`;
    const columns = match.map(({ columnId, value }) => ({ column_id: columnId, column_values: [value] }));
    const result: MondayItemColumns[] = [];
    let page = (await this.transport.request<{ items_page_by_column_values: Page }>(
      `query ($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!]!, $columnIds: [String!]) {
        items_page_by_column_values(board_id: $boardId, columns: $columns, limit: 500) { ${fields} }
      }`,
      { boardId, columns, columnIds }
    )).items_page_by_column_values;
    for (;;) {
      result.push(...page.items.map(toItemColumns));
      if (page.cursor === null) return result;
      page = (await this.transport.request<{ next_items_page: Page }>(
        `query ($cursor: String!, $columnIds: [String!]) { next_items_page(cursor: $cursor, limit: 500) { ${fields} } }`,
        { cursor: page.cursor, columnIds }
      )).next_items_page;
    }
  }

  async createItem(boardId: number, itemName: string, columnValues: Record<string, unknown>, options: WriteOptions = {}): Promise<MondayItem> {
    // Not idempotent: a create that may have committed (5xx, timeout) throws AmbiguousWriteError
    // instead of retrying in-process; the consumer's retry re-runs the lookup-then-create path,
    // which adopts the item by its Eventbrite Order ID if the first create did land.
    const data = await this.transport.request<{ create_item: MondayItem }>(
      `mutation ($boardId: ID!, $itemName: String!, $columnValues: JSON!) {
        create_item(board_id: $boardId, item_name: $itemName, column_values: $columnValues${options.createLabelsIfMissing ? ', create_labels_if_missing: true' : ''}) {
          id
        }
      }`,
      { boardId, itemName, columnValues: JSON.stringify(columnValues) },
      { idempotent: false }
    );
    return data.create_item;
  }

  async createSubitem(parentItemId: string, itemName: string, columnValues: Record<string, unknown>): Promise<MondayItem> {
    const data = await this.transport.request<{ create_subitem: MondayItem }>(
      `mutation ($parentItemId: ID!, $itemName: String!, $columnValues: JSON!) {
        create_subitem(parent_item_id: $parentItemId, item_name: $itemName, column_values: $columnValues) {
          id
        }
      }`,
      { parentItemId, itemName, columnValues: JSON.stringify(columnValues) },
      { idempotent: false }
    );
    return data.create_subitem;
  }

  async changeColumnValues(boardId: number, itemId: string, columnValues: Record<string, unknown>, options: WriteOptions = {}): Promise<void> {
    await this.transport.request<{ change_multiple_column_values: MondayItem }>(
      `mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues${options.createLabelsIfMissing ? ', create_labels_if_missing: true' : ''}) {
          id
        }
      }`,
      { boardId, itemId, columnValues: JSON.stringify(columnValues) }
    );
  }

  // Looked up first: create_column isn't idempotent, and the caller may have lost the id of one it made.
  // The description must match too, so a dropdown staff made under the same title is never taken over.
  async ensureDropdownColumn(boardId: number, title: string, description: string): Promise<string> {
    const { boards } = await this.transport.request<{ boards: { columns: { id: string; title: string; description: string | null }[] }[] }>(
      `query ($boardId: ID!) { boards(ids: [$boardId]) { columns(types: [dropdown]) { id title description } } }`,
      { boardId }
    );
    if (boards[0] === undefined) throw new Error(`Monday returned no board ${boardId}; no column made`);
    const existing = boards[0].columns.find((column) => column.title === title && column.description === description);
    if (existing !== undefined) return existing.id;
    const data = await this.transport.request<{ create_column: { id: string } }>(
      `mutation ($boardId: ID!, $title: String!, $description: String) {
        create_column(board_id: $boardId, title: $title, column_type: dropdown, description: $description) {
          id
        }
      }`,
      { boardId, title, description },
      { idempotent: false }
    );
    return data.create_column.id;
  }

  async getItems(_boardId: number, itemIds: string[], columnIds: string[]): Promise<MondayItemColumns[]> {
    const result: MondayItemColumns[] = [];
    for (let i = 0; i < itemIds.length; i += ITEMS_BATCH_SIZE) {
      const data = await this.transport.request<{ items: RawItem[] | null }>(
        // limit: without it items(ids:) returns at most 25 (Monday's default page size).
        `query ($ids: [ID!], $columnIds: [String!]) { items(ids: $ids, limit: ${ITEMS_BATCH_SIZE}) { ${ITEM_FIELDS} } }`,
        { ids: itemIds.slice(i, i + ITEMS_BATCH_SIZE), columnIds }
      );
      result.push(...(data.items ?? []).map(toItemColumns));
    }
    return result;
  }

  // Every active item on a board with the requested columns, paged 500 at a time. The
  // consumer reads only the short question list this way; the other whole boards are the cron sweeps'.
  listBoardItems(boardId: number, columnIds: string[]): Promise<MondayItemColumns[]> {
    return this.listItems(boardId, columnIds, null);
  }

  // Every active item whose connect column links to the given item.
  listItemsLinkedTo(boardId: number, linkColumn: string, itemId: string, columnIds: string[]): Promise<MondayItemColumns[]> {
    return this.listItems(boardId, columnIds, {
      rules: [{ column_id: linkColumn, compare_value: [linkedItemId(itemId)], operator: 'any_of' }],
    });
  }

  private async listItems(boardId: number, columnIds: string[], params: Record<string, unknown> | null): Promise<MondayItemColumns[]> {
    type Page = { cursor: string | null; items: RawItem[] };
    const fields = `cursor items { ${ITEM_FIELDS} }`;
    const result: MondayItemColumns[] = [];
    let page: Page | undefined = (await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: ID!, $columnIds: [String!], $params: ItemsQuery) { boards(ids: [$boardId]) { items_page(limit: 500, query_params: $params) { ${fields} } } }`,
      { boardId, columnIds, params }
    )).boards[0]?.items_page;
    // Never an empty list: a caller would take it for a board with nothing on it.
    if (page === undefined) throw new Error(`Monday returned no board ${boardId}; nothing read`);
    for (;;) {
      result.push(...page.items.map(toItemColumns));
      if (page.cursor === null) return result;
      page = (await this.transport.request<{ next_items_page: Page }>(
        `query ($cursor: String!, $columnIds: [String!]) { next_items_page(cursor: $cursor, limit: 500) { ${fields} } }`,
        { cursor: page.cursor, columnIds }
      )).next_items_page;
    }
  }

  async postUpdate(itemId: string, body: string): Promise<void> {
    await this.transport.request<{ create_update: { id: string } }>(
      `mutation ($itemId: ID!, $body: String!) {
        create_update(item_id: $itemId, body: $body) {
          id
        }
      }`,
      { itemId, body },
      { idempotent: false }
    );
  }

  async createTimelineItem(input: TimelineItemInput): Promise<string> {
    const data = await this.transport.request<{ create_timeline_item: { id: string } }>(
      `mutation ($itemId: ID!, $customActivityId: String!, $title: String!, $summary: String, $content: String, $timestamp: ISO8601DateTime!) {
        create_timeline_item(item_id: $itemId, custom_activity_id: $customActivityId, title: $title, summary: $summary, content: $content, timestamp: $timestamp) {
          id
        }
      }`,
      { ...input },
      { idempotent: false }
    );
    return data.create_timeline_item.id;
  }
}
