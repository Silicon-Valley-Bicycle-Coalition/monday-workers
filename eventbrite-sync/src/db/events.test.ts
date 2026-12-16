import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { countingDb } from '../test/countingDb';
import { D1EventStore } from './events';

const T0 = '2026-10-26T00:00:00.000Z';

describe('D1EventStore', () => {
  it('records a delivery with a single D1 statement, first sight or redelivery', async () => {
    const counted = countingDb(env.DB);
    const store = new D1EventStore(counted.db);
    await store.recordDelivery({ eventId: 'c-1', action: 'event.created', receivedAt: T0 });
    await store.recordDelivery({ eventId: 'c-1', action: 'event.updated', receivedAt: T0 });
    expect(counted.prepared()).toBe(2);
  });

  it('inserts an event on first delivery and reads it back', async () => {
    const store = new D1EventStore(env.DB);
    await store.recordDelivery({ eventId: 'e-1', action: 'event.created', receivedAt: T0 });
    expect(await store.getEvent('e-1')).toEqual({
      eventId: 'e-1',
      mondayItemId: null,
      startsAt: null,
      endsAt: null,
      locationKey: null,
      eventbriteStatus: null,
      status: 'received',
      lastAction: 'event.created',
      error: null,
      deliveries: 1,
      receivedAt: T0,
      writtenAt: null,
    });
  });

  it('bumps deliveries on a redelivery and keeps the Monday item id and facts', async () => {
    const store = new D1EventStore(env.DB);
    await store.recordDelivery({ eventId: 'e-2', action: 'event.created', receivedAt: T0 });
    await store.updateStatus('e-2', 'written', { mondayItemId: 'item-2', startsAt: '2026-10-24T17:00:00Z', writtenAt: T0 });
    await store.recordDelivery({ eventId: 'e-2', action: 'event.updated', receivedAt: '2026-10-27T00:00:00.000Z' });
    const row = await store.getEvent('e-2');
    expect(row?.status).toBe('received');
    expect(row?.lastAction).toBe('event.updated');
    expect(row?.deliveries).toBe(2);
    expect(row?.mondayItemId).toBe('item-2');
    expect(row?.startsAt).toBe('2026-10-24T17:00:00Z');
    expect(row?.writtenAt).toBe(T0);
  });

  it('keeps old values when a patch omits them, and clears the error on the next update', async () => {
    const store = new D1EventStore(env.DB);
    await store.recordDelivery({ eventId: 'e-3', action: 'event.created', receivedAt: T0 });
    await store.updateStatus('e-3', 'failed', { mondayItemId: 'item-3', eventbriteStatus: 'live', error: 'boom' });
    await store.updateStatus('e-3', 'written', { endsAt: '2026-09-01T19:00:00Z' });
    const row = await store.getEvent('e-3');
    expect(row?.status).toBe('written');
    expect(row?.mondayItemId).toBe('item-3');
    expect(row?.eventbriteStatus).toBe('live');
    expect(row?.endsAt).toBe('2026-09-01T19:00:00Z');
    expect(row?.error).toBeNull();
  });

  it('returns null for an unknown event', async () => {
    expect(await new D1EventStore(env.DB).getEvent('nope')).toBeNull();
  });

  it('lists only events that ended in range and have a Monday item', async () => {
    const store = new D1EventStore(env.DB);
    const seed = async (id: string, endsAt: string | null, item: string | null) => {
      await store.recordDelivery({ eventId: id, action: 'event.updated', receivedAt: T0 });
      await store.updateStatus(id, 'written', { endsAt: endsAt ?? undefined, mondayItemId: item ?? undefined });
    };
    await seed('r-in', '2026-10-24T19:00:00Z', 'm-1');
    await seed('r-edge', '2026-10-26T12:00:00Z', 'm-2');
    await seed('r-before', '2026-10-22T19:00:00Z', 'm-3');
    await seed('r-after', '2026-10-26T12:00:01Z', 'm-4');
    await seed('r-noitem', '2026-10-24T19:00:00Z', null);
    await seed('r-noend', null, 'm-5');

    const rows = await store.listEndedBetween('2026-10-23T00:00:00Z', '2026-10-26T12:00:00Z');
    expect(rows.map((r) => r.eventId).sort()).toEqual(['r-edge', 'r-in']);
  });
});

describe('D1EventStore.updateStatus with onlyIfStatus', () => {
  it("keeps 'written' when the route's 'queued' comes after the consumer's write", async () => {
    const store = new D1EventStore(env.DB);
    await store.recordDelivery({ eventId: 'r-1', action: 'event.created', receivedAt: '2026-12-07T00:00:00.000Z' });
    await store.updateStatus('r-1', 'written', { mondayItemId: '99', writtenAt: '2026-12-07T00:00:05.000Z' });
    await store.updateStatus('r-1', 'queued', { onlyIfStatus: 'received' });
    expect((await store.getEvent('r-1'))?.status).toBe('written');
  });
});
