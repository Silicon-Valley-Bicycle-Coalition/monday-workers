import { describe, expect, it } from 'vitest';
import { errorText, redactEmails } from './logSafe';

describe('redactEmails', () => {
  it('replaces every address', () => {
    expect(redactEmails('E_RECIPIENT_NOT_ALLOWED: Donor@Example.org, second <x@y.co>')).toBe(
      'E_RECIPIENT_NOT_ALLOWED: <email>, second <<email>>',
    );
  });

  it('leaves text without an address alone', () => {
    expect(redactEmails('D1_ERROR: no such table @ sessions')).toBe('D1_ERROR: no such table @ sessions');
  });

  it('redacts the address nearest each @ when a token carries more than one', () => {
    expect(redactEmails('a@b@example.org')).toBe('a@<email>');
  });

  // The pattern is bounded on both sides of the @, so text with no address in it is rejected in
  // time linear in its length. The unbounded form took minutes on input like this.
  it('rejects a long run of @ quickly', () => {
    const started = Date.now();
    expect(redactEmails('@'.repeat(50_000))).toBe('@'.repeat(50_000));
    expect(redactEmails('a'.repeat(50_000))).toBe('a'.repeat(50_000));
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('errorText', () => {
  it('redacts an Error message and a non-Error value alike', () => {
    expect(errorText(new Error('send to a@b.com failed'))).toBe('send to <email> failed');
    expect(errorText('bad a@b.com')).toBe('bad <email>');
  });
});
