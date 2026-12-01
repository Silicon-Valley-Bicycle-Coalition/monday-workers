import { describe, it, expect } from 'vitest';
import { admitRequest, checkRequestRateLimit, MAX_BODY_BYTES, readBodyCapped, type RequestRateLimiter } from './rateLimit';
import { hmacHex } from './webhook/signature';

const SECRET = 'test-secret';
const BODY = '{"event":"phone.sms_sent"}';

async function signedRequest(path = '/webhooks/zoom', secret = SECRET, body = BODY) {
  const ts = String(Math.floor(Date.now() / 1000));
  return new Request(`https://example.workers.dev${path}`, {
    method: 'POST',
    headers: { 'x-zm-signature': `v0=${await hmacHex(secret, `v0:${ts}:${body}`)}`, 'x-zm-request-timestamp': ts },
    body,
  });
}

// A limiter that refuses everything and counts how often it was asked.
function refusing() {
  const calls: string[] = [];
  const limiter: RequestRateLimiter = { limit: async (key) => (calls.push(key), { success: false }) };
  return { calls, limiter };
}

// A body stream that would yield `total` bytes, counting how many were actually pulled.
function streamOf(total: number, chunk = 16 * 1024) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= total) return controller.close();
      const size = Math.min(chunk, total - sent);
      sent += size;
      controller.enqueue(new Uint8Array(size).fill(0x61));
    },
  }, { highWaterMark: 0 }); // no chunk pulled until someone reads
  return { stream, pulled: () => sent };
}

describe('admitRequest', () => {
  it('routes a correctly signed delivery without asking the limiter, with its body intact', async () => {
    const { calls, limiter } = refusing();
    const admitted = await admitRequest(await signedRequest(), SECRET, limiter);
    expect(admitted).toBeInstanceOf(Request);
    expect(await (admitted as Request).text()).toBe(BODY);
    expect(calls).toEqual([]);
  });

  it('rate limits a delivery whose signature does not verify', async () => {
    const { calls, limiter } = refusing();
    const res = await admitRequest(await signedRequest('/webhooks/zoom', 'guess'), SECRET, limiter);
    expect((res as Response).status).toBe(429);
    expect(calls).toHaveLength(1);
    expect(((await admitRequest(await signedRequest(), undefined, limiter)) as Response).status).toBe(429);
  });

  it('rate limits an unsigned delivery before reading its body', async () => {
    const { calls, limiter } = refusing();
    const { stream, pulled } = streamOf(64 * 1024);
    const request = new Request('https://example.workers.dev/webhooks/zoom', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    const res = await admitRequest(request, SECRET, limiter);
    expect((res as Response).status).toBe(429);
    expect(calls).toHaveLength(1);
    expect(pulled()).toBe(0);
  });

  it('refuses an oversized Content-Length with 413 before the limiter or the body', async () => {
    const { calls, limiter } = refusing();
    const request = new Request('https://example.workers.dev/webhooks/zoom', {
      method: 'POST',
      headers: { 'content-length': String(MAX_BODY_BYTES + 1) },
      body: 'x',
    });
    expect(((await admitRequest(request, SECRET, limiter)) as Response).status).toBe(413);
    expect(calls).toEqual([]);
  });

  it('refuses a signed-looking body over the cap with 413, whatever the header says', async () => {
    const body = 'a'.repeat(MAX_BODY_BYTES + 1);
    const request = await signedRequest('/webhooks/zoom', SECRET, body);
    request.headers.delete('content-length');
    const res = await admitRequest(request, SECRET, { limit: async () => ({ success: true }) });
    expect((res as Response).status).toBe(413);
  });

  it('rate limits every other path as before', async () => {
    const { calls, limiter } = refusing();
    expect(((await admitRequest(new Request('https://example.workers.dev/health'), SECRET, limiter)) as Response).status).toBe(429);
    expect(calls).toEqual(['local']);
  });
});

describe('readBodyCapped', () => {
  it('reads a body under the cap', async () => {
    expect(await readBodyCapped(new Request('https://x.test/', { method: 'POST', body: 'hello' }), 10)).toBe('hello');
    expect(await readBodyCapped(new Request('https://x.test/'), 10)).toBe('');
  });

  it('stops pulling once the bytes pass the cap, with no Content-Length to go on', async () => {
    const { stream, pulled } = streamOf(10 * 1024 * 1024);
    const request = new Request('https://x.test/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit);
    expect(request.headers.get('content-length')).toBeNull();
    expect(await readBodyCapped(request, 64 * 1024)).toBeNull();
    expect(pulled()).toBeLessThan(128 * 1024);
  });

  it('refuses on an oversized Content-Length without reading', async () => {
    const request = new Request('https://x.test/', { method: 'POST', headers: { 'content-length': '999' }, body: 'x' });
    expect(await readBodyCapped(request, 10)).toBeNull();
  });
});

describe('checkRequestRateLimit', () => {
  it('429s when the limiter refuses, keyed on CF-Connecting-IP', async () => {
    const keys: string[] = [];
    const request = new Request('https://example.workers.dev/', { headers: { 'CF-Connecting-IP': '203.0.113.9' } });
    const res = await checkRequestRateLimit(request, { limit: async (key) => (keys.push(key), { success: false }) });
    expect(res?.status).toBe(429);
    expect(keys).toEqual(['203.0.113.9']);
    expect(await checkRequestRateLimit(request, { limit: async () => ({ success: true }) })).toBeNull();
  });
});
