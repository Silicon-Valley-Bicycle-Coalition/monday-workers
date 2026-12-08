import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchIqm2Events } from './iqm2';
import { VTA_CALENDAR_LIST_FIXTURE } from './iqm2.fixture';
import { SOURCE_USER_AGENT } from '../util/userAgent';
import type { Iqm2SourceConfig } from '../types';

const SOURCE: Iqm2SourceConfig = {
  id: 'vta-bpac',
  name: 'VTA',
  committeeName: 'Bicycle & Pedestrian Advisory Committee (BPAC)',
  adapter: 'iqm2',
  domain: 'santaclaravta.iqm2.com',
  board: 'Bicycle & Pedestrian Advisory Committee (BPAC)',
};

const NOW = new Date('2026-12-08T12:00:00Z');
const HQ = 'VTA Conference Room B-106, 3331 North First Street, San Jose, CA 95134';
const detail = (id: number) => `https://santaclaravta.iqm2.com/Citizens/Detail_Meeting.aspx?ID=${id}`;

function stubPage(html: string) {
  const fetchMock = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(html, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('fetchIqm2Events', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads the board's meetings from the list view, skipping every other group", async () => {
    const fetchMock = stubPage(VTA_CALENDAR_LIST_FIXTURE);

    const events = await fetchIqm2Events(SOURCE, NOW);

    const [url, init] = fetchMock.mock.calls[0]!;
    // 90 days back and 400 ahead of NOW, in the M/D/YYYY form the portal's own links use.
    expect(String(url)).toBe('https://santaclaravta.iqm2.com/Citizens/Calendar.aspx?View=List&From=9/9/2026&To=1/12/2028');
    expect(new Headers(init?.headers).get('User-Agent')).toBe(SOURCE_USER_AGENT);

    const base = { sourceId: 'vta-bpac', committeeName: SOURCE.committeeName, endUtc: null };
    expect(events).toEqual([
      // 6:30 pm PST
      { ...base, externalId: '4540', title: SOURCE.committeeName, startUtc: '2026-01-15T02:30:00.000Z', location: HQ, url: detail(4540) },
      // The cancelled SSTPO meeting (ID 4527) belongs to another group and is dropped.
      // 6:30 pm PDT; a meeting type other than Regular is named in the title.
      {
        ...base,
        externalId: '4742',
        title: `${SOURCE.committeeName} — Workshop Meeting`,
        startUtc: '2026-06-11T01:30:00.000Z',
        location: HQ,
        url: detail(4742),
      },
      { ...base, externalId: '1264', title: SOURCE.committeeName, startUtc: '2026-11-11T02:30:00.000Z', location: HQ, url: detail(1264) },
      { ...base, externalId: '4845', title: SOURCE.committeeName, startUtc: '2027-01-14T02:30:00.000Z', location: HQ, url: detail(4845) },
      // Location still "Tbd" on the portal: left out rather than shown as "Tbd, Tbd, CA".
      { ...base, externalId: '4848', title: SOURCE.committeeName, startUtc: '2027-04-08T01:30:00.000Z', location: null, url: detail(4848) },
    ]);
  });

  it('drops a cancelled meeting of the board', async () => {
    // The captured BPAC rows are all live, so mark one cancelled the way the SSTPO row is.
    stubPage(VTA_CALENDAR_LIST_FIXTURE.replaceAll('JANUARY 13, 2027  6:30 PM&#13;&#13;Board:&#09;Bicycle & Pedestrian Advisory Committee (BPAC)&#13;Type:&#09;Regular Meeting&#13;Status:&#09;Scheduled', 'JANUARY 13, 2027  6:30 PM&#13;&#13;Board:&#09;Bicycle & Pedestrian Advisory Committee (BPAC)&#13;Type:&#09;Regular Meeting&#13;Status:&#09;Cancelled'));

    const ids = (await fetchIqm2Events(SOURCE, NOW)).map((e) => e.externalId);

    expect(ids).toEqual(['4540', '4742', '1264', '4848']);
  });

  it('matches the board name exactly, not as a substring', async () => {
    stubPage(VTA_CALENDAR_LIST_FIXTURE);
    expect(await fetchIqm2Events({ ...SOURCE, board: 'BPAC' }, NOW)).toEqual([]);
  });

  it('throws when a row of the board has a date it cannot read', async () => {
    stubPage(VTA_CALENDAR_LIST_FIXTURE.replaceAll('WEDNESDAY, JANUARY 14, 2026  6:30 PM&#13;&#13;Board', 'Sometime in January&#13;&#13;Board'));
    await expect(fetchIqm2Events(SOURCE, NOW)).rejects.toThrow('iqm2: unparseable meeting date "Sometime in January" for meeting 4540');
  });

  // An agency's whole calendar is never empty across 16 months, so a page with no meeting rows
  // means the markup changed: fail (and alert, and serve the KV copy) instead of emptying the feed.
  it('throws when the page has no meeting rows at all', async () => {
    stubPage('<html><body>Sorry, an error occurred.</body></html>');
    await expect(fetchIqm2Events(SOURCE, NOW)).rejects.toThrow('iqm2: santaclaravta.iqm2.com list page has no meeting rows');
  });

  it('throws with a descriptive message on a non-OK response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 503, statusText: 'Service Unavailable' })));
    await expect(fetchIqm2Events(SOURCE, NOW)).rejects.toThrow('iqm2: santaclaravta.iqm2.com calendar fetch failed: 503 Service Unavailable');
  });
});
