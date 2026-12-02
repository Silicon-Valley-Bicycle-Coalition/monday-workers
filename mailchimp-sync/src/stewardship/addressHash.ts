// A keyed fingerprint of an email address: how the send ledger and the bounce table know an
// address without storing it (db/stewardshipSends.ts, db/stewardshipBounces.ts). HMAC-SHA256 with
// STEWARDSHIP_UNSUBSCRIBE_SECRET, so the fingerprint can't be reversed by hashing guessed
// addresses without the secret. Addresses compare trimmed and lowercased, as everywhere else here.

// Version-tagged so it can never collide with what the unsubscribe token signs with the same key.
const SIGNED_PREFIX = 'bounce:';

/** 32 HMAC bytes in unpadded base64url. */
export async function addressHash(secret: string, address: string): Promise<string> {
  if (secret === '') throw new Error('stewardship address fingerprint: the signing secret is empty');
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`${SIGNED_PREFIX}${address.trim().toLowerCase()}`)));
  let binary = '';
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
