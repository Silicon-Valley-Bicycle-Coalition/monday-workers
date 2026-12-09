import { describe, expect, it, vi } from 'vitest';
import worker, { FEED_KEY, handleFetch, refreshFeed, type Env } from './index';
import { CSV_HEADER } from './aggregate';
import { toItem, type FeedMondayClient } from './monday/client';

// A KV fake with the two calls the Worker makes.
function fakeKv(initial?: { value: string; metadata: unknown }) {
  let stored = initial ?? null;
  return {
    put: vi.fn(async (_key: string, value: string, opts?: { metadata?: unknown }) => {
      stored = { value, metadata: opts?.metadata ?? null };
    }),
    getWithMetadata: vi.fn(async () => (stored ? { value: stored.value, metadata: stored.metadata } : { value: null, metadata: null })),
  };
}

function env(over: Partial<Env> & { kv?: ReturnType<typeof fakeKv> } = {}): Env {
  return {
    MONDAY_AUTH: { token: async () => 'unused' },
    FEED: (over.kv ?? fakeKv()) as unknown as KVNamespace,
    REQUEST_RATE_LIMITER: { limit: async () => ({ success: true }) } as unknown as RateLimit,
    FEED_TOKEN: 'secret-token',
    ENVIRONMENT: 'sandbox',
    ...over,
  };
}

const get = (path: string, headers: Record<string, string> = {}) => new Request(`https://dashboard-feed.sandbox.bikesiliconvalley.org${path}`, { headers });

describe('GET /v1/monthly.csv', () => {
  const kv = () => fakeKv({ value: `${CSV_HEADER}\n`, metadata: { generatedAt: '2026-12-08T13:30:00.000Z', rows: 0 } });

  it('serves the stored CSV to the right bearer token', async () => {
    const res = await handleFetch(get('/v1/monthly.csv', { Authorization: 'Bearer secret-token' }), env({ kv: kv() }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/csv');
    expect(res.headers.get('X-Generated-At')).toBe('2026-12-08T13:30:00.000Z');
    expect(await res.text()).toBe(`${CSV_HEADER}\n`);
  });

  it.each([
    ['no header', {}],
    ['a wrong token', { Authorization: 'Bearer nope' }],
    ['the token without Bearer', { Authorization: 'secret-token' }],
  ])('refuses %s', async (_name, headers) => {
    const res = await handleFetch(get('/v1/monthly.csv', headers), env({ kv: kv() }));
    expect(res.status).toBe(401);
  });

  it('refuses everyone while FEED_TOKEN is unset, an empty bearer included', async () => {
    const res = await handleFetch(get('/v1/monthly.csv', { Authorization: 'Bearer ' }), env({ kv: kv(), FEED_TOKEN: '' }));
    expect(res.status).toBe(401);
  });

  it('answers 503 before the first run', async () => {
    const res = await handleFetch(get('/v1/monthly.csv', { Authorization: 'Bearer secret-token' }), env());
    expect(res.status).toBe(503);
  });

  it('rate-limits before anything else', async () => {
    const limiter = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    const res = await handleFetch(get('/v1/monthly.csv', { Authorization: 'Bearer secret-token' }), env({ REQUEST_RATE_LIMITER: limiter }));
    expect(res.status).toBe(429);
  });
});

describe('other routes', () => {
  it('/health gives the last build time and no data', async () => {
    const res = await handleFetch(get('/health'), env({ kv: fakeKv({ value: 'x', metadata: { generatedAt: 't', rows: 1 } }) }));
    expect(await res.json()).toEqual({ ok: true, generatedAt: 't' });
  });

  it('404s anything else and 405s a POST', async () => {
    expect((await handleFetch(get('/'), env())).status).toBe(404);
    const post = new Request('https://x/v1/monthly.csv', { method: 'POST' });
    expect((await handleFetch(post, env())).status).toBe(405);
  });
});

describe('refreshFeed', () => {
  it('reads all four boards, then writes the CSV once with its metadata', async () => {
    const readBoard = vi.fn(async () => []);
    const kv = fakeKv();
    const meta = await refreshFeed(env({ kv }), new Date('2026-12-08T13:30:00Z'), { readBoard });
    expect(readBoard).toHaveBeenCalledTimes(4);
    expect(kv.put).toHaveBeenCalledTimes(1);
    const [key, csv] = kv.put.mock.calls[0]!;
    expect(key).toBe(FEED_KEY);
    expect(csv.startsWith(CSV_HEADER)).toBe(true);
    expect(meta).toEqual({ generatedAt: '2026-12-08T13:30:00.000Z', rows: meta.rows });
    expect(meta.rows).toBeGreaterThan(0); // the All rows for every month
  });

  it('writes nothing when any board read fails', async () => {
    let calls = 0;
    const monday: FeedMondayClient = { readBoard: async () => { if (++calls === 3) throw new Error('boom'); return []; } };
    const kv = fakeKv();
    await expect(refreshFeed(env({ kv }), new Date(), monday)).rejects.toThrow('boom');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('the cron rethrows with the error name only', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Production config with a fake binding: the token call fails before any network request.
    const failing = env({ ENVIRONMENT: undefined, MONDAY_AUTH: { token: async () => { throw new TypeError('secret detail'); } } });
    await expect(worker.scheduled({} as ScheduledController, failing)).rejects.toThrow('dashboard-feed: refresh failed: TypeError');
    expect(log.mock.calls.flat().join(' ')).not.toContain('secret detail');
    log.mockRestore();
  });
});

describe('toItem', () => {
  it('keeps relation ids, drops relation text (names), keeps dates and labels', () => {
    const it = toItem({
      id: '1',
      column_values: [
        { id: 'rel', text: 'Jane Donor', linked_item_ids: [42] },
        { id: 'date', text: '2026-11-02', date: '2026-11-02' },
        { id: 'status', text: 'Received' },
        { id: 'blank', text: '' },
      ],
    });
    expect(it.cells.get('rel')).toEqual({ text: null, date: null, linkedIds: ['42'] });
    expect(it.cells.get('date')?.date).toBe('2026-11-02');
    expect(it.cells.get('status')?.text).toBe('Received');
    expect(it.cells.get('blank')?.text).toBeNull();
  });
});
