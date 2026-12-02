import { describe, expect, it } from 'vitest';
import { PAGE_JS } from './pageScript';
import { PAGE_JS_ASSET, staticAssetFor } from './static';
import { DEFAULT_CSP, scriptHashCsp } from '../securityHeaders';

describe('page.js', () => {
  it('parses as a script', () => {
    expect(() => new Function(PAGE_JS)).not.toThrow();
  });

  it('is served as a hashed same-origin asset', () => {
    expect(PAGE_JS_ASSET.path).toMatch(/^\/assets\/page\.[0-9a-f]{16}\.js$/);
    expect(staticAssetFor(PAGE_JS_ASSET.path)?.body).toBe(PAGE_JS);
  });

  it('covers what the inline handlers did', () => {
    expect(PAGE_JS).toContain("form.classList.contains('site-footer-lang')");
    expect(PAGE_JS).toContain('location.pathname + location.search');
    expect(PAGE_JS).toContain("closest('button[data-print]')");
    expect(PAGE_JS).toContain("getElementById('dd-search-frame')");
    expect(PAGE_JS).toContain('event.source !== frame.contentWindow');
  });
});

describe('CSP', () => {
  it('limits scripts to same-origin files by default', () => {
    expect(DEFAULT_CSP).toContain("script-src 'self'");
    expect(DEFAULT_CSP.match(/script-src/g)).toHaveLength(1);
  });

  it('adds a hash for a page with one inline script, in a single script-src', () => {
    const csp = scriptHashCsp('sha256-abc');
    expect(csp).toContain("script-src 'self' 'sha256-abc'");
    expect(csp.match(/script-src/g)).toHaveLength(1);
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
