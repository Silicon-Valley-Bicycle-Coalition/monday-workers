import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOsmClient, OsmError, type NominatimHit, type OsmClient, type OverpassResponse } from './osm';
import { resolveLocation } from './resolve';
import segment from './fixtures/stevens-creek-segment.json';
import intersection from './fixtures/bascom-hamilton-intersection.json';
import divided from './fixtures/divided-carriageway.json';

const AREA: [number, number, number, number] = [36.89, -122.53, 37.71, -121.2];
const OSM_CONFIG = {
  nominatimUrl: 'https://nominatim.example',
  overpassUrls: ['https://overpass.example/api/interpreter'],
  userAgent: 'svbc-nearby-search (test)',
};

type Way = { type: 'way'; id: number; nodes: number[]; tags: Record<string, string>; geometry?: { lat: number; lon: number }[] };

// A fake client that answers every Overpass query with one canned response and records the QL.
function fakeOsm(overpass: unknown, hits: NominatimHit[] = []) {
  const calls = { overpass: [] as string[], nominatim: [] as string[] };
  const osm: OsmClient = {
    async nominatim(q) {
      calls.nominatim.push(q);
      return hits;
    },
    async overpass(ql) {
      calls.overpass.push(ql);
      return overpass as OverpassResponse;
    },
  };
  return { osm, calls };
}

// [lng, lat] of every node a road way shares with a way of the cross street, read straight from
// the fixture, so the test doesn't reuse the code under test to find crossings.
function crossingCoords(elements: unknown[], road: string, cross: RegExp): number[][] {
  const ways = elements as Way[];
  const coords = new Map<number, number[]>();
  for (const w of ways.filter((w) => w.tags.name === road && w.geometry)) {
    w.nodes.forEach((n, i) => coords.set(n, [w.geometry![i]!.lon, w.geometry![i]!.lat]));
  }
  const shared = ways.filter((w) => cross.test(w.tags.name ?? '')).flatMap((w) => w.nodes.filter((n) => coords.has(n)));
  return [...new Set(shared)].map((n) => coords.get(n)!);
}

describe('resolveLocation: segment', () => {
  const query = { kind: 'segment', road: 'Stevens Creek Boulevard', from: 'Saratoga Avenue', to: 'Winchester Boulevard' } as const;

  it('follows the road between the two crossings', async () => {
    const { osm, calls } = fakeOsm(segment);
    const result = await resolveLocation(query, osm, AREA);
    expect(calls.overpass).toEqual([segment._query.trim()]);
    if (result.kind !== 'line') throw new Error(`expected a line, got ${JSON.stringify(result)}`);
    expect(result.label).toBe('Stevens Creek Boulevard from Saratoga Avenue to Winchester Boulevard');
    expect(result.geometry.type).toBe('LineString');
    const coords = result.geometry.coordinates;
    expect(crossingCoords(segment.elements, 'Stevens Creek Boulevard', /Saratoga Avenue$/)).toContainEqual(coords[0]);
    expect(crossingCoords(segment.elements, 'Stevens Creek Boulevard', /Winchester Boulevard$/)).toContainEqual(coords.at(-1));
    expect(Math.abs(result.lengthMiles - segment._handMeasuredMiles) / segment._handMeasuredMiles).toBeLessThan(0.05);
  });

  it('still returns a line on a divided road of two one-way ways', async () => {
    const { osm } = fakeOsm(divided);
    const result = await resolveLocation({ kind: 'segment', road: 'Example Road', from: 'West Street', to: 'East Street' }, osm, AREA);
    if (result.kind !== 'line') throw new Error(`expected a line, got ${JSON.stringify(result)}`);
    // The shorter, north carriageway: nodes 1-2-3-4.
    expect(result.geometry.coordinates).toEqual([
      [-121.93, 37.301],
      [-121.925, 37.301],
      [-121.92, 37.301],
      [-121.915, 37.301],
    ]);
    expect(result.lengthMiles).toBeCloseTo(0.8245, 2);
  });

  // Main Street runs through two towns ~7 miles apart, crossed by First and Second Street in each.
  const geomWay = (id: number, name: string, pts: [number, number, number][]) =>
    ({ type: 'way', id, nodes: pts.map((p) => p[0]), tags: { highway: 'residential', name }, geometry: pts.map(([, lat, lon]) => ({ lat, lon })) });
  const plain = (id: number, name: string, nodes: number[]) => ({ type: 'way', id, nodes, tags: { highway: 'residential', name } });
  const TWO_TOWN_SEGMENT = {
    elements: [
      geomWay(1, 'Main Street', [[1, 37.3, -121.93], [2, 37.3, -121.925]]),
      geomWay(2, 'Main Street', [[3, 37.4, -121.93], [4, 37.4, -121.925]]),
      plain(11, 'First Street', [1, 91]), plain(12, 'First Street', [3, 93]),
      plain(21, 'South Second Street', [2, 92]), plain(22, 'South Second Street', [4, 94]),
    ],
  };
  const segQuery = { kind: 'segment', road: 'Main Street', from: 'First Street', to: 'Second Street' } as const;

  it('refuses a segment whose crossings are found in more than one place', async () => {
    const { osm } = fakeOsm(TWO_TOWN_SEGMENT);
    expect(await resolveLocation(segQuery, osm, AREA)).toEqual({
      kind: 'not-found',
      message: 'Main Street between First Street and Second Street was found in more than one place — add the city, e.g. "Main Street between First Street and Second Street, San Jose".',
    });
  });

  it('resolves the segment inside the named city, labelled with the matched names', async () => {
    const oneTown = { elements: TWO_TOWN_SEGMENT.elements.filter((e) => [1, 11, 21].includes(e.id)) };
    const hit: NominatimHit = { lat: '37.3', lon: '-121.93', display_name: 'Campbell', boundingbox: ['37.25', '37.35', '-122.0', '-121.9'] };
    const { osm, calls } = fakeOsm(oneTown, [hit]);
    const result = await resolveLocation({ ...segQuery, city: 'Campbell' }, osm, AREA);
    expect(calls.overpass[0]).toContain('[bbox:37.25,-122,37.35,-121.9];');
    if (result.kind !== 'line') throw new Error(`expected a line, got ${JSON.stringify(result)}`);
    expect(result.label).toBe('Main Street from First Street to South Second Street');
  });

  it('names the cross street that never meets the road', async () => {
    const withoutSaratoga = { ...segment, elements: (segment.elements as unknown as Way[]).filter((e) => !/Saratoga/.test(e.tags.name ?? '')) };
    const { osm } = fakeOsm(withoutSaratoga);
    expect(await resolveLocation(query, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "Saratoga Avenue doesn't cross Stevens Creek Boulevard in OpenStreetMap.",
    });
  });

  it('names the to street when that crossing is the missing one', async () => {
    const withoutWinchester = { ...segment, elements: (segment.elements as unknown as Way[]).filter((e) => !/Winchester/.test(e.tags.name ?? '')) };
    const { osm } = fakeOsm(withoutWinchester);
    expect(await resolveLocation(query, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "Winchester Boulevard doesn't cross Stevens Creek Boulevard in OpenStreetMap.",
    });
  });

  it('reports a road it cannot follow between the crossings', async () => {
    // Two stretches of Example Road that share no node: each cross street meets a different one.
    const broken = {
      elements: [
        { type: 'way', id: 1, nodes: [1, 2], tags: { highway: 'primary', name: 'Example Road' }, geometry: [{ lat: 37.3, lon: -121.93 }, { lat: 37.3, lon: -121.925 }] },
        { type: 'way', id: 2, nodes: [3, 4], tags: { highway: 'primary', name: 'Example Road' }, geometry: [{ lat: 37.3, lon: -121.92 }, { lat: 37.3, lon: -121.915 }] },
        { type: 'way', id: 3, nodes: [9, 1], tags: { highway: 'secondary', name: 'West Street' } },
        { type: 'way', id: 4, nodes: [4, 9], tags: { highway: 'secondary', name: 'East Street' } },
      ],
    };
    const { osm } = fakeOsm(broken);
    expect(await resolveLocation({ kind: 'segment', road: 'Example Road', from: 'West Street', to: 'East Street' }, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "Couldn't follow Example Road from West Street to East Street.",
    });
  });

  it('escapes regex characters in names', async () => {
    const { osm, calls } = fakeOsm({ elements: [] });
    await resolveLocation({ kind: 'segment', road: 'St. James (Old) Street', from: 'A+ Street', to: 'B Street' }, osm, AREA);
    // Regex-escaped (\. \( \) \+), then each backslash doubled inside the QL string literal.
    expect(calls.overpass[0]).toContain('"name"~"^((north|south|east|west) )?St\\\\. James \\\\(Old\\\\) Street$",i]->.road;');
    expect(calls.overpass[0]).toContain('"name"~"^((north|south|east|west) )?A\\\\+ Street$",i]->.from;');
  });
});

describe('resolveLocation: intersection', () => {
  it('returns the first node the two streets share, labelled with the names OSM matched', async () => {
    const { osm, calls } = fakeOsm(intersection);
    const result = await resolveLocation({ kind: 'intersection', a: 'Bascom Avenue', b: 'Hamilton Avenue' }, osm, AREA);
    expect(calls.overpass).toEqual([intersection._query.trim()]);
    expect(calls.nominatim).toEqual([]);
    expect(result).toEqual({ kind: 'point', lat: 37.2942561, lng: -121.9316119, label: 'South Bascom Avenue & East Hamilton Avenue' });
  });

  // Main Street meets First Street in two towns ~7 miles apart.
  const node = (id: number, lat: number, lon: number) => ({ type: 'node', id, lat, lon });
  const way = (id: number, name: string, nodes: number[]) => ({ type: 'way', id, nodes, tags: { highway: 'residential', name } });
  const TWO_TOWNS = {
    elements: [
      node(1, 37.3, -121.93), node(2, 37.4, -121.93),
      way(10, 'Main Street', [1, 101]), way(11, 'North Main Street', [2, 102]),
      way(20, 'First Street', [1, 201]), way(21, 'First Street', [2, 202]),
    ],
  };
  const ONE_TOWN = { elements: TWO_TOWNS.elements.filter((e) => ![2, 11, 21].includes(e.id)) };
  const SAN_JOSE: NominatimHit = { lat: '37.33', lon: '-121.89', display_name: 'San Jose, Santa Clara County, California', boundingbox: ['37.1', '37.35', '-122.0', '-121.5'] };

  it('refuses a street pair that meets in more than one place, without a city', async () => {
    const { osm } = fakeOsm(TWO_TOWNS);
    expect(await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street' }, osm, AREA)).toEqual({
      kind: 'not-found',
      message: 'Main Street & First Street was found in more than one place — add the city, e.g. "Main Street & First Street, San Jose".',
    });
  });

  it('narrows the Overpass bbox to the city (clipped to the service area) and resolves one place', async () => {
    const calls = { overpass: [] as string[], nominatim: [] as string[] };
    const osm: OsmClient = {
      async nominatim(q) { calls.nominatim.push(q); return [SAN_JOSE]; },
      // Answers the city-bounded query with only the San Jose crossing.
      async overpass(ql) { calls.overpass.push(ql); return (ql.includes('[bbox:37.1,-122,37.35,-121.5]') ? ONE_TOWN : TWO_TOWNS) as OverpassResponse; },
    };
    const result = await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street', city: 'San Jose' }, osm, AREA);
    expect(result).toEqual({ kind: 'point', lat: 37.3, lng: -121.93, label: 'Main Street & First Street' });
    expect(Object.fromEntries(new URLSearchParams(calls.nominatim[0]))).toMatchObject({ q: 'San Jose, CA', bounded: '1', viewbox: '-122.53,37.71,-121.2,36.89' });
    expect(calls.overpass[0]).toMatch(/^\[out:json\]\[timeout:25\]\[bbox:37.1,-122,37.35,-121.5\];/);
  });

  it('clips a city bbox that spills past the service area', async () => {
    const big: NominatimHit = { ...SAN_JOSE, boundingbox: ['36.5', '37.35', '-123', '-121.5'] };
    const { osm, calls } = fakeOsm(ONE_TOWN, [big]);
    await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street', city: 'San Jose' }, osm, AREA);
    expect(calls.overpass[0]).toContain('[bbox:36.89,-122.53,37.35,-121.5];');
  });

  it('still refuses two places inside the named city', async () => {
    const { osm } = fakeOsm(TWO_TOWNS, [SAN_JOSE]);
    const result = await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street', city: 'San Jose' }, osm, AREA);
    expect(result).toEqual({ kind: 'not-found', message: 'Main Street & First Street was found in more than one place in San Jose.' });
  });

  it('reports a city OpenStreetMap cannot find, without querying Overpass', async () => {
    const { osm, calls } = fakeOsm(ONE_TOWN, []);
    expect(await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street', city: 'Atlantis' }, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "OpenStreetMap couldn't find the city 'Atlantis'.",
    });
    expect(calls.overpass).toEqual([]);
  });

  it('reports a city whose bbox lies outside the service area as not found', async () => {
    const far: NominatimHit = { ...SAN_JOSE, boundingbox: ['40', '41', '-120', '-119'] };
    const { osm } = fakeOsm(ONE_TOWN, [far]);
    expect((await resolveLocation({ kind: 'intersection', a: 'Main Street', b: 'First Street', city: 'Reno' }, osm, AREA)).kind).toBe('not-found');
  });

  it('reports streets that never meet', async () => {
    const { osm } = fakeOsm({ elements: [] });
    expect(await resolveLocation({ kind: 'intersection', a: 'Bascom Avenue', b: 'Page Mill Road' }, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "Bascom Avenue and Page Mill Road don't meet in OpenStreetMap.",
    });
  });
});

describe('resolveLocation: address and place', () => {
  it('searches Nominatim bounded to the service area', async () => {
    const hit = { lat: '37.4194', lon: '-122.1100', display_name: '600, East Meadow Drive, Palo Alto, CA 94306' } as NominatimHit;
    const { osm, calls } = fakeOsm({ elements: [] }, [hit]);
    const result = await resolveLocation({ kind: 'address', text: '600 E Meadow Dr, Palo Alto, CA 94306' }, osm, AREA);
    expect(result).toEqual({ kind: 'point', lat: 37.4194, lng: -122.11, label: hit.display_name });
    const params = new URLSearchParams(calls.nominatim[0]);
    expect(Object.fromEntries(params)).toEqual({
      q: '600 E Meadow Dr, Palo Alto, CA 94306',
      format: 'jsonv2',
      limit: '1',
      countrycodes: 'us',
      bounded: '1',
      viewbox: '-122.53,37.71,-121.2,36.89',
    });
  });

  it('reports a place Nominatim cannot find', async () => {
    const { osm } = fakeOsm({ elements: [] }, []);
    expect(await resolveLocation({ kind: 'place', text: 'Nowhere Station' }, osm, AREA)).toEqual({
      kind: 'not-found',
      message: "OpenStreetMap couldn't find 'Nowhere Station' in Santa Clara or San Mateo County.",
    });
  });
});

describe('createOsmClient', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeCache() {
    const store = new Map<string, Response>();
    const cache = {
      async match(req: RequestInfo | URL) {
        const hit = store.get(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url);
        return hit?.clone();
      },
      async put(req: RequestInfo | URL, res: Response) {
        store.set(typeof req === 'string' ? req : req instanceof URL ? req.href : req.url, res.clone());
      },
    };
    return { cache: cache as unknown as Cache, store };
  }

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('sends the User-Agent and serves a repeat Overpass query from the cache', async () => {
    const fetchMock = vi.fn(async () => json({ elements: [{ type: 'node', id: 1, lat: 37, lon: -122 }] }));
    vi.stubGlobal('fetch', fetchMock);
    const { cache, store } = fakeCache();
    const osm = createOsmClient(OSM_CONFIG, cache);

    const first = await osm.overpass('node(1); out;');
    const second = await osm.overpass('node(1); out;');

    expect(first).toEqual(second);
    expect(first.elements).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(OSM_CONFIG.overpassUrls[0]);
    expect(init.method).toBe('POST');
    expect(new Headers(init.headers).get('user-agent')).toBe(OSM_CONFIG.userAgent);
    expect(new URLSearchParams(init.body as string).get('data')).toBe('node(1); out;');
    // Keyed by a GET URL derived from the POST body, cached for 24 hours.
    const [key] = [...store.keys()];
    expect(key).toMatch(/^https:\/\/overpass\.example\/api\/interpreter\?body=[0-9a-f]{64}$/);
    expect(store.get(key!)!.headers.get('cache-control')).toBe('max-age=86400');

    await osm.overpass('node(2); out;');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends the User-Agent and caches a repeat Nominatim search', async () => {
    const fetchMock = vi.fn(async () => json([{ lat: '37', lon: '-122', display_name: 'Somewhere' }]));
    vi.stubGlobal('fetch', fetchMock);
    const osm = createOsmClient(OSM_CONFIG, fakeCache().cache);

    expect(await osm.nominatim('q=Somewhere&format=jsonv2')).toEqual([{ lat: '37', lon: '-122', display_name: 'Somewhere' }]);
    await osm.nominatim('q=Somewhere&format=jsonv2');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://nominatim.example/search?q=Somewhere&format=jsonv2');
    expect(new Headers(init.headers).get('user-agent')).toBe(OSM_CONFIG.userAgent);
  });

  it('throws OsmError with the status on a non-2xx and does not cache it', async () => {
    const fetchMock = vi.fn(async () => new Response('too many requests', { status: 429 }));
    vi.stubGlobal('fetch', fetchMock);
    const { cache, store } = fakeCache();
    const osm = createOsmClient(OSM_CONFIG, cache);

    const error = await osm.overpass('node(1); out;').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OsmError);
    expect((error as OsmError).status).toBe(429);
    expect(store.size).toBe(0);
  });

  it('treats an Overpass runtime error (HTTP 200 with a remark) as a failure, not an empty result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ elements: [], remark: 'runtime error: Query timed out in "query" at line 2 after 26 seconds.' })));
    const { cache, store } = fakeCache();
    const error = await createOsmClient(OSM_CONFIG, cache).overpass('node(1); out;').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OsmError);
    expect(store.size).toBe(0);
  });

  describe('with several Overpass servers', () => {
    const SERVERS = { ...OSM_CONFIG, overpassUrls: ['https://a.example/api', 'https://b.example/api', 'https://c.example/api'] };
    const answer = { elements: [{ type: 'node', id: 1, lat: 37, lon: -122 }] };
    const calledUrls = (mock: ReturnType<typeof vi.fn>) => mock.mock.calls.map((c) => c[0]);

    it('moves on when a server does not answer or is busy, and caches the answer under the first server', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchMock = vi.fn(async (url: string) => {
        if (url.startsWith('https://a.')) throw new DOMException('The operation timed out.', 'TimeoutError');
        if (url.startsWith('https://b.')) return new Response('busy', { status: 504 });
        return json(answer);
      });
      vi.stubGlobal('fetch', fetchMock);
      const { cache, store } = fakeCache();
      const osm = createOsmClient(SERVERS, cache);

      expect(await osm.overpass('node(1); out;')).toEqual(answer);
      expect(calledUrls(fetchMock)).toEqual(SERVERS.overpassUrls);
      expect([...store.keys()][0]).toMatch(/^https:\/\/a\.example\/api\?body=/);
      // Every attempt carries its own timeout.
      for (const call of fetchMock.mock.calls) expect((call as unknown as [string, RequestInit])[1].signal).toBeInstanceOf(AbortSignal);

      await osm.overpass('node(1); out;');
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('moves on after an Overpass runtime error', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchMock = vi.fn(async (url: string) =>
        url.startsWith('https://a.') ? json({ elements: [], remark: 'runtime error: Query timed out' }) : json(answer),
      );
      vi.stubGlobal('fetch', fetchMock);
      expect(await createOsmClient(SERVERS, fakeCache().cache).overpass('node(1); out;')).toEqual(answer);
      expect(calledUrls(fetchMock)).toEqual(SERVERS.overpassUrls.slice(0, 2));
    });

    it('stops at a 400, which every server would give', async () => {
      const fetchMock = vi.fn(async () => new Response('bad query', { status: 400 }));
      vi.stubGlobal('fetch', fetchMock);
      const error = await createOsmClient(SERVERS, fakeCache().cache).overpass('nonsense').catch((e: unknown) => e);
      expect((error as OsmError).status).toBe(400);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws the last failure when every server fails, caching nothing', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const fetchMock = vi.fn(async (url: string) => new Response('', { status: url.startsWith('https://c.') ? 429 : 503 }));
      vi.stubGlobal('fetch', fetchMock);
      const { cache, store } = fakeCache();
      const error = await createOsmClient(SERVERS, cache).overpass('node(1); out;').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OsmError);
      expect((error as OsmError).status).toBe(429);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(store.size).toBe(0);
    });
  });
});

describe('createOsmClient: Nominatim body', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('throws OsmError 502 and caches nothing when the body is not an array', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: 'Unable to geocode' }), { status: 200 })));
    const put = vi.fn();
    const cache = { match: async () => undefined, put } as unknown as Cache;
    const error = await createOsmClient(OSM_CONFIG, cache).nominatim('q=x').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OsmError);
    expect((error as OsmError).status).toBe(502);
    expect(put).not.toHaveBeenCalled();
  });
});
