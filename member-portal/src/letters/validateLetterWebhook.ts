export interface LetterWebhookEvent {
  donorItemId: string;
}

// Monday's webhook payload for a subscribed column-value-change event looks like:
//   { event: { type: 'update_column_value', pulseId, boardId, columnId, ... } }
// pulseId is the item id. The automation that sends this is set up on the Donors board's "Send
// Giving Letter" button (see README operator setup), so a delivery that names any other board is
// refused: it is a misconfigured automation or a hand-made request, and its item is not a donor.
// A delivery with no boardId at all is still accepted (every delivery seen so far carries one,
// but Monday's automation payload is not ours to guarantee) and logged, so it shows up if it
// ever happens.
export function validateLetterWebhookBody(body: unknown, donorsBoardId: number | null): LetterWebhookEvent {
  if (typeof body !== 'object' || body === null) {
    throw new Error('webhook body is not an object');
  }
  const event = (body as Record<string, unknown>).event;
  if (typeof event !== 'object' || event === null) {
    throw new Error('webhook body has no "event" object');
  }
  const pulseId = (event as Record<string, unknown>).pulseId;
  if (typeof pulseId !== 'number' && typeof pulseId !== 'string') {
    throw new Error('webhook event has no pulseId');
  }
  const boardId = (event as Record<string, unknown>).boardId;
  if (boardId === undefined || boardId === null) {
    console.warn('member-portal webhook: letter-send delivery carries no boardId; accepted without the board check');
  } else if (donorsBoardId !== null && String(boardId) !== String(donorsBoardId)) {
    throw new Error('webhook event is not for the Donors board');
  }
  return { donorItemId: String(pulseId) };
}
