import { MONDAY_API_VERSION, MondayGraphQL, type MondayGraphQLOptions, type TokenProvider } from './graphql';
import type { ReportConfig } from '../config';
import type { Registration } from '../count';

export interface TrackerRow { itemId: string; eventIds: string[]; funder: string; status: string | null }
export interface EventRow { id: string; name: string; date: string | null; program: string | null; status: string | null }

// Read-only: the report never writes to Monday.
export interface ReportMondayClient {
  readTracker(): Promise<TrackerRow[]>;
  readEvents(): Promise<EventRow[]>;
  readRegistrations(eventIds: string[]): Promise<Registration[]>;
}

// A staff member is waiting on the page: two attempts, then an error they can retry past.
const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 2, requestTimeoutMs: 20_000 };
const PAGE = 500;
// Event ids per registrations query: one any_of rule on the Event link column.
const EVENT_CHUNK = 50;
// An empty Funder cell reads as Other in the tracker (label id 5), so blank is Other here too.
const BLANK_FUNDER = 'Other';

interface RawCell { id: string; text: string | null; linked_item_ids?: string[] }
interface RawItem { id: string; name: string; column_values: RawCell[] }
interface Page { cursor: string | null; items: RawItem[] }
interface Rule { column_id: string; compare_value: unknown[]; operator: string }

const FIELDS = 'cursor items { id name column_values(ids: $columnIds) { id text ... on BoardRelationValue { linked_item_ids } } }';

export class HttpMondayClient implements ReportMondayClient {
  private readonly transport: MondayGraphQL;
  private readonly config: ReportConfig;

  constructor(config: ReportConfig, apiToken: string | TokenProvider, options: MondayGraphQLOptions = {}) {
    this.config = config;
    this.transport = new MondayGraphQL(config.monday.apiUrl, apiToken, { ...DEFAULT_OPTIONS, ...options, apiVersion: MONDAY_API_VERSION });
  }

  async readTracker(): Promise<TrackerRow[]> {
    const t = this.config.tracker;
    const items = await this.readAll(t.boardId, [t.eventLinkColumn, t.funderColumn, t.statusColumn]);
    return items.map((item) => {
      const cells = cellMap(item);
      return {
        itemId: item.id,
        eventIds: cells.get(t.eventLinkColumn)?.linked_item_ids ?? [],
        funder: text(cells, t.funderColumn) ?? BLANK_FUNDER,
        status: text(cells, t.statusColumn),
      };
    });
  }

  async readEvents(): Promise<EventRow[]> {
    const e = this.config.events;
    const items = await this.readAll(e.boardId, [e.dateColumn, e.programColumn, e.statusColumn]);
    return items.map((item) => {
      const cells = cellMap(item);
      return { id: item.id, name: item.name, date: text(cells, e.dateColumn), program: text(cells, e.programColumn), status: text(cells, e.statusColumn) };
    });
  }

  async readRegistrations(eventIds: string[]): Promise<Registration[]> {
    const r = this.config.registrations;
    const columnIds = [r.eventLinkColumn, r.attendeeLinkColumn, r.emailColumn, r.nameColumn, r.attendanceColumn, r.roleColumn, r.zipColumn];
    const wanted = new Set(eventIds);
    const out: Registration[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < eventIds.length; i += EVENT_CHUNK) {
      const chunk = eventIds.slice(i, i + EVENT_CHUNK).map(Number);
      const rule: Rule = { column_id: r.eventLinkColumn, compare_value: chunk, operator: 'any_of' };
      for (const item of await this.readAll(r.boardId, columnIds, [rule])) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        const cells = cellMap(item);
        // A row linked to several events (never by the feed, possibly by hand) counts at the first wanted one.
        const eventId = (cells.get(r.eventLinkColumn)?.linked_item_ids ?? []).find((id) => wanted.has(id));
        if (eventId === undefined) continue;
        out.push({
          id: item.id,
          eventId,
          attendance: text(cells, r.attendanceColumn),
          role: text(cells, r.roleColumn),
          personId: cells.get(r.attendeeLinkColumn)?.linked_item_ids?.[0] ?? null,
          email: text(cells, r.emailColumn),
          name: text(cells, r.nameColumn),
          zip: text(cells, r.zipColumn),
        });
      }
    }
    return out;
  }

  private async readAll(boardId: number, columnIds: string[], rules: Rule[] = []): Promise<RawItem[]> {
    const params = rules.length ? ', query_params: $params' : '';
    const paramsVar = rules.length ? ', $params: ItemsQuery' : '';
    const first = await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: [ID!], $columnIds: [String!]${paramsVar}) { boards(ids: $boardId) { items_page(limit: ${PAGE}${params}) { ${FIELDS} } } }`,
      { boardId: [String(boardId)], columnIds, ...(rules.length ? { params: { rules } } : {}) },
    );
    const board = first.boards[0];
    if (!board) throw new Error(`attendance-report: board ${boardId} not found`);
    let page: Page = board.items_page;
    const items = [...page.items];
    while (page.cursor) {
      const next: { next_items_page: Page } = await this.transport.request(
        `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: ${PAGE}, cursor: $cursor) { ${FIELDS} } }`,
        { cursor: page.cursor, columnIds },
      );
      page = next.next_items_page;
      items.push(...page.items);
    }
    return items;
  }
}

const cellMap = (item: RawItem) => new Map(item.column_values.map((c) => [c.id, c]));

function text(cells: Map<string, RawCell>, id: string): string | null {
  const v = cells.get(id)?.text;
  return v === null || v === undefined || v.trim() === '' ? null : v.trim();
}
