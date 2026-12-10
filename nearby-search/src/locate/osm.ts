// Thin client for the two public OpenStreetMap services the locator uses: Nominatim (addresses and
// named places) and Overpass (street geometry). Both ask callers to identify themselves with a
// User-Agent and not to repeat queries, so every successful response is cached for 24 hours in the
// Workers Cache API. A non-2xx — or an Overpass runtime error, which arrives as HTTP 200 with a
// `remark` and partial results — throws OsmError rather than looking like "nothing found".
// Overpass queries go to each server in config osm.overpassUrls in turn until one answers.
import type { Config } from '../config';

export interface NominatimHit {
  lat: string;
  lon: string;
  display_name: string;
  // [south, north, west, east] as strings, as Nominatim's jsonv2 sends it.
  boundingbox?: [string, string, string, string];
}

export type OverpassElement =
  | { type: 'node'; id: number; lat: number; lon: number; tags?: Record<string, string> }
  | { type: 'way'; id: number; nodes: number[]; geometry?: { lat: number; lon: number }[]; tags?: Record<string, string> };

export interface OverpassResponse {
  elements: OverpassElement[];
  remark?: string;
}

export interface OsmClient {
  // `query` is a ready-made query string (q=…&format=jsonv2&…) appended to `<nominatimUrl>/search?`.
  nominatim(query: string): Promise<NominatimHit[]>;
  overpass(ql: string): Promise<OverpassResponse>;
}

export class OsmError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'OsmError';
    this.status = status;
  }
}

const CACHE_SECONDS = 24 * 60 * 60;
// Per Overpass server: a little longer than the queries' own [timeout:25], so a busy server that
// gives up still gets to say so. A server that never answers costs this much before the next one.
const OVERPASS_ATTEMPT_MS = 30_000;

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function createOsmClient(cfg: Config['osm'], cache?: Cache): OsmClient {
  // Resolved lazily so tests that pass a fake never touch the Workers-only global. The cast: this
  // tsconfig also loads the DOM lib, whose CacheStorage has no `default`.
  const store = (): Cache => cache ?? (caches as unknown as { default: Cache }).default;

  async function cached<T>(cacheKey: string): Promise<T | undefined> {
    const hit = await store().match(cacheKey);
    return hit ? ((await hit.json()) as T) : undefined;
  }

  async function remember(cacheKey: string, text: string): Promise<void> {
    await store().put(
      cacheKey,
      new Response(text, { headers: { 'Content-Type': 'application/json', 'Cache-Control': `max-age=${CACHE_SECONDS}` } }),
    );
  }

  // One request, checked: no answer (network failure or timeout), a non-2xx, a body that isn't
  // JSON, or one `check` rejects all throw OsmError. Returns the raw text too, for the cache.
  async function fetchJson<T>(url: string, init: RequestInit, service: string, check?: (body: T) => void): Promise<{ body: T; text: string }> {
    const headers = new Headers(init.headers);
    headers.set('User-Agent', cfg.userAgent);
    headers.set('Accept', 'application/json');
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers });
    } catch (err) {
      throw new OsmError(`${service} did not answer (${err instanceof Error ? err.name : 'unknown'})`, 504);
    }
    if (!res.ok) throw new OsmError(`${service} returned HTTP ${res.status}`, res.status);
    const text = await res.text();
    let body: T;
    try {
      body = JSON.parse(text) as T;
    } catch {
      throw new OsmError(`${service} returned a response that isn't JSON`, 502);
    }
    check?.(body);
    return { body, text };
  }

  return {
    async nominatim(query) {
      const url = `${withoutTrailingSlashes(cfg.nominatimUrl)}/search?${query}`;
      const hit = await cached<NominatimHit[]>(url);
      if (hit) return hit;
      // An error object (`{"error": …}`) in place of the hit list is a failure, never cached.
      const { body, text } = await fetchJson<NominatimHit[]>(url, { method: 'GET' }, 'Nominatim', (res) => {
        if (!Array.isArray(res)) throw new OsmError('Nominatim returned no result array', 502);
      });
      await remember(url, text);
      return body;
    },

    async overpass(ql) {
      const form = new URLSearchParams({ data: ql }).toString();
      // The Cache API only stores GET requests, so a POST is keyed by a synthetic GET URL. It names
      // the first server whichever one answered: they all serve the same OpenStreetMap data.
      const cacheKey = `${cfg.overpassUrls[0]}?body=${await sha256Hex(form)}`;
      const hit = await cached<OverpassResponse>(cacheKey);
      if (hit) return hit;

      // The public servers are often overloaded, so try each in turn. A 400 means the query itself
      // is wrong and would fail the same everywhere.
      let failure: OsmError | undefined;
      for (const url of cfg.overpassUrls) {
        try {
          const { body, text } = await fetchJson<OverpassResponse>(
            url,
            {
              method: 'POST',
              body: form,
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              signal: AbortSignal.timeout(OVERPASS_ATTEMPT_MS),
            },
            'Overpass',
            (res) => {
              if (res.remark && /error/i.test(res.remark)) throw new OsmError('Overpass reported a runtime error', 502);
              if (!Array.isArray(res.elements)) throw new OsmError('Overpass returned no elements array', 502);
            },
          );
          await remember(cacheKey, text);
          return body;
        } catch (err) {
          if (!(err instanceof OsmError) || err.status === 400) throw err;
          console.warn('nearby-search: Overpass server failed', new URL(url).host, err.message);
          failure = err;
        }
      }
      throw failure!;
    },
  };
}

// A loop, not /\/+$/: that regex backtracks polynomially on a long run of slashes (CodeQL).
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}
