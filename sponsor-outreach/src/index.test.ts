import { describe, expect, it, vi } from 'vitest';
import { BUILD_ROUTE, handleFetch, handleQueue } from './index';
import type { BuildMessage, Env } from './types';
import production from '../config/svbc.json';

const SECRET = 'test-secret-value';

function fakeEnv(over: { writes?: string | null; limited?: boolean; tokenError?: Error } = {}) {
  const sent: BuildMessage[] = [];
  const env = {
    FLAGS: { get: async () => over.writes ?? null } as unknown as KVNamespace,
    MONDAY_AUTH: { token: async () => { throw over.tokenError ?? new Error('no token in tests'); } },
    BUILD_QUEUE: { send: async (m: BuildMessage) => { sent.push(m); } } as unknown as Queue<BuildMessage>,
    REQUEST_RATE_LIMITER: { limit: async () => ({ success: !over.limited }) } as unknown as RateLimit,
    BUILD_WEBHOOK_SECRET: SECRET,
  } satisfies Env;
  return { env, sent };
}

const post = (body: unknown, { path = BUILD_ROUTE, secret = SECRET as string | null, method = 'POST' } = {}) =>
  new Request(`https://outreach.example${path}${secret === null ? '' : `?secret=${secret}`}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });

const press = { event: { pulseId: 42, boardId: Number(production.outreach.boardId) } };

describe('handleFetch', () => {
  it('rate limits before anything else', async () => {
    expect((await handleFetch(post(press), fakeEnv({ limited: true }).env)).status).toBe(429);
  });

  it('serves only the Build list route, by POST', async () => {
    const { env } = fakeEnv();
    expect((await handleFetch(post(press, { path: '/' }), env)).status).toBe(404);
    expect((await handleFetch(post(press, { method: 'GET' }), env)).status).toBe(405);
  });

  it('needs the secret, in the URL or the header', async () => {
    const { env, sent } = fakeEnv();
    expect((await handleFetch(post(press, { secret: null }), env)).status).toBe(401);
    expect((await handleFetch(post(press, { secret: 'wrong' }), env)).status).toBe(401);
    const withHeader = new Request(`https://outreach.example${BUILD_ROUTE}`, {
      method: 'POST', headers: { 'X-Webhook-Secret': SECRET }, body: JSON.stringify(press),
    });
    expect((await handleFetch(withHeader, env)).status).toBe(202);
    expect(sent).toHaveLength(1);
  });

  it("answers Monday's URL check", async () => {
    const res = await handleFetch(post({ challenge: 'abc' }), fakeEnv().env);
    expect(await res.json()).toEqual({ challenge: 'abc' });
  });

  it('refuses a bad payload and a press from another board', async () => {
    const { env, sent } = fakeEnv();
    expect((await handleFetch(post({ nope: 1 }), env)).status).toBe(400);
    expect((await handleFetch(post({ event: { pulseId: 42, boardId: 1 } }), env)).status).toBe(404);
    expect(sent).toEqual([]);
  });

  it('queues a press, stamped as a dry run while writes are off', async () => {
    const off = fakeEnv({ writes: null });
    expect((await handleFetch(post(press), off.env)).status).toBe(202);
    expect(off.sent).toEqual([{ itemId: '42', writeStamp: 'dropped' }]);
    const on = fakeEnv({ writes: 'on' });
    await handleFetch(post(press), on.env);
    expect(on.sent).toEqual([{ itemId: '42' }]);
  });
});

function fakeBatch(body: BuildMessage) {
  const msg = { body, attempts: 1, ack: vi.fn(), retry: vi.fn() };
  return { batch: { messages: [msg] } as unknown as MessageBatch<BuildMessage>, msg };
}

describe('handleQueue', () => {
  it('holds a live press while writes are on hold', async () => {
    const { batch, msg } = fakeBatch({ itemId: '42' });
    await handleQueue(batch, fakeEnv({ writes: 'hold' }).env);
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(msg.ack).not.toHaveBeenCalled();
  });

  it('retries a failed build and logs only the error class', async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
    const { batch, msg } = fakeBatch({ itemId: '42', writeStamp: 'dropped' });
    await handleQueue(batch, fakeEnv({ tokenError: new TypeError('Acme Corp secret detail') }).env);
    spy.mockRestore();
    expect(msg.retry).toHaveBeenCalledOnce();
    expect(msg.ack).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('"error":"TypeError"');
    expect(lines.join('\n')).not.toContain('Acme');
  });
});
