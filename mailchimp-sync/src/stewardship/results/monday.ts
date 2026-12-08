// Monday reads and writes for the member email results board: the gifts and event registrations the
// numbers join to, the board's own items and groups, and the row writes. Reads page with items_page /
// next_items_page. Gifts are filtered server-side on the Date column (the same rules report-digests
// runs on this board, so years of imported gifts aren't paged every run) and again in code, so an
// over-wide filter is harmless. Registrations are filtered in code only: a `__creation_log__` filter
// is less proven in this repo and that board is small. The only ids read are People item ids and the
// amounts, dates and labels; no email address or name is read.
import type { EmailResultsConfig } from '../../types';
import type { StewardshipRequest } from '../run';
import type { Gift, Registration, ResultRow } from './compute';

const PAGE = 500;
interface RawValue { id: string; text: string | null; linked_item_ids?: string[] }
interface RawItem { id: string; created_at?: string; column_values: RawValue[] }
interface ItemsPage<I> { cursor: string | null; items: I[] }

export interface EmailResultsMonday {
  readGifts(cfg: EmailResultsConfig, fromDate: string, toDate: string): Promise<Gift[]>;
  readRegistrations(cfg: EmailResultsConfig, fromIso: string, toIso: string): Promise<Registration[]>;
  // groups: title to id, in the board's order (top group first).
  readBoard(cfg: EmailResultsConfig): Promise<{ itemIds: Set<string>; groups: Map<string, string> }>;
  createGroup(cfg: EmailResultsConfig, title: string, beforeGroupId: string | null): Promise<string>;
  createItem(cfg: EmailResultsConfig, groupId: string, name: string, values: Record<string, unknown>): Promise<string>;
  updateItem(cfg: EmailResultsConfig, itemId: string, values: Record<string, unknown>): Promise<void>;
}

const text = (byId: Map<string, RawValue>, id: string): string => (byId.get(id)?.text ?? '').trim();
const linked = (byId: Map<string, RawValue>, id: string): string[] => byId.get(id)?.linked_item_ids ?? [];

// "$1,250.50" -> 1250.5; blank or unreadable -> 0, never NaN.
function parseAmount(raw: string): number {
  const n = Number(raw.replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
}

export function createEmailResultsMonday(request: StewardshipRequest): EmailResultsMonday {
  // Every item of a board, one page of PAGE at a time.
  async function readItems<I>(boardId: number, columnIds: string[], itemFields: string, params: Record<string, unknown> | null = null): Promise<I[]> {
    const first = await request<{ boards: { items_page: ItemsPage<I> }[] }>(
      `query ($boardId: ID!, $columnIds: [String!], $params: ItemsQuery) { boards(ids: [$boardId]) { items_page(limit: ${PAGE}, query_params: $params) { cursor items { ${itemFields} } } } }`,
      { boardId, columnIds, params },
    );
    const firstPage = first.boards?.[0]?.items_page;
    if (firstPage === undefined) throw new Error(`email results: board ${boardId} is not readable`);
    let page = firstPage;
    const items: I[] = [...page.items];
    while (page.cursor !== null) {
      const next: { next_items_page: ItemsPage<I> } = await request<{ next_items_page: ItemsPage<I> }>(
        `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: ${PAGE}, cursor: $cursor) { cursor items { ${itemFields} } } }`,
        { cursor: page.cursor, columnIds },
      );
      page = next.next_items_page;
      items.push(...page.items);
    }
    return items;
  }
  const valueFields = 'column_values(ids: $columnIds) { id text ... on BoardRelationValue { linked_item_ids } }';
  const change = 'mutation ($b: ID!, $i: ID!, $v: JSON!) { change_multiple_column_values(board_id: $b, item_id: $i, column_values: $v) { id } }';

  return {
    async readGifts(cfg, fromDate, toDate) {
      const c = cfg.donations.columns;
      const columnIds = [c.donor, c.date, c.amount, c.status, c.giftType, c.recurringGift];
      const items = await readItems<RawItem>(cfg.donations.boardId, columnIds, `id ${valueFields}`, {
        rules: [
          { column_id: c.date, operator: 'greater_than_or_equals', compare_value: ['EXACT', fromDate] },
          { column_id: c.date, operator: 'lower_than_or_equal', compare_value: ['EXACT', toDate] },
        ],
      });
      const gifts: Gift[] = [];
      for (const item of items) {
        const byId = new Map(item.column_values.map((v) => [v.id, v]));
        if (text(byId, c.status) !== cfg.donations.receivedValue) continue;
        if (cfg.donations.excludedGiftTypes.includes(text(byId, c.giftType))) continue;
        if (linked(byId, c.recurringGift).length > 0) continue;
        const date = text(byId, c.date);
        if (date < fromDate || date > toDate) continue;
        gifts.push({ giftId: item.id, donorIds: linked(byId, c.donor), date, amount: parseAmount(text(byId, c.amount)) });
      }
      return gifts;
    },

    async readRegistrations(cfg, fromIso, toIso) {
      const c = cfg.registrations.columns;
      const columnIds = [c.person, c.attendance, c.role];
      const items = await readItems<RawItem>(cfg.registrations.boardId, columnIds, `id created_at ${valueFields}`);
      const from = Date.parse(fromIso);
      const to = Date.parse(toIso);
      const out: Registration[] = [];
      for (const item of items) {
        const created = item.created_at === undefined ? NaN : Date.parse(item.created_at);
        if (!(created >= from && created <= to)) continue;
        const byId = new Map(item.column_values.map((v) => [v.id, v]));
        if (cfg.registrations.excludedAttendance.includes(text(byId, c.attendance))) continue;
        if (cfg.registrations.excludedRoles.includes(text(byId, c.role))) continue;
        out.push({ registrationId: item.id, personIds: linked(byId, c.person), createdAt: item.created_at! });
      }
      return out;
    },

    async readBoard(cfg) {
      const first = await request<{ boards: { groups: { id: string; title: string }[]; items_page: ItemsPage<{ id: string }> }[] }>(
        `query ($boardId: ID!) { boards(ids: [$boardId]) { groups { id title } items_page(limit: ${PAGE}) { cursor items { id } } } }`,
        { boardId: cfg.boardId },
      );
      const board = first.boards?.[0];
      if (board === undefined) throw new Error(`email results: board ${cfg.boardId} is not readable`);
      const itemIds = new Set(board.items_page.items.map((i) => i.id));
      let cursor = board.items_page.cursor;
      while (cursor !== null) {
        const next: { next_items_page: ItemsPage<{ id: string }> } = await request<{ next_items_page: ItemsPage<{ id: string }> }>(
          `query ($cursor: String!) { next_items_page(limit: ${PAGE}, cursor: $cursor) { cursor items { id } } }`,
          { cursor },
        );
        for (const i of next.next_items_page.items) itemIds.add(i.id);
        cursor = next.next_items_page.cursor;
      }
      return { itemIds, groups: new Map(board.groups.map((g) => [g.title, g.id])) };
    },

    async createGroup(cfg, title, beforeGroupId) {
      // Without a position Monday adds the group at the top of the board.
      const data = beforeGroupId === null
        ? await request<{ create_group: { id: string } }>(
          'mutation ($b: ID!, $n: String!) { create_group(board_id: $b, group_name: $n) { id } }',
          { b: cfg.boardId, n: title }, { idempotent: false })
        : await request<{ create_group: { id: string } }>(
          'mutation ($b: ID!, $n: String!, $rel: String!) { create_group(board_id: $b, group_name: $n, relative_to: $rel, position_relative_method: before_at) { id } }',
          { b: cfg.boardId, n: title, rel: beforeGroupId }, { idempotent: false });
      return data.create_group.id;
    },

    async createItem(cfg, groupId, name, values) {
      const data = await request<{ create_item: { id: string } }>(
        'mutation ($b: ID!, $g: String!, $n: String!, $v: JSON!) { create_item(board_id: $b, group_id: $g, item_name: $n, column_values: $v) { id } }',
        { b: cfg.boardId, g: groupId, n: name, v: JSON.stringify(values) },
        { idempotent: false },
      );
      return data.create_item.id;
    },

    async updateItem(cfg, itemId, values) {
      await request(change, { b: cfg.boardId, i: itemId, v: JSON.stringify(values) });
    },
  };
}

/** The column values of one results row; Task 5 passes them to createItem or updateItem. */
export function columnValues(cfg: EmailResultsConfig, row: ResultRow, label: string, gaLink: string | null, today: string): Record<string, unknown> {
  const c = cfg.columns;
  return {
    [c.stage]: { label },
    [c.month]: { date: `${row.month}-01` },
    [c.sent]: String(row.sent),
    [c.bounced]: String(row.bounced),
    [c.spam]: String(row.spam),
    [c.unsubscribed]: String(row.unsubscribed),
    [c.renewed]: String(row.renewed),
    [c.gave]: String(row.gave),
    [c.giftTotal]: String(row.giftTotal),
    [c.registered]: String(row.registered),
    // null clears a link column.
    [c.analytics]: gaLink === null ? null : { url: gaLink, text: 'Google Analytics' },
    [c.updated]: { date: today },
  };
}
