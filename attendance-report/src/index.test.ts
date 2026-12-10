import { describe, expect, it, vi } from 'vitest';
import { SignJWT, generateKeyPair } from 'jose';
import { createApp, type Env } from './index';
import type { ReportMondayClient } from './monday/client';

const { publicKey, privateKey } = await generateKeyPair('RS256');
const keys = async () => publicKey;
const valid = await new SignJWT({ email: 'pat@bikesiliconvalley.org' })
  .setProtectedHeader({ alg: 'RS256' }).setIssuer('https://svbc.cloudflareaccess.com').setAudience('aud123').setExpirationTime('5m').sign(privateKey);
const access = { teamDomain: 'https://svbc.cloudflareaccess.com', aud: 'aud123', allowedEmailDomain: 'bikesiliconvalley.org' };

const fakeMonday = (fail = false): ReportMondayClient => ({
  readEvents: async () => [{ id: '1', name: 'Winter Biking (VTA)', date: '2026-11-18', program: 'Public', status: 'Completed' }],
  readTracker: async () => [{ itemId: 't1', eventIds: ['1'], funder: 'VTA', status: 'Done' }],
  readRegistrations: async () => {
    if (fail) throw new Error('boom pat@example.org');
    return [
      { id: 'r1', eventId: '1', attendance: 'Attended', role: 'Participant', personId: '9', email: 'pat@example.org', name: 'Pat Lee', zip: '95112' },
      { id: 'r2', eventId: '1', attendance: 'No Show', role: 'Participant', personId: null, email: 'sam@example.org', name: 'Sam', zip: null },
    ];
  },
});

function setup(opts: { fail?: boolean; limited?: boolean; noAccess?: boolean } = {}) {
  const app = createApp({ keys, monday: () => fakeMonday(opts.fail), accessOverride: opts.noAccess ? { ...access, aud: '' } : access });
  const env: Env = {
    ASSETS: { fetch: async () => new Response('<html>', { headers: { 'Content-Type': 'text/html' } }) } as unknown as Fetcher,
    MONDAY_AUTH: { token: async () => 't' },
    REQUEST_RATE_LIMITER: { limit: async () => ({ success: !opts.limited }) } as unknown as RateLimit,
  };
  const ctx = { waitUntil: vi.fn(), passThroughOnException: () => {} } as unknown as ExecutionContext;
  const call = (path: string, init: { token?: string; method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const method = init.method ?? 'GET';
    const headers: Record<string, string> = init.headers ?? (method === 'POST' ? { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' } : {});
    if (init.token) headers['Cf-Access-Jwt-Assertion'] = init.token;
    return app.fetch(new Request(`https://attendance.bikesiliconvalley.org${path}`, { method, headers, body: init.body }), env, ctx);
  };
  return { call };
}

const classes = JSON.stringify({ from: '2026-01-01', to: '2026-12-31', mode: 'classes', funders: ['VTA'] });

describe('gate', () => {
  it('403s the page and the API without a token', async () => {
    expect((await setup().call('/')).status).toBe(403);
    expect((await setup().call('/api/count', { method: 'POST', body: classes })).status).toBe(403);
  });
  it('403s everything while the Access application is not set up (empty aud)', async () =>
    expect((await setup({ noAccess: true }).call('/', { token: valid })).status).toBe(403));
  it('429s when rate limited', async () => expect((await setup({ limited: true }).call('/', { token: valid })).status).toBe(429));
  it('serves the page with a CSP', async () => {
    const res = await setup().call('/', { token: valid });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });
});

describe('POST /api/count', () => {
  it('returns counts and no names or emails', async () => {
    const res = await setup().call('/api/count', { token: valid, method: 'POST', body: classes });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ attendees: { unique: 1 }, registrants: { unique: 2 }, byFunder: [{ key: 'VTA', attendees: 1, registrants: 2 }] });
    expect(text).not.toMatch(/example\.org|Pat|Sam/);
  });
  it('400s a bad request with a message for the page', async () => {
    const res = await setup().call('/api/count', { token: valid, method: 'POST', body: JSON.stringify({ from: 'x', to: '2026-01-01', mode: 'classes', funders: ['VTA'] }) });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'From must be a date' });
  });
  it('refuses a non-JSON or cross-site POST', async () => {
    expect((await setup().call('/api/count', { token: valid, method: 'POST', body: classes, headers: { 'Content-Type': 'text/plain' } })).status).toBe(415);
    expect((await setup().call('/api/count', { token: valid, method: 'POST', body: classes, headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' } })).status).toBe(403);
  });
  it('502s when Monday fails, logging the error name only', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await setup({ fail: true }).call('/api/count', { token: valid, method: 'POST', body: classes });
    expect(res.status).toBe(502);
    expect(error.mock.calls.flat().join(' ')).not.toContain('example.org');
    error.mockRestore();
  });
});

describe('GET /api/options', () => {
  it('lists the funders and programs from config', async () => {
    const res = await setup().call('/api/options', { token: valid });
    const body = await res.json() as { funders: { label: string; display: string }[]; programs: string[] };
    expect(body.funders.find((f) => f.label === 'SMC')?.display).toBe('SMCTA');
    expect(body.programs).toContain('Public');
  });
});
