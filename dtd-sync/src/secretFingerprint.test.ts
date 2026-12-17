import { describe, it, expect } from 'vitest';
import { secretFingerprint } from './secretFingerprint';

describe('secretFingerprint', () => {
  // Expected value from the operator's command:
  //   printf %s 'svbc-monday-signing-secret-fingerprint' | openssl dgst -sha256 -hmac 'app-signing-secret' | awk '{print $NF}' | cut -c1-8
  it('matches the openssl command in the README', async () => {
    expect(await secretFingerprint('app-signing-secret')).toBe('d402bd95');
  });

  it('differs for another secret and is 8 hex characters', async () => {
    const fp = await secretFingerprint('another-secret');
    expect(fp).toMatch(/^[0-9a-f]{8}$/);
    expect(fp).not.toBe('d402bd95');
  });

  it('says none when no secret is set', async () => {
    expect(await secretFingerprint(undefined)).toBe('none');
    expect(await secretFingerprint('')).toBe('none');
  });
});
