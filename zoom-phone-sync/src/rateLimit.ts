import { precheckSignature, SIGNATURE_HEADER, TIMESTAMP_HEADER, verifySignature } from './webhook/signature';
import { WEBHOOK_PATH } from './webhook/route';

export interface RequestRateLimiter {
  limit(key: string): Promise<{ success: boolean }>;
}

// Zoom's event payloads are a few KB; anything far past that is not a delivery.
export const MAX_BODY_BYTES = 256 * 1024;

// Blanket per-IP guard before any routing or D1 work, keyed on CF-Connecting-IP (absent in local
// dev and tests, which share one key).
export async function checkRequestRateLimit(request: Request, limiter: RequestRateLimiter): Promise<Response | null> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  const { success } = await limiter.limit(ip);
  return success ? null : new Response('rate limit exceeded', { status: 429 });
}

const tooLarge = () => new Response('request body too large', { status: 413 });

// The body as text, or null once it passes maxBytes. Content-Length is checked first, but the
// bytes are counted as they arrive too, so a missing or understated header can't get past it.
export async function readBodyCapped(request: Request, maxBytes: number = MAX_BODY_BYTES): Promise<string | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) return null;
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * Admission for every request: returns a Response to send (413, 429) or the Request to route.
 *
 * A genuine delivery skips the per-IP limiter (GL#101): Zoom sends from a small pool of IPs, and a
 * busy afternoon of calls must not draw 429s. Only a POST to the webhook path whose signature
 * verifies qualifies, so the exemption can't be reached without the secret. To keep an unsigned
 * flood from costing a body read and an HMAC each:
 * - an oversized Content-Length is refused before anything else;
 * - a request that can't verify on its headers alone (no secret, missing or stale timestamp,
 *   malformed signature) is rate limited before its body is read;
 * - the body read is capped at MAX_BODY_BYTES whatever the header says.
 * The returned Request carries the body already read, so the route doesn't read it again.
 */
export async function admitRequest(
  request: Request,
  webhookSecret: string | undefined,
  limiter: RequestRateLimiter,
  nowMs: number = Date.now(),
): Promise<Request | Response> {
  if (request.method !== 'POST' || new URL(request.url).pathname !== WEBHOOK_PATH) {
    return (await checkRequestRateLimit(request, limiter)) ?? request;
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && Number(declared) > MAX_BODY_BYTES) return tooLarge();

  const headers = { signature: request.headers.get(SIGNATURE_HEADER), timestamp: request.headers.get(TIMESTAMP_HEADER) };
  const mayVerify = precheckSignature(webhookSecret, headers, nowMs) === null;
  if (!mayVerify) {
    const limited = await checkRequestRateLimit(request, limiter);
    if (limited) return limited;
  }

  const body = await readBodyCapped(request);
  if (body === null) return tooLarge();
  if (mayVerify && (await verifySignature(webhookSecret, headers, body, nowMs)) !== 'ok') {
    const limited = await checkRequestRateLimit(request, limiter);
    if (limited) return limited;
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body });
}
