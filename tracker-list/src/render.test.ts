import { describe, expect, it } from 'vitest';
import vendorsJson from '../config/vendors.json';
import { pagesText, renderFragment, standalonePage } from './render';
import { injectFragment } from './shell';
import type { TrackerList, Vendor } from './types';

const vendors = vendorsJson.vendors as Vendor[];
const byId = (id: string) => vendors.find((v) => v.id === id)!;

const LIST: TrackerList = {
  scannedAt: '2026-12-14T15:00:00Z',
  pageCount: 12,
  tracking: [{ vendor: byId('google-analytics'), pages: null, ids: ['G-X'] }],
  services: [{ vendor: byId('google-forms'), pages: ['/learn-ride/group-rides'], ids: [] }],
  unknown: [{ host: 'evil<script>.example', pages: ['/', '/a', '/b', '/c'] }],
};

describe('pagesText', () => {
  it('says every page, names home, and caps the list', () => {
    expect(pagesText(null)).toBe('Every page');
    expect(pagesText(['/', '/a', '/b', '/c', '/d'])).toBe('Home, /a, /b and 2 more');
  });
});

describe('renderFragment', () => {
  it('renders both tables, the date in Pacific time, and escapes unknown hosts', () => {
    const html = renderFragment(LIST, 'America/Los_Angeles');
    expect(html).toContain('<caption>Tracking tags</caption>');
    expect(html).toContain('Google Analytics');
    expect(html).toContain('href="https://tools.google.com/dlpage/gaoptout"');
    expect(html).toContain('<caption>Other services that load on our pages</caption>');
    expect(html).toContain('12 pages of our site on December 14, 2026');
    expect(html).toContain('evil&lt;script&gt;.example (Home, /a, /b and 1 more)');
    expect(html).not.toContain('evil<script>');
  });

  it('says a scan is running when there is no list yet', () => {
    expect(renderFragment(null, 'America/Los_Angeles')).toContain('checking our pages now');
  });
});

describe('injectFragment', () => {
  it('puts the list inside the placeholder', () => {
    const shell = '<html><body><h1>Trackers</h1><div class="sqs-block"><div id="svbc-tracker-list"></div></div></body></html>';
    expect(injectFragment(shell, 'svbc-tracker-list', '<p>LIST</p>')).toBe(
      '<html><body><h1>Trackers</h1><div class="sqs-block"><div id="svbc-tracker-list"><p>LIST</p></div></div></body></html>',
    );
  });

  it('returns null without the placeholder', () => {
    expect(injectFragment('<html></html>', 'svbc-tracker-list', 'x')).toBeNull();
  });

  it('standalone page wraps the fragment', () => {
    expect(standalonePage('<p>X</p>')).toMatch(/^<!doctype html>.*<p>X<\/p><\/main><\/body><\/html>$/s);
  });
});
