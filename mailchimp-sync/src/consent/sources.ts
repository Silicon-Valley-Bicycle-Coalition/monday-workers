// The consent sync's reads and writes: every member's status from Mailchimp, the address and
// consent columns from Monday, and the consent writes back. Shared by the scheduled run (run.ts) and
// the operator script scripts/consent-plan.mjs, which loads this file through Node's type
// stripping — so relative imports stay `import type` only.
import type { ConsentBoard } from '../types';
import type { ConsentItem, ConsentWrite } from './plan';

// A pass returned fewer members than Mailchimp said it holds (one added or removed mid-paging, or
// a truncated page). The run then writes nothing: a missing member would read as "Not in
// Mailchimp", which may be emailed.
export class ConsentShortReadError extends Error {}

export interface MailchimpListOptions {
  fetchFn: typeof fetch;
  apiBaseUrl: string;
  apiKey: string;
  audienceId: string;
  pageSize?: number;
  // When given, filled with each address's member web_id (the id in Mailchimp's own profile URL),
  // archived members included, for the Mailchimp Profile link on People (src/profileLinks).
  webIds?: Map<string, number>;
  // When given, filled with each non-archived member's unique_email_id (the `e` in Mailchimp's
  // hosted preferences page URL), for the Email Preferences link on People (src/profileLinks).
  uniqueEmailIds?: Map<string, string>;
  // When given, filled with the `field` merge field of each member whose address was confirmed
  // (subscribed or unsubscribed), blank values left out, for the employer-answer hand-over
  // (src/employerAnswers). A pending signup is unconfirmed and anyone can start one for any
  // address; cleaned, transactional and archived members are left out too.
  employers?: { field: string; into: Map<string, string> };
}

const REQUEST_TIMEOUT_MS = 20_000;
const EMPLOYER_STATUSES: ReadonlySet<string> = new Set(['subscribed', 'unsubscribed']);
const FIELDS = 'total_items,members.email_address,members.status,members.web_id,members.unique_email_id';

/**
 * Every member of the audience, normalized address → status. Two passes: Mailchimp's member list
 * leaves archived members out unless asked for them, and an archived address must read as an
 * opt-out, not as absent.
 */
export async function readMailchimpStatuses(opts: MailchimpListOptions): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  for (const archived of [false, true]) await readPass(opts, archived, statuses);
  return statuses;
}

async function readPass(opts: MailchimpListOptions, archived: boolean, into: Map<string, string>): Promise<void> {
  const pageSize = opts.pageSize ?? 1000;
  const auth = `Basic ${btoa(`anystring:${opts.apiKey}`)}`;
  let offset = 0;
  let total: number | null = null;
  let read = 0;
  do {
    const fields = opts.employers === undefined ? FIELDS : `${FIELDS},members.merge_fields.${opts.employers.field}`;
    const params = new URLSearchParams({ count: String(pageSize), offset: String(offset), fields });
    if (archived) params.set('status', 'archived');
    const response = await opts.fetchFn(`${opts.apiBaseUrl}/lists/${opts.audienceId}/members?${params}`, {
      headers: { Authorization: auth },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`mailchimp list members${archived ? ' (archived)' : ''}: HTTP ${response.status} at offset ${offset}`);
    }
    const page = (await response.json()) as {
      total_items: number;
      members: { email_address: string; status: string; web_id?: number; unique_email_id?: string; merge_fields?: Record<string, unknown> }[];
    };
    // Offset paging shifts when a member is archived or deleted mid-read, skipping one while the
    // final count can still match. A total that moves between pages is that shift: start over
    // next run rather than plan on a read with a member missing.
    if (total !== null && page.total_items !== total) {
      throw new ConsentShortReadError(`mailchimp list members${archived ? ' (archived)' : ''}: total changed from ${total} to ${page.total_items} while paging`);
    }
    total = page.total_items;
    for (const m of page.members) {
      const address = m.email_address.trim().toLowerCase();
      into.set(address, m.status);
      if (opts.webIds !== undefined && typeof m.web_id === 'number') opts.webIds.set(address, m.web_id);
      // Archived members can't be emailed and have no preferences page to link to.
      if (!archived && opts.uniqueEmailIds !== undefined && typeof m.unique_email_id === 'string' && m.unique_email_id !== '') {
        opts.uniqueEmailIds.set(address, m.unique_email_id);
      }
      if (opts.employers !== undefined && !archived && EMPLOYER_STATUSES.has(m.status)) {
        const value = m.merge_fields?.[opts.employers.field];
        if (typeof value === 'string' && value.trim() !== '') opts.employers.into.set(address, value);
      }
    }
    read += page.members.length;
    if (page.members.length === 0) break;
    offset += pageSize;
  } while (offset < (total ?? 0));
  if (read !== total) {
    throw new ConsentShortReadError(`mailchimp list members${archived ? ' (archived)' : ''}: read ${read} of ${total}`);
  }
}

// The transport's request (src/monday/graphql.ts MondayGraphQL.request), passed in so this file
// needs no value import.
export type GraphQLRequest = <T>(query: string, variables: Record<string, unknown>) => Promise<T>;

export interface ConsentMonday {
  readBoard(board: ConsentBoard): Promise<ConsentItem[]>;
  writeConsent(writes: readonly ConsentWrite[], options?: { deadline?: number }): Promise<ConsentWriteResult>;
}

export interface ConsentWriteResult {
  written: number;
  failedItemIds: string[];
  // Writing stopped at the deadline; failedItemIds holds what was left.
  timedOut?: boolean;
}

const PAGE = 500;
const ITEMS_PER_MUTATION = 25;
const ITEM_FIELDS = 'cursor items { id column_values(ids: $columnIds) { id text ... on EmailValue { email } } }';

interface ColumnValue { id: string; text: string | null; email?: string | null }
interface ItemsPage { cursor: string | null; items: { id: string; column_values: ColumnValue[] }[] }

export interface ConsentMondayOptions {
  // True for a Monday outage (429, 5xx, timeout, spent budget): writing stops for the run, since
  // every further request would fail the same way and the item-by-item fallback could outlast
  // the cron's wall clock. index.ts passes the outage breaker's isMondayOutage.
  isOutage?: (err: unknown) => boolean;
  // The clock writeConsent checks its deadline against; tests pass a fake one.
  now?: () => number;
}

export function createConsentMonday(request: GraphQLRequest, options: ConsentMondayOptions = {}): ConsentMonday {
  const isOutage = options.isOutage ?? (() => false);
  const now = options.now ?? Date.now;
  async function writeChunk(chunk: readonly ConsentWrite[]): Promise<void> {
    const vars: Record<string, unknown> = {};
    const decls: string[] = [];
    const fields: string[] = [];
    chunk.forEach((w, n) => {
      vars[`b${n}`] = w.boardId;
      vars[`i${n}`] = w.itemId;
      // A status label by its text.
      vars[`v${n}`] = JSON.stringify(Object.fromEntries(Object.entries(w.columnValues).map(([col, label]) => [col, { label }])));
      decls.push(`$b${n}: ID!, $i${n}: ID!, $v${n}: JSON!`);
      fields.push(`w${n}: change_multiple_column_values(board_id: $b${n}, item_id: $i${n}, column_values: $v${n}) { id }`);
    });
    await request(`mutation (${decls.join(', ')}) { ${fields.join(' ')} }`, vars);
  }

  return {
    async readBoard(board) {
      const columnIds = board.pairs.flatMap((p) => [p.emailColumn, p.consentColumn]);
      const first = await request<{ boards: { items_page: ItemsPage }[] }>(
        `query ($boardId: ID!, $columnIds: [String!]) { boards(ids: [$boardId]) { items_page(limit: ${PAGE}) { ${ITEM_FIELDS} } } }`,
        { boardId: board.boardId, columnIds },
      );
      const firstPage = first.boards?.[0]?.items_page;
      if (firstPage === undefined) throw new Error(`consent: board ${board.boardId} (${board.name}) is not readable`);
      const items: ConsentItem[] = [];
      let page: ItemsPage = firstPage;
      for (;;) {
        for (const item of page.items) {
          const values: Record<string, string> = {};
          for (const cv of item.column_values) values[cv.id] = (cv.email || cv.text || '').trim();
          for (const id of columnIds) {
            // A mistyped config id comes back as no column value at all; planning on it would
            // write to a column that doesn't exist.
            if (!(id in values)) throw new Error(`consent: board ${board.boardId} (${board.name}) has no column "${id}"`);
          }
          items.push({ itemId: item.id, values });
        }
        if (page.cursor === null) break;
        const next = await request<{ next_items_page: ItemsPage }>(
          `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: ${PAGE}, cursor: $cursor) { ${ITEM_FIELDS} } }`,
          { cursor: page.cursor, columnIds },
        );
        page = next.next_items_page;
      }
      return items;
    },

    async writeConsent(writes, { deadline } = {}) {
      let written = 0;
      const failedItemIds: string[] = [];
      const giveUpFrom = (index: number) => {
        for (const w of writes.slice(index)) failedItemIds.push(w.itemId);
      };
      // Checked before each request, so the run ends on its own terms (with its log line and
      // alert) instead of being cancelled by the platform's wall-time limit mid-write.
      const pastDeadline = () => deadline !== undefined && now() >= deadline;
      for (let i = 0; i < writes.length; i += ITEMS_PER_MUTATION) {
        if (pastDeadline()) {
          giveUpFrom(i);
          return { written, failedItemIds, timedOut: true };
        }
        const chunk = writes.slice(i, i + ITEMS_PER_MUTATION);
        try {
          await writeChunk(chunk);
          written += chunk.length;
        } catch (err) {
          if (isOutage(err)) {
            giveUpFrom(i);
            return { written, failedItemIds };
          }
          // One bad item fails the whole aliased request; redo the chunk one item at a time so
          // only that item is left for the next run.
          for (let j = 0; j < chunk.length; j += 1) {
            if (pastDeadline()) {
              giveUpFrom(i + j);
              return { written, failedItemIds, timedOut: true };
            }
            try {
              await writeChunk([chunk[j]!]);
              written += 1;
            } catch (itemErr) {
              if (isOutage(itemErr)) {
                giveUpFrom(i + j);
                return { written, failedItemIds };
              }
              failedItemIds.push(chunk[j]!.itemId);
            }
          }
        }
      }
      return { written, failedItemIds };
    },
  };
}
