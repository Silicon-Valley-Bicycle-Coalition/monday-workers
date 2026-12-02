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

describe('isVerifiedMondayWebhook', () => {
  const SECRET = 'url-secret';
  const SIGNING = 'app-signing-secret';
  const NOW = 1_800_000_000;
  const URL_ = `https://w.example${PROMOTE_WEBHOOK_PATH}?secret=${SECRET}`;
  const policy = { signingSecret: SIGNING, required: true, accountId: '26331880' };
  const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const enc = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));
  async function jwt(secret = SIGNING): Promise<string> {
    const input = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ accountId: 26331880, aud: `https://w.example${PROMOTE_WEBHOOK_PATH}`, exp: NOW + 60 })}`;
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
    expect(await isVerifiedMondayWebhook(post(`https://w.example${PROMOTE_WEBHOOK_PATH}?secret=nope`, await jwt()), SECRET, policy, NOW)).toBe(false);
    expect(await isVerifiedMondayWebhook(post(`https://w.example/other?secret=${SECRET}`, await jwt()), SECRET, policy, NOW)).toBe(false);
    expect(await isVerifiedMondayWebhook(new Request(URL_, { headers: { Authorization: await jwt() } }), SECRET, policy, NOW)).toBe(false);
  });

  it('decides on the URL secret alone when no signing secret is configured', async () => {
    expect(await isVerifiedMondayWebhook(post(URL_), SECRET, {}, NOW)).toBe(true);
  });
});
