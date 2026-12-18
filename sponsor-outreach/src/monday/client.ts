// Every Monday read and write Build list makes. Columns are resolved by title once per board
// (through bareTitle, so "🔒 Companies" is found by "Companies"); a missing or mistyped one throws
// ColumnLookupError, and nothing is written.
import { bareTitle } from '../../../scripts/lib/column-titles.mjs';
import { AmbiguousWriteError, MONDAY_API_VERSION, MondayGraphQL, type MondayGraphQLOptions, type TokenProvider } from './graphql';
import type { OutreachConfig, PipelineBoard } from '../config';
import type { AffiliationRecord, OrgRecord, OutreachItem, PipelineRecord } from '../segment';

export interface OrgWithLedger extends OrgRecord { ledgerJson: string | null }

export interface BuildWrite {
  companies?: string[]; // left out for Hand-picked
  recipients: string[];
  noContact: string[];
  excluded: string;
  built: string; // YYYY-MM-DD
}

export interface OutreachMondayClient {
  readOutreachItem(itemId: string): Promise<{ boardId: string; item: OutreachItem } | null>;
  listOrganizations(): Promise<OrgWithLedger[]>;
  donationCycles(itemIds: string[]): Promise<Map<string, string | null>>;
  listPipeline(board: PipelineBoard): Promise<PipelineRecord[]>;
  listSponsorContacts(): Promise<AffiliationRecord[]>;
  // Do Not Solicit for each person found on a configured People board. A person not in the map
  // was not found there (deleted, or on another board).
  personDoNotSolicit(personIds: string[]): Promise<Map<string, boolean>>;
  writeBuild(itemId: string, write: BuildWrite): Promise<void>;
  writeExcluded(itemId: string, text: string): Promise<void>;
  postUpdate(itemId: string, body: string): Promise<void>;
}

export class ColumnLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ColumnLookupError';
  }
}

interface BoardColumn { id: string; title: string; type: string }

function columnByTitle(columns: BoardColumn[], title: string, boardId: string, type?: string | string[]): BoardColumn {
  const matches = columns.filter((c) => bareTitle(c.title) === bareTitle(title));
  if (matches.length === 0) throw new ColumnLookupError(`board ${boardId}: no column titled "${title}"`);
  if (matches.length > 1) throw new ColumnLookupError(`board ${boardId}: ${matches.length} columns titled "${title}"; rename one`);
  const col = matches[0]!;
  const types = type === undefined ? null : Array.isArray(type) ? type : [type];
  if (types !== null && !types.includes(col.type)) {
    throw new ColumnLookupError(`board ${boardId}: column "${title}" is type "${col.type}", expected "${types.join('" or "')}"`);
  }
  return col;
}

interface RawColumnValue {
  id: string;
  text: string | null;
  linked_item_ids?: (string | number)[] | null;
  values?: { label: string }[] | null;
  checked?: boolean | null;
}
interface RawItem { id: string; name: string; board?: { id: string } | null; group?: { title: string } | null; column_values: RawColumnValue[] }
interface ItemsPage { cursor: string | null; items: RawItem[] }

// One Build list runs from a queue message: the transport rides out a blip, and a longer failure
// throws so the message retries later.
const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 4, requestTimeoutMs: 30_000 };

const COLUMN_VALUES = `column_values(ids: $columnIds) { id text
  ... on BoardRelationValue { linked_item_ids }
  ... on DropdownValue { values { label } }
  ... on CheckboxValue { checked } }`;
const ITEM_FIELDS = `id name group { title } ${COLUMN_VALUES}`;
const IDS_CHUNK = 100;

const idsOf = (cv: RawColumnValue | undefined): string[] => (cv?.linked_item_ids ?? []).map(String);
const textOf = (cv: RawColumnValue | undefined): string | null => (cv?.text === undefined || cv.text === null || cv.text.trim() === '' ? null : cv.text);
const checkedOf = (cv: RawColumnValue | undefined): boolean => cv?.checked === true;
const numericIds = (ids: string[], what: string): number[] => {
  if (ids.some((id) => !/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new Error(`${what}: an item id is not numeric`);
  return ids.map(Number);
};

export class HttpOutreachClient implements OutreachMondayClient {
  private readonly transport: MondayGraphQL;
  private readonly cfg: OutreachConfig;
  private readonly columnCache = new Map<string, Promise<BoardColumn[]>>();

  constructor(cfg: OutreachConfig, token: string | TokenProvider, options: MondayGraphQLOptions = {}) {
    this.cfg = cfg;
    this.transport = new MondayGraphQL(cfg.monday.apiUrl, token, { ...DEFAULT_OPTIONS, ...options, apiVersion: MONDAY_API_VERSION });
  }

  private columns(boardId: string): Promise<BoardColumn[]> {
    let cached = this.columnCache.get(boardId);
    if (cached === undefined) {
      cached = this.transport
        .request<{ boards: { columns: BoardColumn[] }[] }>(
          `query ($boardId: [ID!]) { boards(ids: $boardId) { id columns { id title type } } }`,
          { boardId: [boardId] },
        )
        .then((data) => {
          const board = data.boards[0];
          if (board === undefined) throw new ColumnLookupError(`board ${boardId}: not found or not visible`);
          return board.columns;
        });
      cached.catch(() => this.columnCache.delete(boardId));
      this.columnCache.set(boardId, cached);
    }
    return cached;
  }

  private async col(boardId: string, title: string, type?: string | string[]): Promise<string> {
    return columnByTitle(await this.columns(boardId), title, boardId, type).id;
  }

  private async pageAll(boardId: string, columnIds: string[], queryParams: unknown): Promise<RawItem[]> {
    const items: RawItem[] = [];
    const first = await this.transport.request<{ boards: { items_page: ItemsPage }[] }>(
      `query ($boardId: [ID!], $columnIds: [String!], $query: ItemsQuery) {
        boards(ids: $boardId) { items_page(limit: 500, query_params: $query) { cursor items { ${ITEM_FIELDS} } } }
      }`,
      { boardId: [boardId], columnIds, query: queryParams },
    );
    let page = first.boards[0]?.items_page ?? { cursor: null, items: [] };
    items.push(...page.items);
    while (page.cursor !== null) {
      const next = await this.transport.request<{ next_items_page: ItemsPage }>(
        `query ($cursor: String!, $columnIds: [String!]) {
          next_items_page(limit: 500, cursor: $cursor) { cursor items { ${ITEM_FIELDS} } }
        }`,
        { cursor: page.cursor, columnIds },
      );
      page = next.next_items_page;
      items.push(...page.items);
    }
    return items;
  }

  // items(ids) also returns archived items; callers decide what an item on an unexpected board means.
  private async itemsByIds(ids: string[], columnIds: string[]): Promise<RawItem[]> {
    const out: RawItem[] = [];
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += IDS_CHUNK) {
      const chunk = unique.slice(i, i + IDS_CHUNK);
      const data = await this.transport.request<{ items: RawItem[] }>(
        `query ($ids: [ID!], $columnIds: [String!]) { items(ids: $ids, limit: ${IDS_CHUNK}) { board { id } ${ITEM_FIELDS} } }`,
        { ids: chunk, columnIds },
      );
      out.push(...data.items);
    }
    return out;
  }

  async readOutreachItem(itemId: string): Promise<{ boardId: string; item: OutreachItem } | null> {
    const o = this.cfg.outreach;
    const ids = {
      kind: await this.col(o.boardId, o.segmentKindColumn, 'status'),
      events: await this.col(o.boardId, o.eventsColumn, 'dropdown'),
      yearsBack: await this.col(o.boardId, o.yearsBackColumn, 'numbers'),
      year: await this.col(o.boardId, o.campaignYearColumn, 'numbers'),
      companies: await this.col(o.boardId, o.companiesColumn, 'board_relation'),
      recipients: await this.col(o.boardId, o.recipientsColumn, 'board_relation'),
      excluded: await this.col(o.boardId, o.excludedColumn, 'long_text'),
    };
    const [raw] = await this.itemsByIds([itemId], Object.values(ids));
    if (raw === undefined) return null;
    const by = new Map(raw.column_values.map((cv) => [cv.id, cv]));
    return {
      boardId: raw.board?.id ?? '',
      item: {
        id: raw.id,
        groupTitle: raw.group?.title ?? null,
        kindLabel: textOf(by.get(ids.kind)),
        events: (by.get(ids.events)?.values ?? []).map((v) => v.label),
        yearsBack: textOf(by.get(ids.yearsBack)),
        campaignYear: textOf(by.get(ids.year)),
        companies: idsOf(by.get(ids.companies)),
        recipients: idsOf(by.get(ids.recipients)),
        excluded: textOf(by.get(ids.excluded)),
      },
    };
  }

  async listOrganizations(): Promise<OrgWithLedger[]> {
    const o = this.cfg.organizations;
    const ledger = await this.col(o.boardId, o.giftLedgerColumn, ['text', 'long_text']);
    const prospect = await this.col(o.boardId, o.sponsorProspectColumn, 'checkbox');
    const dns = await this.col(o.boardId, o.doNotSolicitColumn, 'checkbox');
    const items = await this.pageAll(o.boardId, [ledger, prospect, dns], null);
    return items.map((item) => {
      const by = new Map(item.column_values.map((cv) => [cv.id, cv]));
      return {
        id: item.id, name: item.name,
        ledgerJson: textOf(by.get(ledger)),
        sponsorProspect: checkedOf(by.get(prospect)),
        doNotSolicit: checkedOf(by.get(dns)),
      };
    });
  }

  async donationCycles(itemIds: string[]): Promise<Map<string, string | null>> {
    const d = this.cfg.donations;
    const cycle = await this.col(d.boardId, d.sponsorshipCycleColumn, ['text', 'long_text']);
    const out = new Map<string, string | null>();
    for (const item of await this.itemsByIds(itemIds, [cycle])) {
      if (item.board?.id !== d.boardId) continue;
      out.set(item.id, textOf(item.column_values.find((cv) => cv.id === cycle)));
    }
    return out;
  }

  async listPipeline(board: PipelineBoard): Promise<PipelineRecord[]> {
    const org = await this.col(board.boardId, board.orgColumn, 'board_relation');
    const stage = await this.col(board.boardId, board.stageColumn, 'status');
    const year = await this.col(board.boardId, board.yearColumn, ['status', 'text', 'numbers', 'dropdown']);
    const event = board.eventColumn === undefined ? null : await this.col(board.boardId, board.eventColumn, ['status', 'dropdown', 'text']);
    const items = await this.pageAll(board.boardId, event === null ? [org, stage, year] : [org, stage, year, event], null);
    return items.map((item) => {
      const by = new Map(item.column_values.map((cv) => [cv.id, cv]));
      return {
        orgIds: idsOf(by.get(org)),
        stage: textOf(by.get(stage)),
        yearText: textOf(by.get(year)),
        eventText: event === null ? null : textOf(by.get(event)),
        groupTitle: item.group?.title ?? null,
      };
    });
  }

  async listSponsorContacts(): Promise<AffiliationRecord[]> {
    const a = this.cfg.affiliations;
    const contact = await this.col(a.boardId, a.sponsorContactColumn, 'checkbox');
    const status = await this.col(a.boardId, a.statusColumn, 'status');
    const email = await this.col(a.boardId, a.workEmailColumn, ['email', 'text']);
    const consent = await this.col(a.boardId, a.consentColumn, 'status');
    const person = await this.col(a.boardId, a.personColumn, 'board_relation');
    const org = await this.col(a.boardId, a.orgColumn, 'board_relation');
    const items = await this.pageAll(a.boardId, [contact, status, email, consent, person, org], {
      rules: [{ column_id: contact, compare_value: [], operator: 'is_not_empty' }],
    });
    const out: AffiliationRecord[] = [];
    for (const item of items) {
      const by = new Map(item.column_values.map((cv) => [cv.id, cv]));
      if (!checkedOf(by.get(contact))) continue;
      out.push({
        id: item.id, name: item.name,
        orgId: idsOf(by.get(org))[0] ?? null,
        personId: idsOf(by.get(person))[0] ?? null,
        status: textOf(by.get(status)),
        hasWorkEmail: textOf(by.get(email)) !== null,
        consent: textOf(by.get(consent)),
      });
    }
    return out;
  }

  async personDoNotSolicit(personIds: string[]): Promise<Map<string, boolean>> {
    const dnsByBoard = new Map<string, string>();
    for (const p of this.cfg.people) dnsByBoard.set(p.boardId, await this.col(p.boardId, p.doNotSolicitColumn, 'checkbox'));
    const out = new Map<string, boolean>();
    for (const item of await this.itemsByIds(personIds, [...dnsByBoard.values()])) {
      const dns = dnsByBoard.get(item.board?.id ?? '');
      if (dns === undefined) continue; // not a People board this Worker knows: left out (fail closed)
      out.set(item.id, checkedOf(item.column_values.find((cv) => cv.id === dns)));
    }
    return out;
  }

  private async changeValues(itemId: string, values: Record<string, unknown>): Promise<void> {
    // Setting the same values twice is harmless, so the transport may retry it.
    await this.transport.request<{ change_multiple_column_values: { id: string } }>(
      `mutation ($boardId: ID!, $itemId: ID!, $values: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $values) { id }
      }`,
      { boardId: this.cfg.outreach.boardId, itemId, values: JSON.stringify(values) },
    );
  }

  async writeBuild(itemId: string, write: BuildWrite): Promise<void> {
    const o = this.cfg.outreach;
    const values: Record<string, unknown> = {
      [await this.col(o.boardId, o.recipientsColumn, 'board_relation')]: { item_ids: numericIds(write.recipients, 'Recipients') },
      [await this.col(o.boardId, o.noContactColumn, 'board_relation')]: { item_ids: numericIds(write.noContact, 'No Contact') },
      [await this.col(o.boardId, o.excludedColumn, 'long_text')]: { text: write.excluded },
      [await this.col(o.boardId, o.builtColumn, 'date')]: { date: write.built },
    };
    if (write.companies !== undefined) {
      values[await this.col(o.boardId, o.companiesColumn, 'board_relation')] = { item_ids: numericIds(write.companies, 'Companies') };
    }
    await this.changeValues(itemId, values);
  }

  async writeExcluded(itemId: string, text: string): Promise<void> {
    const o = this.cfg.outreach;
    await this.changeValues(itemId, { [await this.col(o.boardId, o.excludedColumn, 'long_text')]: { text } });
  }

  async postUpdate(itemId: string, body: string): Promise<void> {
    // Not idempotent: a retry after an ambiguous failure could post the same update twice.
    await this.transport.request<{ create_update: { id: string } }>(
      `mutation ($itemId: ID!, $body: String!) { create_update(item_id: $itemId, body: $body) { id } }`,
      { itemId, body },
      { idempotent: false },
    );
  }
}

export { AmbiguousWriteError };
