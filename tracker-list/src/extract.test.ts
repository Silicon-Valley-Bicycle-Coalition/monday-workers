import { describe, expect, it } from 'vitest';
import { extractFromHtml, sitemapPaths } from './extract';

const PAGE = new URL('https://bikesiliconvalley.org/about');

describe('extractFromHtml', () => {
  it('finds script, iframe, img and stylesheet sources and drops queries', () => {
    const html = `
      <script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC1234567"></script>
      <iframe src="//assets.funraise.io/widget?x=1"></iframe>
      <img src="https://www.facebook.com/tr?id=123&amp;ev=PageView" height="1">
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=X">
      <link rel="preconnect" href="https://example-preconnect.com">
      <img src="data:image/png;base64,AAA">`;
    const { urls, idText } = extractFromHtml(html, PAGE);
    expect(urls.map((u) => u.href)).toEqual([
      'https://www.googletagmanager.com/gtag/js',
      'https://assets.funraise.io/widget',
      'https://www.facebook.com/tr',
      'https://fonts.googleapis.com/css2',
    ]);
    expect(idText).toContain('G-ABC1234567');
  });

  it('finds .js URLs and keeps inline script text for tag IDs', () => {
    const html = `<script>!function(f,b,e,v){t.src=v}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');
      fbq('init', '1083265620371606');</script><script type="application/ld+json">{"url":"https://example.org/"}</script>`;
    const { urls, idText } = extractFromHtml(html, PAGE);
    expect(urls.map((u) => u.href)).toEqual(['https://connect.facebook.net/en_US/fbevents.js']);
    expect(idText).toContain("fbq('init', '1083265620371606')");
  });

  it('reads inline scripts whose end tag has a space, and decodes entities once', () => {
    const html = `<script>fbq('init', '1');</script ><img src="https://x.example/a&amp;quot;b">`;
    const { idText, urls } = extractFromHtml(html, PAGE);
    expect(idText).toContain("fbq('init', '1')");
    expect(urls[0]!.pathname).toBe('/a&quot;b');
  });

  it('resolves relative sources against the page', () => {
    const { urls } = extractFromHtml('<script src="/s/site.js"></script>', PAGE);
    expect(urls[0]!.href).toBe('https://bikesiliconvalley.org/s/site.js');
  });
});

describe('sitemapPaths', () => {
  it('keeps same-site paths only', () => {
    const xml = `<urlset><url><loc>https://bikesiliconvalley.org/events</loc></url>
      <url><loc>https://www.bikesiliconvalley.org/about</loc></url><url><loc>https://other.org/x</loc></url></urlset>`;
    expect(sitemapPaths(xml, 'https://bikesiliconvalley.org')).toEqual(['/events', '/about']);
  });
});
