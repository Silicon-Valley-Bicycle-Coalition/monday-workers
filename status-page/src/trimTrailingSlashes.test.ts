import { describe, expect, it } from 'vitest';
import { trimTrailingSlashes } from './trimTrailingSlashes';

describe('trimTrailingSlashes', () => {
  it('drops every trailing slash and nothing else', () => {
    expect(trimTrailingSlashes('https://t.cloudflareaccess.com///')).toBe('https://t.cloudflareaccess.com');
    expect(trimTrailingSlashes('https://t.cloudflareaccess.com')).toBe('https://t.cloudflareaccess.com');
    expect(trimTrailingSlashes('///')).toBe('');
  });

  it('stays linear on a long run of slashes followed by another character', () => {
    const input = '/'.repeat(100_000) + 'x';
    const started = performance.now();
    expect(trimTrailingSlashes(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(50);
  });
});
