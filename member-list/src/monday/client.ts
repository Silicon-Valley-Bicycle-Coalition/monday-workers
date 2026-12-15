// member-list's Monday reads and writes, on the shared transport (graphql.ts). Reads: the request
// item and both People boards. Writes: only the request item (status, counts, note, files).
import type { MemberListConfig, PeopleBoardConfig, RequestsBoardConfig } from '../config';
import type { Person } from '../list/members';
import {
  AmbiguousWriteError, MONDAY_API_VERSION, MondayApiError, MondayGraphQL,
  type MondayGraphQLOptions, type TokenProvider,
} from './graphql';

export interface RequestItem {
  boardId: string;
  status: string;
  /** ISO date from As of, '' when empty. */
  asOf: string;
}

export interface RequestResult {
  members: number;
  withEmail: number;
  withoutEmail: number;
  /** ISO date. */
  builtAt: string;
  note: string;
}

export interface MemberListMondayClient {
  /** The request item, or null when it is gone. */
  getRequest(itemId: string): Promise<RequestItem | null>;
  setStatus(itemId: string, label: string): Promise<void>;
  /** Status Failed with the reason in Note; the counts are cleared. */
  setFailed(itemId: string, note: string): Promise<void>;
  /** The counts, Built at and Note, and Status Ready, in one write. */
  setReady(itemId: string, result: RequestResult): Promise<void>;
  /** Empties the Files column, so a rebuild never leaves an older list beside the new one. */
  clearFiles(itemId: string): Promise<void>;
  uploadFile(itemId: string, fileName: string, text: string): Promise<void>;
  /** Every live item on one People board. */
  readPeople(board: PeopleBoardConfig): Promise<Person[]>;
}

const DEFAULT_OPTIONS: MondayGraphQLOptions = { maxAttempts: 3, requestTimeoutMs: 30_000 };
const PAGE_SIZE = 500;
// 60 pages of 500 is 30,000 items; People has about 17,000 across both boards.
const MAX_PAGES = 60;
const FILE_UPLOAD_TIMEOUT_MS = 60_000;

interface RawValue { id: string; text?: string | null; email?: string | null; date?: string | null; label?: string | null }
interface RawItem { id: string; name: string; column_values: RawValue[] }
interface Page { cursor: string | null; items: RawItem[] }

const VALUES = 'column_values(ids: $columnIds) { id text ... on EmailValue { email } ... on DateValue { date } ... on StatusValue { label } }';

function valueOf(values: RawValue[], id: string): RawValue | undefined {
  return values.find((v) => v.id === id);
}

const textOf = (v: RawValue | undefined): string => (v?.text ?? '').trim();
const emailOf = (v: RawValue | undefined): string => (v?.email ?? '').trim();
const dateOf = (v: RawValue | undefined): string => {
  const d = (v?.date ?? '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : '';
};
const labelOf = (v: RawValue | undefined): string => (v?.label ?? v?.text ?? '').trim();

export function personFrom(item: RawItem, board: PeopleBoardConfig): Person {
  const c = board.columns;
  const v = item.column_values;
  return {
    itemId: String(item.id),
    boardId: String(board.boardId),
    name: item.name ?? '',
    firstName: textOf(valueOf(v, c.firstName)),
    lastName: textOf(valueOf(v, c.lastName)),
    personalEmail: emailOf(valueOf(v, c.personalEmail)),
    householdEmail: emailOf(valueOf(v, c.householdEmail)),
    tier: labelOf(valueOf(v, c.tier)),
    since: dateOf(valueOf(v, c.since)),
    until: dateOf(valueOf(v, c.until)),
  };
}

export class HttpMemberListMondayClient implements MemberListMondayClient {
  private readonly transport: MondayGraphQL;
  private readonly board: RequestsBoardConfig;
  private readonly apiUrl: string;
  private readonly tokenFor: TokenProvider;
  private readonly fetchFn: typeof fetch;

  constructor(apiUrl: string, tokenFor: TokenProvider, config: MemberListConfig, options: MondayGraphQLOptions = {}) {
    if (config.requestsBoard === null) throw new Error('member-list: no requests board configured');
    this.transport = new MondayGraphQL(apiUrl, tokenFor, { ...DEFAULT_OPTIONS, ...options });
    this.board = config.requestsBoard;
    this.apiUrl = apiUrl;
    this.tokenFor = tokenFor;
    // Looked up per call: a stored native fetch invoked as a method throws "Illegal invocation".
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
  }

  async getRequest(itemId: string): Promise<RequestItem | null> {
    const c = this.board.columns;
    const data = await this.transport.request<{ items: { board: { id: string } | null; state?: string | null; column_values: RawValue[] }[] }>(
      `query ($ids: [ID!], $columnIds: [String!]) { items(ids: $ids) { state board { id } ${VALUES} } }`,
      { ids: [itemId], columnIds: [c.status, c.asOf] },
    );
    const item = data.items[0];
    if (!item || item.state === 'deleted') return null;
    return { boardId: String(item.board?.id ?? ''), status: labelOf(valueOf(item.column_values, c.status)), asOf: dateOf(valueOf(item.column_values, c.asOf)) };
  }

  private async writeColumns(itemId: string, values: Record<string, unknown>): Promise<void> {
    await this.transport.request(
      `mutation ($boardId: ID!, $itemId: ID!, $columnValues: JSON!) {
        change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues, create_labels_if_missing: false) { id }
      }`,
      { boardId: this.board.boardId, itemId, columnValues: JSON.stringify(values) },
    );
  }

  async setStatus(itemId: string, label: string): Promise<void> {
    await this.writeColumns(itemId, { [this.board.columns.status]: { label } });
  }

  async setFailed(itemId: string, note: string): Promise<void> {
    const c = this.board.columns;
    await this.writeColumns(itemId, {
      [c.status]: { label: this.board.statusLabels.failed },
      [c.members]: '', [c.withEmail]: '', [c.withoutEmail]: '',
      [c.note]: { text: note },
    });
  }

  async setReady(itemId: string, result: RequestResult): Promise<void> {
    const c = this.board.columns;
    await this.writeColumns(itemId, {
      [c.members]: String(result.members),
      [c.withEmail]: String(result.withEmail),
      [c.withoutEmail]: String(result.withoutEmail),
      [c.builtAt]: { date: result.builtAt },
      [c.note]: { text: result.note },
      [c.status]: { label: this.board.statusLabels.ready },
    });
  }

  async clearFiles(itemId: string): Promise<void> {
    await this.writeColumns(itemId, { [this.board.columns.files]: { clear_all: true } });
  }

  async uploadFile(itemId: string, fileName: string, text: string): Promise<void> {
    // Monday's documented multipart shape: the ids inline as literals and the file as the one
    // variable. Inlined, so checked first (the column id is also checked in config.ts).
    const columnId = this.board.columns.files;
    if (!/^\d+$/.test(itemId)) throw new Error('monday file upload: item id is not numeric');
    if (!/^[a-z0-9_]+$/.test(columnId)) throw new Error('monday file upload: column id is not [a-z0-9_]');
    const form = new FormData();
    form.set('query', `mutation ($file: File!) { add_file_to_column (item_id: ${itemId}, column_id: ${JSON.stringify(columnId)}, file: $file) { id } }`);
    form.set('variables[file]', new Blob([text], { type: 'text/csv' }), fileName);

    // A 401 on a broker token re-asks the provider once with the token Monday rejected. A 401 is
    // refused before the upload runs, so the retry can't duplicate the file.
    let response: Response;
    let rejected: string | undefined;
    for (;;) {
      const token = rejected === undefined ? await this.tokenFor() : await this.tokenFor(rejected);
      try {
        // No Content-Type: fetch sets the multipart boundary itself.
        response = await this.fetchFn(`${this.apiUrl}/file`, {
          method: 'POST',
          headers: { Authorization: token, 'API-Version': MONDAY_API_VERSION },
          body: form,
          signal: AbortSignal.timeout(FILE_UPLOAD_TIMEOUT_MS),
        });
      } catch (err) {
        const timedOut = err instanceof Error && err.name === 'TimeoutError';
        throw new AmbiguousWriteError(`monday file upload: ${timedOut ? `timed out after ${FILE_UPLOAD_TIMEOUT_MS}ms` : `network error: ${String(err)}`}`);
      }
      if (response.status === 401 && rejected === undefined) {
        await response.body?.cancel();
        rejected = token;
        continue;
      }
      break;
    }
    if (!response.ok) {
      await response.body?.cancel();
      const details = { httpStatus: response.status };
      if (response.status >= 500) throw new AmbiguousWriteError(`monday file upload: HTTP ${response.status}`, details);
      const retryAfter = Number(response.headers.get('Retry-After'));
      throw new MondayApiError(`monday file upload: HTTP ${response.status}`, {
        ...details,
        ...(response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      });
    }
    let json: { data?: { add_file_to_column?: { id?: string | number | null } }; errors?: { message: string }[] };
    try {
      json = (await response.json()) as typeof json;
    } catch (err) {
      throw new AmbiguousWriteError(`monday file upload: unreadable response body: ${String(err)}`, { httpStatus: response.status });
    }
    if (json.errors && json.errors.length > 0) {
      throw new MondayApiError(`monday file upload: ${json.errors.map((e) => e.message).join('; ')}`, { httpStatus: response.status });
    }
    const id = json.data?.add_file_to_column?.id;
    if (id === undefined || id === null || id === '') {
      throw new AmbiguousWriteError('monday file upload: response contained no asset id', { httpStatus: response.status });
    }
  }

  async readPeople(board: PeopleBoardConfig): Promise<Person[]> {
    const c = board.columns;
    const columnIds = [c.firstName, c.lastName, c.personalEmail, c.householdEmail, c.tier, c.since, c.until];
    const out: Person[] = [];
    let page = (await this.transport.request<{ boards: { items_page: Page }[] }>(
      `query ($boardId: [ID!], $columnIds: [String!]) {
        boards(ids: $boardId) { items_page(limit: ${PAGE_SIZE}) { cursor items { id name ${VALUES} } } }
      }`,
      { boardId: [board.boardId], columnIds },
    )).boards[0]?.items_page;
    if (page === undefined) throw new Error(`member-list: People board ${board.boardId} not found`);
    for (let n = 1; ; n++) {
      for (const item of page.items) out.push(personFrom(item, board));
      if (page.cursor === null) break;
      // A board that outgrew the cap would give a short list, so stop loudly instead.
      if (n >= MAX_PAGES) throw new Error(`member-list: People board ${board.boardId} has more than ${MAX_PAGES * PAGE_SIZE} items`);
      page = (await this.transport.request<{ next_items_page: Page }>(
        `query ($cursor: String!, $columnIds: [String!]) {
          next_items_page(limit: ${PAGE_SIZE}, cursor: $cursor) { cursor items { id name ${VALUES} } }
        }`,
        { cursor: page.cursor, columnIds },
      )).next_items_page;
    }
    return out;
  }
}
