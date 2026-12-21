import { beforeEach, describe, expect, it, vi } from 'vitest';
import app, { type Env } from './index';
import production from '../config/production.json';

// The board read and write are unit-tested in textLink.test.ts; here fillTextLink is a spy.
const { fillTextLink } = vi.hoisted(() => ({ fillTextLink: vi.fn() }));
vi.mock('./textLink', () => ({ fillTextLink }));
beforeEach(() => {
  fillTextLink.mockReset();
  fillTextLink.mockResolvedValue({ kind: 'written' });
});

const SECRET = 'test-secret';
const TOKEN = 'test-monday-token';
const ITEM_ID = 13847520902;

function fakeCtx() {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext;
}

function fakeEnv(overrides: Partial<Env> = {}, mode = 'on'): Env {
  return {
    WEBHOOK_SECRET: SECRET,
    MONDAY_API_TOKEN: TOKEN,
    EMAIL: { send: vi.fn() },
    REQUEST_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    FLAGS: { get: vi.fn().mockResolvedValue(mode) } as unknown as KVNamespace,
    DB: {} as D1Database,
    ...overrides,
  };
}

// monday's "When an item is created, send a webhook" recipe posts its event envelope.
const MONDAY_BODY = { event: { type: 'create_pulse', pulseId: ITEM_ID, boardId: 18392985439 } };

function post(body: unknown, headers: Record<string, string> = { 'X-Webhook-Secret': SECRET }, query = '') {
  return new Request(`http://worker/webhook/bp-text-link${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

describe('POST /webhook/bp-text-link', () => {
  it('rejects a request without the secret', async () => {
    const res = await app.request(post(MONDAY_BODY, {}), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(401);
    expect(fillTextLink).not.toHaveBeenCalled();
  });

  it('accepts the secret as a ?secret= query param', async () => {
    const res = await app.request(post(MONDAY_BODY, {}, `?secret=${SECRET}`), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(200);
  });

  it('echoes monday\'s connection challenge', async () => {
    const res = await app.request(post({ challenge: 'abc123' }), undefined, fakeEnv(), fakeCtx());
    expect(await res.json()).toEqual({ challenge: 'abc123' });
    expect(fillTextLink).not.toHaveBeenCalled();
  });

  it('rejects a body with no item id', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await app.request(post({ event: { type: 'create_pulse' } }), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(400);
    expect(JSON.parse(warn.mock.calls[0]![0] as string)).toMatchObject({ event: 'bp-text-link-bad-payload' });
    warn.mockRestore();
    expect(fillTextLink).not.toHaveBeenCalled();
  });

  it('fills the link from the configured board, using only the item id from the body', async () => {
    const res = await app.request(post({ ...MONDAY_BODY, phone: '+14085550199' }), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ written: true, outcome: 'written', itemId: ITEM_ID });
    expect(fillTextLink).toHaveBeenCalledWith(production.textLink, expect.any(Function), ITEM_ID);
    expect(await (fillTextLink.mock.calls[0]![1] as () => Promise<string>)()).toBe(TOKEN);
  });

  it('reports an unchanged link as not written', async () => {
    fillTextLink.mockResolvedValue({ kind: 'unchanged' });
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv(), fakeCtx());
    expect(await res.json()).toEqual({ written: false, outcome: 'unchanged', itemId: ITEM_ID });
  });

  it('answers 404 for an item it cannot see or that is on another board', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const kind of ['not-found', 'wrong-board']) {
      fillTextLink.mockResolvedValue({ kind });
      const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv(), fakeCtx());
      expect(res.status).toBe(404);
    }
    error.mockRestore();
  });

  it('answers 502 on a Monday failure so monday retries, and logs no phone', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fillTextLink.mockRejectedValue(new Error('HTTP 503'));
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(502);
    expect(JSON.parse(error.mock.calls[0]![0] as string)).toMatchObject({ event: 'bp-text-link-failed', itemId: ITEM_ID, error: 'HTTP 503' });
    error.mockRestore();
  });

  it('answers 503 under hold, so monday retries later, and writes nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv({}, 'hold'), fakeCtx());
    expect(res.status).toBe(503);
    expect(fillTextLink).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('dry-runs under off', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv({}, 'off'), fakeCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ written: false, skipped: true, itemId: ITEM_ID });
    expect(fillTextLink).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('writes nothing in the sandbox, which has no link column yet', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv({ ENVIRONMENT: 'sandbox' }), fakeCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ written: false, configured: false, itemId: ITEM_ID });
    expect(fillTextLink).not.toHaveBeenCalled();
    log.mockRestore();
  });
});
