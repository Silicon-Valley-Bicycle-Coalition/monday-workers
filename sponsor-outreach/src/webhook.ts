// Payload contract for the Sponsor Outreach board's Build list button: a "When button clicked,
// send a webhook" automation. Only the item id (and the board id, when Monday sends it) is used;
// everything Build list needs is read off the item itself.
//
// Monday's recipe posts `{ "event": { "pulseId": 123, "boardId": 456, ... } }`; a hand-made
// request may post the flat `{ "itemId": 123 }`.
export interface BuildWebhookPayload {
  itemId: number;
  boardId: number | null;
}

export class InvalidWebhookPayloadError extends Error {}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseBuildWebhookPayload(body: unknown): BuildWebhookPayload {
  if (!isRecord(body)) throw new InvalidWebhookPayloadError('request body must be a JSON object');
  if (body.itemId !== undefined) {
    if (!isId(body.itemId)) throw new InvalidWebhookPayloadError('"itemId" must be a positive integer');
    return { itemId: body.itemId, boardId: null };
  }
  const event = isRecord(body.event) ? body.event : undefined;
  if (!isId(event?.pulseId)) throw new InvalidWebhookPayloadError('the body needs "event.pulseId" or "itemId" as a positive integer');
  const boardId = event.boardId;
  if (boardId !== undefined && !isId(boardId)) throw new InvalidWebhookPayloadError('"event.boardId" must be a positive integer');
  return { itemId: event.pulseId as number, boardId: boardId ?? null };
}

const KEY_NAME = /^[A-Za-z0-9_]{1,40}$/;
const MAX_KEYS = 30;
const keyNames = (value: unknown): string[] =>
  isRecord(value) ? Object.keys(value).filter((key) => KEY_NAME.test(key)).slice(0, MAX_KEYS) : [];

// The key names of a rejected body, for the log line that explains a 400: names only, never values.
export function payloadShape(body: unknown): { keys: string[]; eventKeys: string[] } {
  return { keys: keyNames(body), eventKeys: keyNames(isRecord(body) ? body.event : undefined) };
}
