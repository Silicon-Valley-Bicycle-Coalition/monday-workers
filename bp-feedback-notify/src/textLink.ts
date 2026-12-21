// Fills the "Text in Zoom" link column on BP Intake Form from the guest's Phone column, so staff
// at a Bike Valet close can open a Zoom text to an unclaimed bike's owner in one click.
//
// Why a Worker: a monday formula column can't produce a clickable link (HYPERLINK() is an
// unrecognized function, and a plain zoomphonesms:// string renders as text), but a Link column
// keeps any scheme. Nothing in monday fills a Link column from another column, so a "When an item
// is created" / "When Phone changes" automation sends a webhook here and this module writes it.
//
// Zoom's scheme: zoomphonesms://<E.164 number> opens a new SMS in the Zoom app (client 6.1+,
// desktop and mobile). https://developers.zoom.us/docs/phone/outbound-sms/
//
// Phone numbers are personal data: nothing here logs one, and errors carry only the item id.
import { mondayRequest, type TokenProvider } from './mondayApi';

export interface TextLinkConfig {
  /** BP Intake Form (or its sandbox mirror). An item on any other board is refused. */
  boardId: string;
  /** The Phone column guests fill in on the intake form. */
  phoneColumnId: string;
  /** The Link column the Worker writes. */
  linkColumnId: string;
  /** The link's label, e.g. "Text in Zoom". */
  linkText: string;
}

export type TextLinkOutcome =
  // No such item, or the token can't see it (on a shareable board: SVBC Integration isn't a member).
  | { kind: 'not-found' }
  // The item exists but isn't on the configured board: nothing is written.
  | { kind: 'wrong-board' }
  // The link already matches the phone (a replayed webhook, or the write that this Worker made).
  | { kind: 'unchanged' }
  // The link was written, or cleared because the phone was removed.
  | { kind: 'written' }
  | { kind: 'cleared' };

/**
 * The zoomphonesms:// URL for a phone as monday stores it, or null for a blank one. monday's Phone
 * column usually holds E.164 (`+14085550100`); older entries can lack the `+`, so a 10-digit
 * number is taken as US/Canada and anything else gets a `+` in front of its digits.
 */
export function zoomTextUrl(phone: string): string | null {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (digits === '') return null;
  if (trimmed.startsWith('+')) return `zoomphonesms://+${digits}`;
  if (digits.length === 10) return `zoomphonesms://+1${digits}`;
  return `zoomphonesms://+${digits}`;
}

interface ItemsResponse {
  items: { board: { id: string } | null; column_values: { id: string; value: string | null }[] }[];
}

function parseJson(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Reads the item's Phone and current link and writes the link when they disagree. Throws on a
 * Monday API failure, so the caller can answer with a retryable status.
 */
export async function fillTextLink(config: TextLinkConfig, token: string | TokenProvider, itemId: number): Promise<TextLinkOutcome> {
  const data = await mondayRequest<ItemsResponse>(
    token,
    `query ($itemIds: [ID!], $columnIds: [String!]) {
      items(ids: $itemIds) { board { id } column_values(ids: $columnIds) { id value } }
    }`,
    { itemIds: [String(itemId)], columnIds: [config.phoneColumnId, config.linkColumnId] },
  );
  const item = data.items[0];
  if (!item) return { kind: 'not-found' };
  if (item.board?.id !== config.boardId) return { kind: 'wrong-board' };

  const value = (columnId: string) => parseJson(item.column_values.find((c) => c.id === columnId)?.value);
  const phone = value(config.phoneColumnId).phone;
  const wanted = typeof phone === 'string' ? zoomTextUrl(phone) : null;
  const current = value(config.linkColumnId).url;
  const currentUrl = typeof current === 'string' && current !== '' ? current : null;
  if (wanted === currentUrl) return { kind: 'unchanged' };

  await mondayRequest(
    token,
    `mutation ($boardId: ID!, $itemId: ID!, $columnId: String!, $value: JSON!) {
      change_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: $value) { id }
    }`,
    {
      boardId: config.boardId,
      itemId: String(itemId),
      columnId: config.linkColumnId,
      // An empty object clears a Link column.
      value: JSON.stringify(wanted === null ? {} : { url: wanted, text: config.linkText }),
    },
  );
  return { kind: wanted === null ? 'cleared' : 'written' };
}
