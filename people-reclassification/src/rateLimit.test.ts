import { describe, it, expect, vi } from 'vitest';
import { checkRequestRateLimit, isVerifiedMondayWebhook, PROMOTE_WEBHOOK_PATH } from './rateLimit';

const SECRET = 'hook';
const promote = (query: string, method = 'POST') =>
  new Request(`https://x.example${PROMOTE_WEBHOOK_PATH}${query}`, { method, ...(method === 'POST' ? { body: '{}' } : {}) });

describe('isVerifiedMondayWebhook (issue #110: Monday bulk edits must not hit the per-IP limit)', () => {
  it('exempts a POST to the promote webhook carrying the right secret', async () => {
    expect(await isVerifiedMondayWebhook(promote(`?secret=${SECRET}`), SECRET)).toBe(true);
  });

  it('does not exempt a missing or wrong secret', async () => {
    expect(await isVerifiedMondayWebhook(promote(''), SECRET)).toBe(false);
    expect(await isVerifiedMondayWebhook(promote('?secret=nope'), SECRET)).toBe(false);
  });

  it('does not exempt the right secret on another route or method', async () => {
    expect(await isVerifiedMondayWebhook(promote(`?secret=${SECRET}`, 'GET'), SECRET)).toBe(false);
    expect(await isVerifiedMondayWebhook(new Request(`https://x.example/reclassify/run?secret=${SECRET}`, { method: 'POST' }), SECRET)).toBe(false);
    expect(await isVerifiedMondayWebhook(new Request(`https://x.example${PROMOTE_WEBHOOK_PATH}/x?secret=${SECRET}`, { method: 'POST' }), SECRET)).toBe(false);
  });

  it('exempts nothing while the secret is unset', async () => {
    expect(await isVerifiedMondayWebhook(promote('?secret='), undefined)).toBe(false);
    expect(await isVerifiedMondayWebhook(promote('?secret=x'), undefined)).toBe(false);
  });
});

describe('checkRequestRateLimit', () => {
  it('keys on CF-Connecting-IP and answers 429 when denied', async () => {
    const limit = vi.fn().mockResolvedValue({ success: false });
    const res = await checkRequestRateLimit(new Request('https://x.example/', { headers: { 'CF-Connecting-IP': '203.0.113.5' } }), { limit });
    expect(limit).toHaveBeenCalledWith('203.0.113.5');
    expect(res?.status).toBe(429);
  });
});

// The exemption needs Monday's signed JWT whenever a signing secret is configured.
describe('isVerifiedMondayWebhook with a signing secret', () => {
  const SIGNING_SECRET = 'app-signing-secret';
  const ACCOUNT = '26331880';
  const HOOK = 'hook';
  const URL_ = `https://x.example${PROMOTE_WEBHOOK_PATH}`;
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
