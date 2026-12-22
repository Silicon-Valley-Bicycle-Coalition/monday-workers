#!/usr/bin/env node
// One-off check before building Cancel from the portal (Volunteer's Journey plan PR 8):
// does Eventbrite's "Refund Order" call (POST /orders/{order_id}/refunds/, "Fully refund an
// order", marked "orphan" in the API reference) cancel a free, one-person order and free its spot?
//
// Usage (from member-portal/), with the token of the dedicated cancel account kept in the operator
// keychain (never typed on the command line, where shell history keeps it):
//   node ../scripts/keychain-env.mjs edit --env eventbrite-cancel     # once: EVENTBRITE_PRIVATE_TOKEN=<token>
//   node ../scripts/keychain-env.mjs run --env eventbrite-cancel -- node scripts/eventbrite-refund-test.mjs --order-id <id>
//   ... same, with --apply after <id>, to refund it
//
// Use a test order on a free test event. The script refuses a paid order and an order with more
// than one attendee, prints ids, statuses and counts only (no names or addresses), and never
// prints the token.

import { readArg, orderUrl, refundUrl, ticketClassesUrl, summarizeOrder, refusalReason, soldByTicketClass, describe } from './eventbrite-refund-test-lib.mjs';

const token = process.env.EVENTBRITE_PRIVATE_TOKEN;
const orderId = readArg(process.argv, '--order-id');
const apply = process.argv.includes('--apply');
if (!token || !orderId) {
  console.error('eventbrite-refund-test: EVENTBRITE_PRIVATE_TOKEN and --order-id are required');
  process.exit(1);
}
const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };

async function getJson(url) {
  const res = await fetch(url, { headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GET ${url.replace(/\?.*/, '')} answered ${res.status} ${body.error ?? ''} ${body.error_description ?? ''}`.trim());
  return body;
}

async function look(label) {
  const summary = summarizeOrder(await getJson(orderUrl(orderId)));
  const sold = summary.eventId ? soldByTicketClass(await getJson(ticketClassesUrl(summary.eventId))) : {};
  console.log(`${label}:`);
  for (const line of describe(summary, sold)) console.log(`  ${line}`);
  return summary;
}

try {
  const before = await look('before');
  const why = refusalReason(before);
  if (why) {
    console.error(`eventbrite-refund-test: not refunding: ${why}`);
    process.exit(1);
  }
  if (!apply) {
    console.log('dry run: nothing changed. Add --apply to refund this order.');
    process.exit(0);
  }
  const res = await fetch(refundUrl(orderId), { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: '{}' });
  const body = await res.json().catch(() => ({}));
  console.log(`refund call answered ${res.status}${body.error ? ` ${body.error}: ${body.error_description ?? ''}` : ''}`);
  await new Promise((r) => setTimeout(r, 5000));
  await look('after (5 seconds later)');
} catch (err) {
  console.error(`eventbrite-refund-test: ${err.message}`);
  process.exit(1);
}
