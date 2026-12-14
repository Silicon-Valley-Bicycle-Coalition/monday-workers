import { describe, expect, it } from 'vitest';
import site from '../config/site.json';
import vendorsJson from '../config/vendors.json';
import { classify } from './classify';
import { pagesToScan, scanSite, trimTrailingSlashes, type FetchFn } from './scan';
import type { SiteConfig, Vendor } from './types';

const vendors = vendorsJson.vendors as Vendor[];
const config: SiteConfig = { ...(site as SiteConfig), pages: ['/', '/events'], sitemap: false };

const HEAD = `
<script async src="https://www.googletagmanager.com/gtag/js?id=G-2LL402KZR6"></script>
<script>gtag('config','G-2LL402KZR6');gtag('config','AW-643356592');</script>
<script>rdt('init','a2_h5hpwzepst6n');</script>
<script src="https://static1.squarespace.com/static/site.js"></script>
<script>(function(f,u){var data={tag:"script",data:"funraise",orgId:f}})()</script>`;

function fakeFetch(pages: Record<string, string>): FetchFn {
  return async (input) => {
    const body = pages[new URL(input).pathname];
    return body === undefined ? new Response('nope', { status: 404 }) : new Response(body);
  };
}

describe('scanSite + classify', () => {
  it('lists known vendors, tag IDs and unreviewed hosts', async () => {
    const fetchFn = fakeFetch({
      '/': HEAD,
      '/events': HEAD + '<script src="https://dist.eventscalendar.co/embed.js"></script><iframe src="https://new-widget.example.net/x"></iframe>',
    });
    const report = await scanSite(config, vendors, fetchFn, new Date('2026-12-14T12:00:00Z'));
    expect(report.pages).toEqual(['/', '/events']);
    expect(report.failedPages).toEqual([]);
    expect(report.resources.map((r) => r.host)).not.toContain('static1.squarespace.com');

    const list = classify(report, vendors);
    const tracking = Object.fromEntries(list.tracking.map((r) => [r.vendor.id, r]));
    expect(tracking['google-analytics']).toMatchObject({ pages: null, ids: ['G-2LL402KZR6'] });
    expect(tracking['google-ads']).toMatchObject({ pages: null, ids: ['AW-643356592'] });
    expect(tracking['reddit-pixel']).toMatchObject({ pages: null, ids: ['a2_h5hpwzepst6n'] });
    // Edge-injected or built in: listed though the HTML doesn't show them.
    expect(tracking['cloudflare-web-analytics']?.pages).toBeNull();
    expect(tracking['squarespace']?.pages).toBeNull();
    expect(tracking['meta-pixel']).toBeUndefined();

    // Funraise builds its script URL at run time; its loader snippet is the signal.
    expect(list.services.map((r) => [r.vendor.id, r.pages])).toEqual([
      ['funraise', null],
      ['events-calendar', ['/events']],
    ]);
    expect(list.unknown).toEqual([{ host: 'new-widget.example.net', pages: ['/events'] }]);
  });

  it('records pages it could not fetch', async () => {
    const report = await scanSite(config, vendors, fakeFetch({ '/': HEAD }), new Date());
    expect(report.pages).toEqual(['/']);
    expect(report.failedPages).toEqual(['/events']);
  });
});

describe('trimTrailingSlashes', () => {
  it('drops only trailing slashes', () => {
    expect(trimTrailingSlashes('/events///')).toBe('/events');
    expect(trimTrailingSlashes('/a/b')).toBe('/a/b');
    expect(trimTrailingSlashes('///')).toBe('');
  });
});

describe('pagesToScan', () => {
  it('adds sitemap pages after the configured ones, without repeats, up to maxPages', async () => {
    const sitemap = '<urlset><url><loc>https://bikesiliconvalley.org/events/</loc></url><url><loc>https://bikesiliconvalley.org/a</loc></url><url><loc>https://bikesiliconvalley.org/b</loc></url></urlset>';
    const paths = await pagesToScan({ ...config, sitemap: true, maxPages: 4 }, fakeFetch({ '/sitemap.xml': sitemap }));
    expect(paths).toEqual(['/', '/events', '/a', '/b']);
    const capped = await pagesToScan({ ...config, sitemap: true, maxPages: 3 }, fakeFetch({ '/sitemap.xml': sitemap }));
    expect(capped).toEqual(['/', '/events', '/a']);
  });
});
