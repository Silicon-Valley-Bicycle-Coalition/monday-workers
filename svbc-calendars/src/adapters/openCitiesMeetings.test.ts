import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchOpenCitiesMeetingsEvents } from './openCitiesMeetings';
import { CUPERTINO_COMMISSION_PAGE } from './legistarFallback.fixture';
import type { LegistarSourceConfig, OpenCitiesMeetingsConfig } from '../types';

const FALLBACK: OpenCitiesMeetingsConfig = {
  adapter: 'openCitiesMeetings',
  pageUrl: 'https://www.cupertino.gov/Your-City/Commissions-and-Committees/Commissions/Bicycle-Pedestrian-Commission',
};
const SOURCE: LegistarSourceConfig = {
  id: 'cupertino',
  name: 'Cupertino',
  committeeName: 'Bicycle Pedestrian Commission',
  adapter: 'legistar',
  client: 'cupertino',
  bodyId: 170,
  fallback: FALLBACK,
};
const LOCATION = '10185 North Stelling Road, Quinlan Conference Room and via Teleconference';

describe('fetchOpenCitiesMeetingsEvents', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads the Upcoming Meetings box, keyed by each meeting's Legistar event id", async () => {
    const fetchMock = vi.fn(async () => new Response(CUPERTINO_COMMISSION_PAGE, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const events = await fetchOpenCitiesMeetingsEvents(SOURCE, FALLBACK);

    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe(FALLBACK.pageUrl);
    expect(events).toEqual([
      {
        sourceId: 'cupertino',
        externalId: '5405',
        title: 'Bicycle Pedestrian Commission',
        committeeName: 'Bicycle Pedestrian Commission',
        startUtc: '2027-01-21T03:00:00.000Z', // 7:00 PM PST
        endUtc: null,
        location: LOCATION,
        url: 'https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=5405&GID=341&G=74359C04-A5F0-4CB2-A97A-0032996BB90E',
      },
      expect.objectContaining({ externalId: '5507', startUtc: '2027-01-29T03:00:00.000Z', location: LOCATION }),
      expect.objectContaining({ externalId: '5413', startUtc: '2027-02-18T03:00:00.000Z', location: LOCATION }),
    ]);
  });

  it('returns no meetings when the box is there but empty', async () => {
    const page = '<div class="widget"><h2 class="widget-title">Upcoming Meetings</h2><div class="widget-content"><p></p></div></div>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(page, { status: 200 })));

    expect(await fetchOpenCitiesMeetingsEvents(SOURCE, FALLBACK)).toEqual([]);
  });

  it('fails when the page has no Upcoming Meetings box, so a markup change alerts instead of emptying the feed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html><body>Page not found</body></html>', { status: 200 })));

    await expect(fetchOpenCitiesMeetingsEvents(SOURCE, FALLBACK)).rejects.toThrow('openCitiesMeetings: no "Upcoming Meetings" box on the commission page');
  });

  it('fails on an unparseable meeting date', async () => {
    const page = '<h2>Upcoming Meetings</h2><a href="https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=1"><p>Sometime soon</p></a>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(page, { status: 200 })));

    await expect(fetchOpenCitiesMeetingsEvents(SOURCE, FALLBACK)).rejects.toThrow('openCitiesMeetings: unparseable meeting date "Sometime soon" for meeting 1');
  });

  it('fails on an HTTP error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403, statusText: 'Forbidden' })));

    await expect(fetchOpenCitiesMeetingsEvents(SOURCE, FALLBACK)).rejects.toThrow('openCitiesMeetings: page fetch failed: 403 Forbidden');
  });
});
