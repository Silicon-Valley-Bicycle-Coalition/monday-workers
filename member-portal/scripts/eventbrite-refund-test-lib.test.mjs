import { describe as d, it, expect } from 'vitest';
import { summarizeOrder, refusalReason, soldByTicketClass, refundUrl } from './eventbrite-refund-test-lib.mjs';

const order = (patch = {}) => ({
  id: '111',
  event_id: '222',
  status: 'placed',
  costs: { gross: { value: 0 } },
  attendees: [{ id: 'a1', ticket_class_id: 'tc1', status: 'Attending', cancelled: false, refunded: false, profile: { email: 'x@example.org' } }],
  ...patch,
});

d('eventbrite refund test helpers', () => {
  it('summarizes without names or addresses', () => {
    const s = summarizeOrder(order());
    expect(JSON.stringify(s)).not.toContain('example.org');
    expect(s).toMatchObject({ orderId: '111', eventId: '222', free: true, attendees: [{ id: 'a1', ticketClassId: 'tc1' }] });
  });

  it('accepts only a free one-person order that is still active', () => {
    expect(refusalReason(summarizeOrder(order()))).toBeNull();
    expect(refusalReason(summarizeOrder(order({ costs: { gross: { value: 1500 } } })))).toMatch('not free');
    expect(refusalReason(summarizeOrder(order({ attendees: [{ id: 'a1' }, { id: 'a2' }] })))).toMatch('2 attendees');
    expect(refusalReason(summarizeOrder(order({ attendees: [{ id: 'a1', cancelled: true }] })))).toMatch('already');
    expect(refusalReason(summarizeOrder({}))).toMatch('not found');
  });

  it('reads quantity sold per ticket class and builds the refund path', () => {
    expect(soldByTicketClass({ ticket_classes: [{ id: 5, quantity_sold: 3 }] })).toEqual({ 5: 3 });
    expect(refundUrl('9 9')).toBe('https://www.eventbriteapi.com/v3/orders/9%209/refunds/');
  });
});
