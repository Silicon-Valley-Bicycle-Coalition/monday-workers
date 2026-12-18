// Payload contract for the monday.com "send a webhook" automation on BP Request Form's
// "Unclaimed Texts" status column (see README "Monday automation setup").
// Only the item id is trusted: the event, its check-ins and every phone number are read off the
// boards (src/boards.ts), so any other fields monday sends along are ignored. Adapted from
// bp-feedback-notify/src/webhook.ts.
//
// Two body shapes carry the id. Monday's webhook recipe ("When a status changes to something,
// send a webhook") posts its standard event envelope, `{ "event": { "pulseId": 123, ... } }`.
// The flat `{ "itemId": 123 }` is what a hand-made
// request (curl, a test) sends.
export interface EventWebhookPayload {
  itemId: number;
}

export class InvalidWebhookPayloadError extends Error {}

const isItemId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseEventWebhookPayload(body: unknown): EventWebhookPayload {
  if (!isRecord(body)) {
    throw new InvalidWebhookPayloadError('request body must be a JSON object');
  }
  // A flat itemId wins when both are present; a malformed one is an error, not a fallback.
  if (body.itemId !== undefined) {
    if (!isItemId(body.itemId)) throw new InvalidWebhookPayloadError('"itemId" must be a positive integer');
    return { itemId: body.itemId };
  }
  const pulseId = isRecord(body.event) ? body.event.pulseId : undefined;
  if (!isItemId(pulseId)) {
    throw new InvalidWebhookPayloadError('the body needs "event.pulseId" or "itemId" as a positive integer');
  }
  return { itemId: pulseId };
}

const KEY_NAME = /^[A-Za-z0-9_]{1,40}$/;
const MAX_KEYS = 30;

const keyNames = (value: unknown): string[] =>
  isRecord(value) ? Object.keys(value).filter((key) => KEY_NAME.test(key)).slice(0, MAX_KEYS) : [];

// The key names of a rejected body, for the log line that explains a 400: names only, never a
// value, and only names that look like identifiers, so nothing a caller typed is logged as is.
export function payloadShape(body: unknown): { keys: string[]; eventKeys: string[] } {
  return { keys: keyNames(body), eventKeys: keyNames(isRecord(body) ? body.event : undefined) };
}
