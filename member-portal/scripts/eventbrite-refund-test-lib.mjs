// Pure helpers for scripts/eventbrite-refund-test.mjs (the one-off check that Eventbrite's
// "Refund Order" call cancels a free, one-person order and frees its spot). No I/O here.

export const API = 'https://www.eventbriteapi.com/v3';

export function readArg(argv, name, dflt = null) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : dflt;
}

export const orderUrl = (orderId) => `${API}/orders/${encodeURIComponent(orderId)}/?expand=attendees`;
export const refundUrl = (orderId) => `${API}/orders/${encodeURIComponent(orderId)}/refunds/`;
export const ticketClassesUrl = (eventId) => `${API}/events/${encodeURIComponent(eventId)}/ticket_classes/`;

// What the script prints and checks. Never names or addresses: ids, counts and flags only.
export function summarizeOrder(order) {
  const attendees = Array.isArray(order?.attendees) ? order.attendees : [];
  const grossCents = Number(order?.costs?.gross?.value ?? 0);
  return {
    orderId: String(order?.id ?? ''),
    eventId: String(order?.event_id ?? ''),
    status: String(order?.status ?? ''),
    free: grossCents === 0,
    grossCents,
    attendees: attendees.map((a) => ({
      id: String(a?.id ?? ''),
      ticketClassId: String(a?.ticket_class_id ?? ''),
      status: String(a?.status ?? ''),
      cancelled: a?.cancelled === true,
      refunded: a?.refunded === true,
    })),
  };
}

// The portal will only ever refund a free order that holds one attendee, so the test does the same.
// Returns why the order can't be used, or null.
export function refusalReason(summary) {
  if (!summary.orderId) return 'the order was not found';
  if (!summary.free) return `the order is not free (gross ${summary.grossCents} cents); this test never refunds money`;
  if (summary.attendees.length !== 1) return `the order has ${summary.attendees.length} attendees; the portal will only cancel one-person orders`;
  const [a] = summary.attendees;
  if (a.cancelled || a.refunded) return 'the attendee is already cancelled or refunded';
  return null;
}

// quantity_sold per ticket class id, to show whether the refund frees the spot.
export function soldByTicketClass(body) {
  const out = {};
  for (const tc of body?.ticket_classes ?? []) out[String(tc.id)] = Number(tc.quantity_sold ?? 0);
  return out;
}

export function describe(summary, sold) {
  const a = summary.attendees[0];
  const tc = a ? a.ticketClassId : '';
  return [
    `order ${summary.orderId}: status "${summary.status}", ${summary.attendees.length} attendee(s), free ${summary.free}`,
    ...summary.attendees.map((x) => `  attendee ${x.id}: status "${x.status}", cancelled ${x.cancelled}, refunded ${x.refunded}`),
    tc ? `  ticket class ${tc}: ${sold[tc] ?? '?'} sold` : '',
  ].filter(Boolean);
}
