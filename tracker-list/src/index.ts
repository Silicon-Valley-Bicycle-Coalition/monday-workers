import siteJson from '../config/site.json';
import vendorsJson from '../config/vendors.json';
import { classify } from './classify';
import { renderFragment, standalonePage } from './render';
import { getText, scanSite, withScanToken, type FetchFn } from './scan';
import { injectFragment } from './shell';
import { isStale, readReport, readShell, takeScanLock, writeReport, writeShell } from './store';
import type { SiteConfig, Vendor } from './types';

export interface Env {
  REPORTS: KVNamespace;
  REQUEST_RATE_LIMITER: RateLimit;
  ENVIRONMENT?: string;
  /** Secret. Without it the weekly scan gets 403 from the zone's bot rules (README, "The bot rules"). */
  SCAN_TOKEN?: string;
}

export interface Deps {
  fetch?: FetchFn;
  now?: () => Date;
  site?: SiteConfig;
  vendors?: Vendor[];
}

const PAGE_CACHE_SECONDS = 3600;

export async function runScan(env: Env, deps: Required<Deps>): Promise<boolean> {
  const failures = new Map<string, number>();
  const report = await scanSite(deps.site, deps.vendors, deps.fetch, deps.now(), (why) =>
    failures.set(why, (failures.get(why) ?? 0) + 1),
  );
  const reasons = [...failures].map(([why, n]) => `${why} x${n}`).join('; ');
  // A scan that reached no page at all (site down, network trouble) keeps the last good list.
  if (report.pages.length === 0) {
    console.warn(`tracker-list: scan reached no pages (${reasons}); keeping the previous list`);
    return false;
  }
  await writeReport(env.REPORTS, report);
  console.log(`tracker-list: scanned ${report.pages.length} pages, ${report.failedPages.length} failed${reasons ? ` (${reasons})` : ''}`);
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
      const page = await inShell(deps, env, ctx, fragment);
      const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': list ? `public, max-age=${PAGE_CACHE_SECONDS}` : 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return new Response(request.method === 'HEAD' ? null : page, { headers });
    },

    async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
      const fetchSite = withScanToken(deps.fetch, deps.site.origin, env.SCAN_TOKEN);
      // Fails the run, so that a weekly scan that updated nothing shows as an error, not a success.
      if (!(await runScan(env, { ...deps, fetch: fetchSite }))) throw new Error('weekly scan reached no pages');
    },
  };
}

// The Squarespace shell page gives the list the site's own header, footer and fonts. It is
// fetched exactly as the scan fetches pages (the scan's requests reach Squarespace; a request
// through the edge cache with cacheEverything got 403), without the visitor's cookies, and only
// its HTML is kept, in KV for an hour, so no Squarespace session cookie is stored.
async function inShell(deps: Required<Deps>, env: Env, ctx: ExecutionContext, fragment: string): Promise<string> {
  let shell = await readShell(env.REPORTS);
  if (!shell) {
    shell = await getText(deps.fetch, deps.site.origin + deps.site.shellPath, deps.site.fetchTimeoutMs, (why) =>
      console.warn(`tracker-list: shell page fetch failed (${why}); serving the standalone page`),
    );
    if (shell && shell.includes(deps.site.placeholderId)) ctx.waitUntil(writeShell(env.REPORTS, shell));
  }
  if (shell) {
    const merged = injectFragment(shell, deps.site.placeholderId, fragment);
    if (merged) return merged;
    console.warn('tracker-list: shell page has no placeholder; serving the standalone page');
  }
  return standalonePage(fragment);
}

export default createHandler();
