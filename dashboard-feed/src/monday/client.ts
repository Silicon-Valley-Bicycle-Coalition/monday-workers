import { MONDAY_API_VERSION, MondayGraphQL, type MondayGraphQLOptions, type TokenProvider } from './graphql';

// One cell, reduced to what the feed needs. `text` is Monday's display text (a status label, a
// number); `date` is a date column's YYYY-MM-DD; `linkedIds` is a connect-boards column's item ids.
// Names never leave this module: a relation's display text (the donor's name) isn't kept.
export interface Cell { text: string | null; date: string | null; linkedIds: string[] }
export interface Item { id: string; cells: Map<string, Cell> }

// Read-only: the feed never writes to Monday.
export interface FeedMondayClient {
  readBoard(boardId: number, columnIds: string[]): Promise<Item[]>;
}

// A daily cron with no queue behind it: a few in-process attempts ride out a Monday blip, and
// anything longer fails the run, leaving yesterday's feed in place for the next run to replace.
const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 4, requestTimeoutMs: 30_000 };

interface RawValue { id: string; text: string | null; date?: string | null; linked_item_ids?: (string | number)[] | null }
interface RawItem { id: string; column_values: RawValue[] }
interface Page { cursor: string | null; items: RawItem[] }

const VALUES = `column_values(ids: $columnIds) { id text ... on DateValue { date } ... on BoardRelationValue { linked_item_ids } }`;
const FIELDS = `cursor items { id ${VALUES} }`;

export class HttpMondayClient implements FeedMondayClient {
  private readonly transport: MondayGraphQL;

  constructor(apiUrl: string, apiToken: string | TokenProvider, options: MondayGraphQLOptions = {}) {
    this.transport = new MondayGraphQL(apiUrl, apiToken, { ...DEFAULT_OPTIONS, ...options, apiVersion: MONDAY_API_VERSION });
  }

  async readBoard(boardId: number, columnIds: string[]): Promise<Item[]> {
    const first = await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: [ID!], $columnIds: [String!]) { boards(ids: $boardId) { items_page(limit: 500) { ${FIELDS} } } }`,
      { boardId: [String(boardId)], columnIds },
    );
    let page: Page | undefined = first.boards[0]?.items_page;
    if (!page) throw new Error(`dashboard-feed: board ${boardId} not found`);
    const items: Item[] = [];
    while (page) {
      for (const raw of page.items) items.push(toItem(raw));
      if (!page.cursor) break;
      const next: { next_items_page: Page } = await this.transport.request(
        `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: 500, cursor: $cursor) { ${FIELDS} } }`,
        { cursor: page.cursor, columnIds },
      );
      page = next.next_items_page;
    }
    return items;
  }
}

export function toItem(raw: RawItem): Item {
  const cells = new Map<string, Cell>();
  for (const v of raw.column_values) {
    const linkedIds = (v.linked_item_ids ?? []).map(String);
    cells.set(v.id, {
      // A relation's text is the linked items' names: drop it.
      text: v.linked_item_ids !== undefined || v.text === null || v.text === '' ? null : v.text,
      date: v.date ? v.date.slice(0, 10) : null,
      linkedIds,
    });
  }
  return { id: raw.id, cells };
}
