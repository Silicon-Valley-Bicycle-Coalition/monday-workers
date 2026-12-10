import { describe, expect, it } from 'vitest';
import { withoutTrailingSlashes } from './trimSlashes';

describe('withoutTrailingSlashes', () => {
  it('drops every trailing slash and nothing else', () => {
    expect(withoutTrailingSlashes('https://a.org///')).toBe('https://a.org');
    expect(withoutTrailingSlashes('https://a.org/x')).toBe('https://a.org/x');
    expect(withoutTrailingSlashes('///')).toBe('');
    expect(withoutTrailingSlashes('')).toBe('');
  });
  it('is fast on a long run of slashes', () => {
    expect(withoutTrailingSlashes('a' + '/'.repeat(100_000) + 'b')).toHaveLength(100_002);
  });
});
