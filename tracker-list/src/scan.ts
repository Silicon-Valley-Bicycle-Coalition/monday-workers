import { extractFromHtml, sitemapPaths } from './extract';
import { isFirstParty } from './match';
import type { Resource, ScanReport, SiteConfig, TagId, Vendor } from './types';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

// A loop, not /\/+$/: that regex backtracks quadratically on a long run of slashes followed by
// another character (CodeQL), and sitemap paths come from outside.
export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

export const USER_AGENT = 'svbc-tracker-list (SVBC privacy page scanner)';
const BATCH = 6;

/** The zone's skip rule lets a request through the bot challenge when this header holds SCAN_TOKEN. */
export const SCAN_HEADER = 'X-SVBC-Tracker-Scan';
const MAX_REDIRECTS = 5;

/**
 * Adds SCAN_HEADER to requests for the site itself. A scan that a visit starts goes straight to
 * Squarespace, but one that the cron starts comes in through the zone's front door, where the bot
 * rules answer 403. Redirects are followed by hand, so the token never goes to another site.
 */
export function withScanToken(fetchFn: FetchFn, origin: string, token: string | undefined): FetchFn {
  if (!token) return fetchFn;
  return async (input, init) => {
    let url = new URL(input);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (url.origin !== origin) return fetchFn(url.href, init);
      const headers = new Headers(init?.headers);
      headers.set(SCAN_HEADER, token);
      const res = await fetchFn(url.href, { ...init, headers, redirect: 'manual' });
      const location = res.headers.get('location');
      if (res.status < 300 || res.status >= 400 || !location) return res;
      await res.body?.cancel();
      url = new URL(location, url);
    }
    throw new Error('too many redirects');
  };
}

/** Fetches a page of the site the way the scan does. Returns null on any failure. */
export async function getText(
  fetchFn: FetchFn,
  url: string,
  timeoutMs: number,
  onFail?: (why: string) => void,
): Promise<string | null> {
  try {
    const res = await fetchFn(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xml;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const mitigated = res.headers.get('cf-mitigated');
      onFail?.(`status ${res.status} from ${res.headers.get('server') ?? 'unknown server'}${mitigated ? `, ${mitigated}` : ''}`);
      return null;
    }
    return await res.text();
  } catch (err) {
    onFail?.(err instanceof Error ? err.name : 'error');
    return null;
  }
}

/** The configured pages first, then sitemap pages, up to maxPages, without repeats. */
export async function pagesToScan(
  config: SiteConfig,
  fetchFn: FetchFn,
  onFail?: (why: string) => void,
): Promise<string[]> {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => {
    const path = p.length > 1 ? trimTrailingSlashes(p) || '/' : p;
    if (!seen.has(path) && out.length < config.maxPages) {
      seen.add(path);
      out.push(path);
    }
  };
  config.pages.forEach(add);
  if (config.sitemap && out.length < config.maxPages) {
    const xml = await getText(fetchFn, `${config.origin}/sitemap.xml`, config.fetchTimeoutMs, onFail);
    if (xml) sitemapPaths(xml, config.origin).forEach(add);
  }
  return out;
}

/** Fetches every page and records the third-party URLs and tag IDs each one loads. */
export async function scanSite(
  config: SiteConfig,
  vendors: Vendor[],
  fetchFn: FetchFn,
  now: Date,
  onFail?: (why: string) => void,
): Promise<ScanReport> {
  const paths = await pagesToScan(config, fetchFn, onFail);
  const resources = new Map<string, Resource>();
  const ids = new Map<string, TagId>();
  const scanned: string[] = [];
  const failed: string[] = [];
  const signals = new Map<string, string[]>();
  const signalPatterns = vendors.flatMap((v) => (v.signals ?? []).map((p) => ({ vendorId: v.id, re: new RegExp(p) })));
  const patterns = vendors.flatMap((v) => v.idPatterns.map((p) => ({ vendorId: v.id, re: new RegExp(p, 'g') })));

  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const bodies = await Promise.all(batch.map((p) => getText(fetchFn, config.origin + p, config.fetchTimeoutMs, onFail)));
    batch.forEach((path, j) => {
      const html = bodies[j];
      if (html == null) {
        failed.push(path);
        return;
      }
      scanned.push(path);
      const { urls, idText } = extractFromHtml(html, new URL(config.origin + path));
      for (const u of urls) {
        if (isFirstParty(config.firstPartyHosts, u.hostname)) continue;
        const key = u.hostname + u.pathname;
        const r = resources.get(key) ?? { host: u.hostname, path: u.pathname, pages: [] };
        if (!r.pages.includes(path)) r.pages.push(path);
        resources.set(key, r);
      }
      for (const { vendorId, re } of patterns) {
        for (const m of idText.matchAll(re)) {
          const value = m[1] ?? m[0];
          const key = `${vendorId}:${value}`;
          const t = ids.get(key) ?? { vendorId, value, pages: [] };
          if (!t.pages.includes(path)) t.pages.push(path);
          ids.set(key, t);
        }
      }
      for (const { vendorId, re } of signalPatterns) {
        if (!re.test(idText)) continue;
        const pages = signals.get(vendorId) ?? [];
        if (!pages.includes(path)) pages.push(path);
        signals.set(vendorId, pages);
      }
    });
  }

  return {
    scannedAt: now.toISOString(),
    origin: config.origin,
    pages: scanned,
    failedPages: failed,
    resources: [...resources.values()].sort((a, b) => (a.host + a.path).localeCompare(b.host + b.path)),
    ids: [...ids.values()].sort((a, b) => a.value.localeCompare(b.value)),
    signals: [...signals.entries()].map(([vendorId, pages]) => ({ vendorId, pages })).sort((a, b) => a.vendorId.localeCompare(b.vendorId)),
  };
}
