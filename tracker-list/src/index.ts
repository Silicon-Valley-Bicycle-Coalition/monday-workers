import siteJson from '../config/site.json';
import vendorsJson from '../config/vendors.json';
import { classify } from './classify';
import { renderFragment, standalonePage } from './render';
import { scanSite, USER_AGENT, type FetchFn } from './scan';
import { injectFragment } from './shell';
import { isStale, readReport, takeScanLock, writeReport } from './store';
import type { SiteConfig, Vendor } from './types';

export interface Env {
  REPORTS: KVNamespace;
  REQUEST_RATE_LIMITER: RateLimit;
  ENVIRONMENT?: string;
}

export interface Deps {
  fetch?: FetchFn;
  now?: () => Date;
  site?: SiteConfig;
  vendors?: Vendor[];
}

const PAGE_CACHE_SECONDS = 3600;
const SHELL_CACHE_SECONDS = 3600;

export async function runScan(env: Env, deps: Required<Deps>): Promise<boolean> {
  const report = await scanSite(deps.site, deps.vendors, deps.fetch, deps.now());
  // A scan that reached no page at all (site down, network trouble) keeps the last good list.
  if (report.pages.length === 0) {
    console.warn('tracker-list: scan reached no pages; keeping the previous list');
    return false;
  }
  await writeReport(env.REPORTS, report);
  console.log(`tracker-list: scanned ${report.pages.length} pages, ${report.failedPages.length} failed`);
  return true;
}

export function createHandler(overrides: Deps = {}) {
  const deps: Required<Deps> = {
    fetch: overrides.fetch ?? ((input, init) => fetch(input, init)),
    now: overrides.now ?? (() => new Date()),
    site: overrides.site ?? (siteJson as SiteConfig),
    vendors: overrides.vendors ?? (vendorsJson.vendors as Vendor[]),
  };

  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
      const { success } = await env.REQUEST_RATE_LIMITER.limit({ key: ip });
      if (!success) return new Response('rate limit exceeded', { status: 429 });

      const now = deps.now();
      const report = await readReport(env.REPORTS);
      if (!report || isStale(report, now, deps.site.staleAfterDays)) {
        // The weekly cron normally keeps the list fresh; this covers a new deploy, the sandbox
        // (whose cron is off) and a missed run. Visitors get the last list, never a wait.
        ctx.waitUntil(
          takeScanLock(env.REPORTS, now).then((got) => (got ? runScan(env, deps) : false)),
        );
      }
      const list = report ? classify(report, deps.vendors) : null;

      const url = new URL(request.url);
      if (url.pathname.endsWith('.json')) {
        return new Response(JSON.stringify(list ?? { status: 'scanning' }, (k, v) => (k === 'vendor' ? v.id : v), 2), {
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': list ? `public, max-age=${PAGE_CACHE_SECONDS}` : 'no-store',
            'Access-Control-Allow-Origin': '*',
          },
        });
      }

      const fragment = renderFragment(list, deps.site.timezone);
      const page = await inShell(deps, fragment);
      const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': list ? `public, max-age=${PAGE_CACHE_SECONDS}` : 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return new Response(request.method === 'HEAD' ? null : page, { headers });
    },

    async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
      ctx.waitUntil(runScan(env, deps));
    },
  };
}

// The Squarespace shell page gives the list the site's own header, footer and fonts. Its HTML is
// fetched without the visitor's cookies, and nothing from the shell's response headers is passed
// on, so no Squarespace session cookie ends up in the edge cache.
async function inShell(deps: Required<Deps>, fragment: string): Promise<string> {
  try {
    // Squarespace turns away requests that carry no User-Agent, so send the scanner's.
    // Only a good shell is cached, so one failed fetch doesn't stick for an hour.
    const res = await deps.fetch(deps.site.origin + deps.site.shellPath, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' },
      signal: AbortSignal.timeout(deps.site.fetchTimeoutMs),
      cf: { cacheTtlByStatus: { '200-299': SHELL_CACHE_SECONDS, '300-599': 0 }, cacheEverything: true },
    } as RequestInit);
    if (!res.ok) {
      console.warn(`tracker-list: shell page returned ${res.status}; serving the standalone page`);
    } else {
      const merged = injectFragment(await res.text(), deps.site.placeholderId, fragment);
      if (merged) return merged;
      console.warn('tracker-list: shell page has no placeholder; serving the standalone page');
    }
  } catch (err) {
    console.warn(`tracker-list: shell fetch failed (${err instanceof Error ? err.name : 'error'}); serving the standalone page`);
  }
  return standalonePage(fragment);
}

export default createHandler();
