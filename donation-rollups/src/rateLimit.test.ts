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

// The exemption needs Monday's signed JWT whenever a signing secret is configured.
describe('isVerifiedMondayWebhook with a signing secret', () => {
  const SIGNING_SECRET = 'app-signing-secret';
  const ACCOUNT = '26331880';
  const HOOK = 'hook';
  const URL_ = `https://x.example${MONDAY_WEBHOOK_PATH}`;
  const policy = { signingSecret: SIGNING_SECRET, required: true, accountId: ACCOUNT };
  const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const encodeJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
  async function sign(claims: Record<string, unknown>, secret = SIGNING_SECRET): Promise<string> {
    const input = `${encodeJson({ alg: 'HS256', typ: 'JWT' })}.${encodeJson(claims)}`;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))))}`;
  }
  const now = () => Math.floor(Date.now() / 1000);
  const claims = () => ({ accountId: Number(ACCOUNT), aud: URL_, iat: now(), exp: now() + 60 });
  const delivery = (authorization?: string) => new Request(`${URL_}?secret=${HOOK}`, {
    method: 'POST', body: '{}', ...(authorization === undefined ? {} : { headers: { Authorization: authorization } }) });

  it('exempts a delivery with the right secret and a valid token', async () => {
    expect(await isVerifiedMondayWebhook(delivery(await sign(claims())), HOOK, policy)).toBe(true);
  });

  it('does not exempt the right secret with no token, a forged token, or one for another account', async () => {
    expect(await isVerifiedMondayWebhook(delivery(), HOOK, policy)).toBe(false);
    expect(await isVerifiedMondayWebhook(delivery(await sign(claims(), 'wrong-secret')), HOOK, policy)).toBe(false);
    expect(await isVerifiedMondayWebhook(delivery(await sign({ ...claims(), accountId: 1 })), HOOK, policy)).toBe(false);
  });

  it('does not exempt a missing token even while the JWT is not yet required', async () => {
    expect(await isVerifiedMondayWebhook(delivery(), HOOK, { ...policy, required: false })).toBe(false);
  });

  it('does not exempt a valid token with the wrong URL secret', async () => {
    const request = new Request(`${URL_}?secret=nope`, { method: 'POST', body: '{}', headers: { Authorization: await sign(claims()) } });
    expect(await isVerifiedMondayWebhook(request, HOOK, policy)).toBe(false);
  });

  it('falls back to the URL secret alone when no signing secret is configured', async () => {
    expect(await isVerifiedMondayWebhook(delivery(), HOOK, {})).toBe(true);
    expect(await isVerifiedMondayWebhook(delivery(), HOOK, { required: true })).toBe(false);
  });
});
