import { describe, it, expect } from 'vitest';
import { addressHash } from './addressHash';

describe('addressHash', () => {
  it('is the same for an address whatever its case or padding', async () => {
    expect(await addressHash('s', ' Pat@X.org ')).toBe(await addressHash('s', 'pat@x.org'));
  });

  it('differs by secret and by address, and is 32 bytes of unpadded base64url', async () => {
    const hash = await addressHash('s', 'pat@x.org');
    expect(hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await addressHash('t', 'pat@x.org')).not.toBe(hash);
    expect(await addressHash('s', 'sam@x.org')).not.toBe(hash);
  });

  it('refuses an empty secret: an unkeyed fingerprint could be reversed by guessing addresses', async () => {
    await expect(addressHash('', 'pat@x.org')).rejects.toThrow(/secret/);
  });
});
