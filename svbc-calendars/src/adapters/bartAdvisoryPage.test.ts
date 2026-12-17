import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchBartAdvisoryPageEvents } from './bartAdvisoryPage';
import { BART_2026_PAGE, BART_EMPTY_YEAR_PAGE } from './legistarFallback.fixture';
import type { BartAdvisoryPageConfig, LegistarSourceConfig } from '../types';

const FALLBACK: BartAdvisoryPageConfig = {
  adapter: 'bartAdvisoryPage',
  pageUrl: 'https://www.bart.gov/about/bod/advisory/bicycle',
  meetingTime: '6:00 PM',
  location: 'Zoom',
};
const SOURCE: LegistarSourceConfig = {
  id: 'bart',
  name: 'BART',
  committeeName: 'BART Bicycle Advisory Task Force',
  adapter: 'legistar',
  client: 'bart',
  bodyId: 182,
  fallback: FALLBACK,
};

function stubYears(pages: Record<string, string | Response>) {
  const fetchMock = vi.fn(async (url: string | URL) => {
    const year = new URL(String(url)).searchParams.get('year') ?? '';
    const page = pages[year];
    if (page === undefined) {
      throw new Error(`unexpected fetch ${String(url)}`);
    }
    return typeof page === 'string' ? new Response(page, { status: 200 }) : page;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('fetchBartAdvisoryPageEvents', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reads last year's and this year's pages and keeps meetings from 90 days back, at the configured time", async () => {
    const fetchMock = stubYears({ '2025': BART_EMPTY_YEAR_PAGE, '2026': BART_2026_PAGE });

    const events = await fetchBartAdvisoryPageEvents(SOURCE, FALLBACK, new Date('2026-12-17T20:00:00Z'));

    expect(fetchMock.mock.calls.map((call) => String(call[0])).sort()).toEqual([
      'https://www.bart.gov/about/bod/advisory/bicycle?year=2025',
      'https://www.bart.gov/about/bod/advisory/bicycle?year=2026',
    ]);
    expect(events).toEqual([
      {
        sourceId: 'bart',
        externalId: '2026-12-07',
        title: 'BART Bicycle Advisory Task Force',
        committeeName: 'BART Bicycle Advisory Task Force',
        startUtc: '2026-12-08T02:00:00.000Z', // 6:00 PM PST
        endUtc: null,
        location: 'Zoom',
        url: 'https://www.bart.gov/sites/default/files/2026-12/%5BBBATF%20Agenda%2012-07-2026%5D_with%20attachments.pdf',
      },
      {
        sourceId: 'bart',
        externalId: '2026-10-05',
        title: 'BART Bicycle Advisory Task Force',
        committeeName: 'BART Bicycle Advisory Task Force',
        startUtc: '2026-10-06T01:00:00.000Z', // 6:00 PM PDT
        endUtc: null,
        location: 'Zoom',
        url: 'https://www.bart.gov/sites/default/files/2026-09/%5BBBATF%20Agenda%2010-05-2026%5D%26Attachments_0.pdf',
      },
    ]);
  });

  it("keeps December's meeting in early January, before the new year's first agenda is posted", async () => {
    stubYears({ '2026': BART_2026_PAGE, '2027': BART_EMPTY_YEAR_PAGE });

    const events = await fetchBartAdvisoryPageEvents(SOURCE, FALLBACK, new Date('2027-01-05T20:00:00Z'));

    expect(events.map((event) => event.externalId)).toEqual(['2026-12-07']);
  });

  it('resolves a relative agenda link, and links the committee page when a row has none', async () => {
    const page = `<table><tr><td><time>02.01.27</time></td><td>Bicycle Task Force</td><td><a href="/sites/default/files/2027-01/agenda.pdf">Agenda</a></td></tr>
<tr><td><time> 04.05.27 </time></td><td>Bicycle Task Force</td><td></td></tr></table>`;
    stubYears({ '2026': BART_EMPTY_YEAR_PAGE, '2027': page });

    const events = await fetchBartAdvisoryPageEvents(SOURCE, { ...FALLBACK, location: undefined }, new Date('2027-01-20T20:00:00Z'));

    expect(events.map((event) => [event.externalId, event.url, event.location])).toEqual([
      ['2027-02-01', 'https://www.bart.gov/sites/default/files/2027-01/agenda.pdf', null],
      ['2027-04-05', 'https://www.bart.gov/about/bod/advisory/bicycle', null],
    ]);
  });

  it('fails when neither page has a meeting row, so the markup change alerts instead of emptying the feed', async () => {
    stubYears({ '2025': BART_EMPTY_YEAR_PAGE, '2026': '<html><body>Something went wrong</body></html>' });

    await expect(fetchBartAdvisoryPageEvents(SOURCE, FALLBACK, new Date('2026-12-17T20:00:00Z'))).rejects.toThrow(
      'bartAdvisoryPage: no meeting rows on the committee page'
    );
  });

  it('fails on an HTTP error', async () => {
    stubYears({ '2025': BART_EMPTY_YEAR_PAGE, '2026': new Response('', { status: 503, statusText: 'Service Unavailable' }) });

    await expect(fetchBartAdvisoryPageEvents(SOURCE, FALLBACK, new Date('2026-12-17T20:00:00Z'))).rejects.toThrow(
      'bartAdvisoryPage: 2026 page fetch failed: 503 Service Unavailable'
    );
  });
});
