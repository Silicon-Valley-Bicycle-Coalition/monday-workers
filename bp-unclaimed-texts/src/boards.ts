// Reads the event (BP Request Form) and its check-ins (BP Check-ins) off Monday. The webhook body
// only names the event item: the guests, their numbers and their consent always come from the
// boards, so a caller holding the URL secret can't choose who gets a text or what it says.
import { mondayRequest, type TokenProvider } from './mondayApi';
import { toUsE164 } from './phone';

export interface EventBoardConfig {
  /** BP Request Form (or its sandbox mirror). An item on any other board is refused. */
  boardId: string;
  /** Text column with the event's name; the item name is used when it's blank. */
  eventNameColumnId: string;
  /** The "Unclaimed Texts" status column the automation watches and this Worker writes back to. */
  statusColumnId: string;
  /** The label that asks for texts ("Send Now"). Any other label reads as not asked. */
  triggerLabel: string;
  /** Written after every eligible guest was texted (or there was no one to text). */
  sentLabel: string;
  /** Written when any text, or the check-in read, failed. */
  failedLabel: string;
}

export interface CheckInBoardConfig {
  /** BP Check-ins (or its sandbox mirror). */
  boardId: string;
  /** Hidden text column the form fills with the event's item id from the QR code link. */
  eventKeyColumnId: string;
  /** Status column for the bike: Checked In, Picked Up, Texted, Left Overnight. */
  bikeColumnId: string;
  /** Phone column, "Mobile Phone". */
  phoneColumnId: string;
  /** Checkbox column, "OK to Text". Unchecked means no text, ever. */
  consentColumnId: string;
  /** Date column written when a text goes out. */
  textedAtColumnId: string;
  /** Bike label written after a text goes out. */
  textedLabel: string;
  /** Bike labels that mean "don't text": picked up, already texted, left overnight on purpose. */
  skipLabels: string[];
}

export type EventItem =
  | { kind: 'ok'; eventName: string }
  | { kind: 'not-found' }
  | { kind: 'wrong-board' }
  // The status column doesn't read the trigger label: a replayed webhook, or staff changed it back.
  | { kind: 'not-requested'; status: string };

interface ItemsResponse {
  items: { name: string; board: { id: string } | null; column_values: { id: string; text: string | null }[] }[];
}

/** Throws on a Monday API failure, so the caller can answer with a retryable status. */
export async function readEventItem(config: EventBoardConfig, token: TokenProvider, itemId: number): Promise<EventItem> {
  const data = await mondayRequest<ItemsResponse>(
    token,
    `query ($itemIds: [ID!], $columnIds: [String!]) {
      items(ids: $itemIds) { name board { id } column_values(ids: $columnIds) { id text } }
    }`,
    { itemIds: [String(itemId)], columnIds: [config.eventNameColumnId, config.statusColumnId] },
  );
  const item = data.items[0];
  if (!item) return { kind: 'not-found' };
  if (item.board?.id !== config.boardId) return { kind: 'wrong-board' };
  const text = (columnId: string) => (item.column_values.find((c) => c.id === columnId)?.text ?? '').trim();
  const status = text(config.statusColumnId);
  if (status !== config.triggerLabel) return { kind: 'not-requested', status };
  return { kind: 'ok', eventName: text(config.eventNameColumnId) || item.name.trim() };
}

/** One guest who should get a text. `phone` is E.164 and must never be logged. */
export interface Recipient {
  checkInId: number;
  tag: string;
  phone: string;
}

export interface CheckInSummary {
  recipients: Recipient[];
  /** Check-ins for this event that get no text, by reason. Counts only, for the log line. */
  skipped: { status: number; noConsent: number; noPhone: number };
  total: number;
}

interface CheckInItem {
  id: string;
  name: string;
  column_values: { id: string; text: string | null; value: string | null }[];
}

interface PageResponse {
  items_page_by_column_values: { cursor: string | null; items: CheckInItem[] };
}
interface NextPageResponse {
  next_items_page: { cursor: string | null; items: CheckInItem[] };
}

const PAGE_SIZE = 100;
// Well above any one valet's bike count; stops a runaway loop on a broken cursor.
const MAX_PAGES = 20;

function isChecked(column: { text: string | null; value: string | null } | undefined): boolean {
  if (!column) return false;
  if (column.value) {
    try {
      const checked = (JSON.parse(column.value) as { checked?: unknown }).checked;
      return checked === true || checked === 'true';
    } catch {
      // Fall through to the display text.
    }
  }
  return column.text === 'v';
}

/**
 * Every check-in whose Event Key is this event's item id, split into who gets a text and why the
 * rest don't. Throws on a Monday API failure.
 */
export async function readCheckIns(config: CheckInBoardConfig, token: TokenProvider, eventItemId: number): Promise<CheckInSummary> {
  const columnIds = [config.bikeColumnId, config.phoneColumnId, config.consentColumnId];
  const items: CheckInItem[] = [];
  const first = await mondayRequest<PageResponse>(
    token,
    `query ($boardId: ID!, $columns: [ItemsPageByColumnValuesQuery!], $limit: Int!, $columnIds: [String!]) {
      items_page_by_column_values(board_id: $boardId, columns: $columns, limit: $limit) {
        cursor items { id name column_values(ids: $columnIds) { id text value } }
      }
    }`,
    {
      boardId: config.boardId,
      columns: [{ column_id: config.eventKeyColumnId, column_values: [String(eventItemId)] }],
      limit: PAGE_SIZE,
      columnIds,
    },
  );
  items.push(...first.items_page_by_column_values.items);
  let cursor = first.items_page_by_column_values.cursor;
  for (let page = 1; cursor && page < MAX_PAGES; page++) {
    const next = await mondayRequest<NextPageResponse>(
      token,
      `query ($cursor: String!, $limit: Int!, $columnIds: [String!]) {
        next_items_page(cursor: $cursor, limit: $limit) { cursor items { id name column_values(ids: $columnIds) { id text value } } }
      }`,
      { cursor, limit: PAGE_SIZE, columnIds },
    );
    items.push(...next.next_items_page.items);
    cursor = next.next_items_page.cursor;
  }
  if (cursor) throw new Error(`more than ${MAX_PAGES * PAGE_SIZE} check-ins for one event`);

  const summary: CheckInSummary = { recipients: [], skipped: { status: 0, noConsent: 0, noPhone: 0 }, total: items.length };
  for (const item of items) {
    const column = (id: string) => item.column_values.find((c) => c.id === id);
    const bike = (column(config.bikeColumnId)?.text ?? '').trim();
    if (config.skipLabels.includes(bike)) {
      summary.skipped.status++;
      continue;
    }
    if (!isChecked(column(config.consentColumnId))) {
      summary.skipped.noConsent++;
      continue;
    }
    const phone = toUsE164(column(config.phoneColumnId)?.text);
    if (!phone) {
      summary.skipped.noPhone++;
      continue;
    }
    summary.recipients.push({ checkInId: Number(item.id), tag: item.name.trim(), phone });
  }
  return summary;
}
