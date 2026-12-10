// Box webhook signature (Box docs, "Verify webhooks"): each of `box-signature-primary` and
// `box-signature-secondary` is base64(HMAC-SHA256(key, rawBody ++ utf8(box-delivery-timestamp))),
// made with the matching key so one can be rotated while the other still verifies. A delivery
// older than MAX_AGE_MS is refused so a captured one can't be replayed later.

const MAX_AGE_MS = 10 * 60 * 1000;

export interface BoxSignatureHeaders {
  timestamp?: string | undefined;
  primary?: string | undefined;
  secondary?: string | undefined;
}

export interface BoxWebhookKeys {
  primary?: string | undefined;
  secondary?: string | undefined;
}

async function hmac(key: string, message: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

function fromBase64(value: string): Uint8Array | null {
  try {
    const bin = atob(value);
    return Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

// Constant-time over the digest bytes (both are 32 bytes when the header is well-formed).
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function matches(key: string | undefined, presented: string | undefined, message: string): Promise<boolean> {
  if (key === undefined || key === '' || presented === undefined || presented === '') return false;
  const given = fromBase64(presented);
  if (given === null) return false;
  return bytesEqual(await hmac(key, message), given);
}

export async function verifyBoxSignature(
  body: string,
  headers: BoxSignatureHeaders,
  keys: BoxWebhookKeys,
  now: Date
): Promise<boolean> {
  if (headers.timestamp === undefined) return false;
  const sent = Date.parse(headers.timestamp);
  if (!Number.isFinite(sent) || Math.abs(now.getTime() - sent) > MAX_AGE_MS) return false;
  const message = body + headers.timestamp;
  // Evaluate both so timing doesn't reveal which key matched.
  const [p, s] = await Promise.all([
    matches(keys.primary, headers.primary, message),
    matches(keys.secondary, headers.secondary, message),
  ]);
  return p || s;
}
