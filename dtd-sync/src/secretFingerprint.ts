// A short fingerprint of the Monday Signing Secret, logged when a webhook delivery is refused, so
// an operator can tell which app's secret the Worker holds without the secret leaving Cloudflare
// and without spending a Monday webhook (Monday stops sending after one refused delivery).
//
// The fingerprint is the first 8 hex characters of HMAC-SHA256(key = secret, message = LABEL).
// 32 bits of a keyed hash show nothing usable about a 128-bit secret. The same value comes from:
//   printf %s 'svbc-monday-signing-secret-fingerprint' | openssl dgst -sha256 -hmac "$(pbpaste)" | awk '{print $NF}' | cut -c1-8
// with the app's Signing Secret on the clipboard (README, "Checking the signing secret").
export const FINGERPRINT_LABEL = 'svbc-monday-signing-secret-fingerprint';

export async function secretFingerprint(secret: string | undefined): Promise<string> {
  if (secret === undefined || secret === '') return 'none';
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(FINGERPRINT_LABEL)));
  return Array.from(mac.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
}
