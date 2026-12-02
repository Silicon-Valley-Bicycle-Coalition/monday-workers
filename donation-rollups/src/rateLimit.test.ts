import { describe, it, expect, vi } from 'vitest';
import { checkRequestRateLimit, isVerifiedMondayWebhook, MONDAY_WEBHOOK_PATH } from './rateLimit';
import type { RequestRateLimiter } from './rateLimit';

function fakeLimiter(success: boolean): RequestRateLimiter {
  return { limit: vi.fn().mockResolvedValue({ success }) };
}

describe('checkRequestRateLimit', () => {
  it('returns null (allowed) when the limiter succeeds', async () => {
    const result = await checkRequestRateLimit(new Request('https://x.example/webhooks/monday/donations'), fakeLimiter(true));

    expect(result).toBeNull();
  });

  it('returns a 429 when the limiter denies the request', async () => {
    const result = await checkRequestRateLimit(new Request('https://x.example/webhooks/monday/donations'), fakeLimiter(false));

    expect(result?.status).toBe(429);
  });

  it('keys the limiter on the CF-Connecting-IP header', async () => {
    const limiter = fakeLimiter(true);
    const request = new Request('https://x.example/', { headers: { 'CF-Connecting-IP': '203.0.113.5' } });

    await checkRequestRateLimit(request, limiter);

    expect(limiter.limit).toHaveBeenCalledWith('203.0.113.5');
  });

  it('falls back to a fixed key when CF-Connecting-IP is absent (local dev/tests)', async () => {
    const limiter = fakeLimiter(true);

    await checkRequestRateLimit(new Request('https://x.example/'), limiter);

    expect(limiter.limit).toHaveBeenCalledWith('local');
  });
});

describe('isVerifiedMondayWebhook', () => {
  const SECRET = 'url-secret';
  const SIGNING = 'app-signing-secret';
  const NOW = 1_800_000_000;
  const URL_ = `https://w.example${MONDAY_WEBHOOK_PATH}?secret=${SECRET}`;
  const policy = { signingSecret: SIGNING, required: true, accountId: '26331880' };
  const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  async function jwt(secret = SIGNING): Promise<string> {
    const input = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ accountId: 26331880, aud: `https://w.example${MONDAY_WEBHOOK_PATH}`, exp: NOW + 60 })}`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))))}`;
  }
  const post = (url: string, token?: string) => new Request(url, { method: 'POST', headers: token ? { Authorization: token } : {} });

  it('needs the URL secret and, with a signing secret set, a valid JWT', async () => {
    expect(await isVerifiedMondayWebhook(post(URL_, await jwt()), SECRET, policy, NOW)).toBe(true);
  });

  // 2026-11-30 audit: the URL secret alone no longer buys the exemption.
  it('refuses the URL secret without a JWT, or with a forged one', async () => {
    expect(await isVerifiedMondayWebhook(post(URL_), SECRET, policy, NOW)).toBe(false);
    expect(await isVerifiedMondayWebhook(post(URL_, await jwt('wrong')), SECRET, policy, NOW)).toBe(false);
  });

  it('refuses a valid JWT without the URL secret, on another path, or by GET', async () => {
    expect(await isVerifiedMondayWebhook(post(`https://w.example${MONDAY_WEBHOOK_PATH}?secret=nope`, await jwt()), SECRET, policy, NOW)).toBe(false);
    expect(await isVerifiedMondayWebhook(post(`https://w.example/other?secret=${SECRET}`, await jwt()), SECRET, policy, NOW)).toBe(false);
    expect(await isVerifiedMondayWebhook(new Request(URL_, { headers: { Authorization: await jwt() } }), SECRET, policy, NOW)).toBe(false);
  });

  it('decides on the URL secret alone when no signing secret is configured', async () => {
    expect(await isVerifiedMondayWebhook(post(URL_), SECRET, {}, NOW)).toBe(true);
  });
});
