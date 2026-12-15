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
      onFail?.(`status ${res.status} from ${res.headers.get('server') ?? 'unknown server'}`);
      return null;
    }
    return await res.text();
  } catch (err) {
    onFail?.(err instanceof Error ? err.name : 'error');
    return null;
  }
}

/** The configured pages first, then sitemap pages, up to maxPages, without repeats. */
export async function pagesToScan(config: SiteConfig, fetchFn: FetchFn): Promise<string[]> {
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
    const xml = await getText(fetchFn, `${config.origin}/sitemap.xml`, config.fetchTimeoutMs);
    if (xml) sitemapPaths(xml, config.origin).forEach(add);
  }
  return out;
}

/** Fetches every page and records the third-party URLs and tag IDs each one loads. */
export async function scanSite(config: SiteConfig, vendors: Vendor[], fetchFn: FetchFn, now: Date): Promise<ScanReport> {
  const paths = await pagesToScan(config, fetchFn);
  const resources = new Map<string, Resource>();
  const ids = new Map<string, TagId>();
  const scanned: string[] = [];
  const failed: string[] = [];
  const signals = new Map<string, string[]>();
  const signalPatterns = vendors.flatMap((v) => (v.signals ?? []).map((p) => ({ vendorId: v.id, re: new RegExp(p) })));
  const patterns = vendors.flatMap((v) => v.idPatterns.map((p) => ({ vendorId: v.id, re: new RegExp(p, 'g') })));

  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const bodies = await Promise.all(batch.map((p) => getText(fetchFn, config.origin + p, config.fetchTimeoutMs)));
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
