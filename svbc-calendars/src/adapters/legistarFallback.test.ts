import { describe, it, expect, vi, afterEach } from 'vitest';
import { createFetchSourceEvents } from './dispatch';
import { CUPERTINO_COMMISSION_PAGE } from './legistarFallback.fixture';
import type { LegistarSourceConfig } from '../types';

const CUPERTINO: LegistarSourceConfig = {
  id: 'cupertino',
  name: 'Cupertino',
  committeeName: 'Bicycle Pedestrian Commission',
  adapter: 'legistar',
  client: 'cupertino',
  bodyId: 170,
  fallback: {
    adapter: 'openCitiesMeetings',
    pageUrl: 'https://www.cupertino.gov/Your-City/Commissions-and-Committees/Commissions/Bicycle-Pedestrian-Commission',
  },
};

const LEGISTAR_403 = () => new Response('Access Denied', { status: 403, statusText: 'Forbidden' });

describe('Legistar fallback pages (GH#310)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("reads the source's fallback page when Legistar refuses, and warns that it did", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => (new URL(String(url)).hostname === 'webapi.legistar.com' ? LEGISTAR_403() : new Response(CUPERTINO_COMMISSION_PAGE, { status: 200 })))
    );

    const events = await createFetchSourceEvents('eb-token', '{"cupertino":"secret-token"}')(CUPERTINO, new Date('2026-12-17T13:00:00Z'));

    expect(events.map((event) => event.externalId)).toEqual(['5405', '5507', '5413']);
    expect(warn).toHaveBeenCalledWith(
      'svbc-calendars: source "cupertino" read its openCitiesMeetings page because Legistar failed: legistar: cupertino events fetch failed: 403 Forbidden'
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
  });

  it("doesn't read the fallback page while Legistar works", async () => {
    const fetchMock = vi.fn(async (_url: string | URL) => new Response('[]', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await createFetchSourceEvents('eb-token')(CUPERTINO, new Date('2026-12-17T13:00:00Z'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new URL(String(fetchMock.mock.calls[0]![0])).hostname).toBe('webapi.legistar.com');
  });

  it('fails with both reasons when the fallback page fails too', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) =>
        new URL(String(url)).hostname === 'webapi.legistar.com' ? LEGISTAR_403() : new Response('', { status: 503, statusText: 'Service Unavailable' })
      )
    );

    await expect(createFetchSourceEvents('eb-token')(CUPERTINO, new Date('2026-12-17T13:00:00Z'))).rejects.toThrow(
      'legistar: cupertino events fetch failed: 403 Forbidden; fallback openCitiesMeetings: openCitiesMeetings: page fetch failed: 503 Service Unavailable'
    );
  });

  it('fails with the Legistar error alone for a source without a fallback', async () => {
    const fetchMock = vi.fn(async () => LEGISTAR_403());
    vi.stubGlobal('fetch', fetchMock);
    const withoutFallback: LegistarSourceConfig = { ...CUPERTINO, fallback: undefined };

    await expect(createFetchSourceEvents('eb-token')(withoutFallback, new Date())).rejects.toThrow('legistar: cupertino events fetch failed: 403 Forbidden');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
