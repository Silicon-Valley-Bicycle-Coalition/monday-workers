import { env } from 'cloudflare:workers';
import { describe, it, expect } from 'vitest';
import { D1PortalReadySendStore } from './portalReadySends';

const AT = '2027-02-01T17:00:00.000Z';

describe('D1PortalReadySendStore', () => {
  it('claims a person once, and lists them', async () => {
    const store = new D1PortalReadySendStore(env.DB);
    expect(await store.claim('p-1', AT)).toBe(true);
    expect(await store.claim('p-1', AT)).toBe(false);
    expect(await store.getStatus('p-1')).toBe('sending');
    expect((await store.listPersonItemIds()).has('p-1')).toBe(true);
    expect(await store.getStatus('p-none')).toBeNull();
  });

  it('marks a claim sent, and a sent row is never released', async () => {
    const store = new D1PortalReadySendStore(env.DB);
    await store.claim('p-2', AT);
    await store.markSent('p-2', AT);
    await store.release('p-2');
    expect(await store.getStatus('p-2')).toBe('sent');
    expect(await store.claim('p-2', AT)).toBe(false);
  });

  it('releases a failed claim so a later run can claim it again', async () => {
    const store = new D1PortalReadySendStore(env.DB);
    await store.claim('p-3', AT);
    await store.release('p-3');
    expect(await store.getStatus('p-3')).toBeNull();
    expect(await store.claim('p-3', AT)).toBe(true);
  });

  it('keeps a skipped person from being claimed again', async () => {
    const store = new D1PortalReadySendStore(env.DB);
    await store.claim('p-4', AT);
    await store.markSkipped('p-4', AT);
    expect(await store.getStatus('p-4')).toBe('skipped');
    expect(await store.claim('p-4', AT)).toBe(false);
  });
});
