import { describe, expect, it } from 'vitest';
import site from '../config/site.json';
import { createHandler, type Env } from './index';
import { REPORT_KEY, SHELL_KEY } from './store';
import type { ScanReport, SiteConfig } from './types';

class FakeKV {
  data = new Map<string, string>();
  async get(key: string, type?: string) {
    const v = this.data.get(key);
    if (v === undefined) return null;
    return type === 'json' ? JSON.parse(v) : v;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
}

function setup(opts: { report?: ScanReport; shell?: string; limited?: boolean } = {}) {
  const kv = new FakeKV();
  if (opts.report) kv.data.set(REPORT_KEY, JSON.stringify(opts.report));
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const env = {
    REPORTS: kv as unknown as KVNamespace,
    REQUEST_RATE_LIMITER: { limit: async () => ({ success: !opts.limited }) } as unknown as RateLimit,
  } satisfies Env;
  const fetched: string[] = [];
  const headersSeen = new Map<string, Headers>();
  const handler = createHandler({
    site: { ...(site as SiteConfig), pages: ['/'], sitemap: false },
    now: () => new Date('2026-12-14T16:00:00Z'),
    fetch: async (input, init) => {
      fetched.push(input);
      headersSeen.set(new URL(input).pathname, new Headers(init?.headers));
      const path = new URL(input).pathname;
      if (path === '/privacy/trackers-shell') {
        return opts.shell ? new Response(opts.shell) : new Response('forbidden', { status: 403 });
      }
      return new Response('<script src="https://connect.facebook.net/en_US/fbevents.js"></script>');
    },
  });
  return { kv, ctx, env, handler, waits, fetched, headersSeen };
}

const REPORT: ScanReport = {
  scannedAt: '2026-12-14T12:00:00Z',
  origin: 'https://bikesiliconvalley.org',
  pages: ['/'],
  failedPages: [],
  resources: [{ host: 'connect.facebook.net', path: '/en_US/fbevents.js', pages: ['/'] }],
  ids: [],
  signals: [],
};

describe('fetch', () => {
  it('serves the list inside the Squarespace shell when the placeholder is there', async () => {
    const t = setup({ report: REPORT, shell: '<html><div id="svbc-tracker-list"></div></html>' });
    const res = await t.handler.fetch(new Request('https://x/privacy/trackers'), t.env, t.ctx);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html.startsWith('<html><div id="svbc-tracker-list"><section class="svbc-trackers">')).toBe(true);
    expect(html).toContain('Meta Pixel');
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
    expect(t.headersSeen.get('/privacy/trackers-shell')?.get('User-Agent')).toMatch(/^svbc-tracker-list/);
    await Promise.all(t.waits);
    expect(t.kv.data.get(SHELL_KEY)).toContain('svbc-tracker-list');

    // The next visit uses the kept shell and fetches nothing.
    const before = t.fetched.length;
    const again = await (await t.handler.fetch(new Request('https://x/privacy/trackers'), t.env, t.ctx)).text();
    expect(again).toContain('Meta Pixel');
    expect(t.fetched.length).toBe(before);
  });

  it('keeps no shell that lacks the placeholder', async () => {
    const t = setup({ report: REPORT, shell: '<html><p>no placeholder</p></html>' });
    const html = await (await t.handler.fetch(new Request('https://x/privacy/trackers'), t.env, t.ctx)).text();
    expect(html).toMatch(/^<!doctype html>/);
    await Promise.all(t.waits);
    expect(t.kv.data.has(SHELL_KEY)).toBe(false);
  });

  it('falls back to a standalone page without the shell', async () => {
    const t = setup({ report: REPORT });
    const html = await (await t.handler.fetch(new Request('https://x/'), t.env, t.ctx)).text();
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('Meta Pixel');
  });

  it('starts one scan when the list is empty, and stores it', async () => {
    const t = setup();
    const res = await t.handler.fetch(new Request('https://x/'), t.env, t.ctx);
    expect(await res.text()).toContain('checking our pages now');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    await Promise.all(t.waits);
    const stored = JSON.parse(t.kv.data.get(REPORT_KEY)!) as ScanReport;
    expect(stored.resources.map((r) => r.host)).toEqual(['connect.facebook.net']);

    // A second visit inside the lock window starts no second scan.
    t.kv.data.delete(REPORT_KEY);
    const pageFetches = () => t.fetched.filter((u) => !u.endsWith('-shell')).length;
    const before = pageFetches();
    await t.handler.fetch(new Request('https://x/'), t.env, t.ctx);
    await Promise.all(t.waits);
    expect(pageFetches()).toBe(before);
  });

  it('serves JSON with vendor ids', async () => {
    const t = setup({ report: REPORT });
    const res = await t.handler.fetch(new Request('https://x/privacy/trackers.json'), t.env, t.ctx);
    const body = (await res.json()) as { tracking: { vendor: string }[] };
    expect(body.tracking.map((r) => r.vendor)).toContain('meta-pixel');
  });

  it('refuses other methods and rate-limits', async () => {
    const t = setup({ report: REPORT });
    expect((await t.handler.fetch(new Request('https://x/', { method: 'POST' }), t.env, t.ctx)).status).toBe(405);
    const limited = setup({ report: REPORT, limited: true });
    expect((await limited.handler.fetch(new Request('https://x/'), limited.env, limited.ctx)).status).toBe(429);
  });
});

describe('scheduled', () => {
  const SITE = { ...(site as SiteConfig), pages: ['/'], sitemap: false };
  // The zone's bot rules: 403 unless the request carries the token.
  const guarded = async (_input: string, init?: RequestInit) =>
    new Headers(init?.headers).get('X-SVBC-Tracker-Scan') === 'tok'
      ? new Response('<script src="https://connect.facebook.net/en_US/fbevents.js"></script>')
      : new Response('', { status: 403 });

  it('gets past the bot rules with SCAN_TOKEN and stores the new list', async () => {
    const t = setup({ report: REPORT });
    const handler = createHandler({ site: SITE, now: () => new Date('2027-01-04T14:00:00Z'), fetch: guarded });
    await handler.scheduled({} as ScheduledController, { ...t.env, SCAN_TOKEN: 'tok' });
    expect((JSON.parse(t.kv.data.get(REPORT_KEY)!) as ScanReport).scannedAt).toBe('2027-01-04T14:00:00.000Z');
  });

  it('keeps the last list and fails the run when no page could be fetched', async () => {
    const t = setup({ report: REPORT });
    const handler = createHandler({ site: SITE, fetch: guarded });
    await expect(handler.scheduled({} as ScheduledController, t.env)).rejects.toThrow('reached no pages');
    expect(JSON.parse(t.kv.data.get(REPORT_KEY)!)).toEqual(REPORT);
  });
});
