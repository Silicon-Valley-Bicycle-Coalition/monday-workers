import { beforeEach, describe, it, expect, vi } from 'vitest';
import app, { sendUnclaimedTexts, type Env, type RunInput } from './index';
import sandbox from '../config/sandbox.json';
import type { TextSender } from './textSender';

// Board reads are unit-tested in boards.test.ts, the guard in textGuard.test.ts, the writes here
// only as spies.
const { readEventItem, readCheckIns } = vi.hoisted(() => ({ readEventItem: vi.fn(), readCheckIns: vi.fn() }));
vi.mock('./boards', () => ({ readEventItem, readCheckIns }));
const { claimText, releaseText } = vi.hoisted(() => ({ claimText: vi.fn(), releaseText: vi.fn() }));
vi.mock('./textGuard', () => ({ claimText, releaseText }));
const { writeEventStatus, markTexted } = vi.hoisted(() => ({ writeEventStatus: vi.fn(async () => {}), markTexted: vi.fn(async () => {}) }));
vi.mock('./statusWrites', () => ({ writeEventStatus, markTexted }));

const RECIPIENTS = [
  { checkInId: 101, tag: '101', phone: '+14085550101' },
  { checkInId: 107, tag: '107', phone: '+14085550107' },
];

beforeEach(() => {
  vi.restoreAllMocks();
  readEventItem.mockReset().mockResolvedValue({ kind: 'ok', eventName: 'Sunday Streets' });
  readCheckIns.mockReset().mockResolvedValue({ recipients: RECIPIENTS, skipped: { status: 1, noConsent: 1, noPhone: 1 }, total: 5 });
  claimText.mockReset().mockResolvedValue(true);
  releaseText.mockReset().mockResolvedValue(undefined);
  writeEventStatus.mockClear();
  markTexted.mockClear();
});

const SECRET = 'test-secret';

function fakeCtx() {
  return { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {} } as unknown as ExecutionContext & { waitUntil: ReturnType<typeof vi.fn> };
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    ENVIRONMENT: 'sandbox',
    WEBHOOK_SECRET: SECRET,
    MONDAY_API_TOKEN: 'test-monday-token',
    REQUEST_RATE_LIMITER: { limit: vi.fn().mockResolvedValue({ success: true }) },
    FLAGS: { get: vi.fn().mockResolvedValue('on') } as unknown as KVNamespace,
    DB: {} as D1Database,
    ...overrides,
  };
}

function post(body: unknown, headers: Record<string, string> = { 'X-Webhook-Secret': SECRET }, query = '') {
  return new Request(`http://worker/webhook/bp-unclaimed-texts${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const MONDAY_BODY = { event: { pulseId: 13632199285, columnId: 'color_mma4r0t9', phone: '+19995550000' } };

describe('POST /webhook/bp-unclaimed-texts', () => {
  it('rejects a missing or wrong secret', async () => {
    expect((await app.request(post(MONDAY_BODY, {}), undefined, fakeEnv(), fakeCtx())).status).toBe(401);
    expect((await app.request(post(MONDAY_BODY, { 'X-Webhook-Secret': 'nope' }), undefined, fakeEnv(), fakeCtx())).status).toBe(401);
    expect(readEventItem).not.toHaveBeenCalled();
  });

  it('accepts the secret as a query param', async () => {
    const res = await app.request(post(MONDAY_BODY, {}, `?secret=${SECRET}`), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(202);
  });

  it('echoes the challenge, even with writes off', async () => {
    const env = fakeEnv({ FLAGS: { get: vi.fn().mockResolvedValue('off') } as unknown as KVNamespace });
    const res = await app.request(post({ challenge: 'abc' }), undefined, env, fakeCtx());
    expect(await res.json()).toEqual({ challenge: 'abc' });
  });

  it('refuses a body without an item id', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await app.request(post({ hello: 1 }), undefined, fakeEnv(), fakeCtx());
    expect(res.status).toBe(400);
  });

  it('answers 202 and texts in the background, from the board, not the body', async () => {
    const ctx = fakeCtx();
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv(), ctx);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ accepted: true, itemId: 13632199285 });
    expect(readEventItem).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 13632199285);
    expect(ctx.waitUntil).toHaveBeenCalledTimes(1);
    await ctx.waitUntil.mock.calls[0]?.[0];
    expect(readCheckIns).toHaveBeenCalledWith(sandbox.checkIns, expect.any(Function), 13632199285);
    expect(writeEventStatus).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 13632199285, 'sent');
  });

  it('holds with 503 under hold, a KV error, or no FLAGS binding', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const flags = [
      { get: vi.fn().mockResolvedValue('hold') } as unknown as KVNamespace,
      { get: vi.fn().mockRejectedValue(new Error('kv down')) } as unknown as KVNamespace,
      undefined,
    ];
    for (const FLAGS of flags) {
      const env = fakeEnv({ FLAGS });
      expect((await app.request(post(MONDAY_BODY), undefined, env, fakeCtx())).status).toBe(503);
    }
    expect(readEventItem).not.toHaveBeenCalled();
  });

  it('skips with 200 when writes are off', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const env = fakeEnv({ FLAGS: { get: vi.fn().mockResolvedValue('off') } as unknown as KVNamespace });
    const res = await app.request(post(MONDAY_BODY), undefined, env, fakeCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ skipped: true });
    expect(readEventItem).not.toHaveBeenCalled();
  });

  it('texts no one in production, which has no boards yet', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = fakeCtx();
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv({ ENVIRONMENT: undefined }), ctx);
    expect(res.status).toBe(500);
    expect(readEventItem).not.toHaveBeenCalled();
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it('answers 500 with no Monday access', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv({ MONDAY_API_TOKEN: undefined }), fakeCtx());
    expect(res.status).toBe(500);
  });

  it('answers 502 when the event read fails, so Monday retries', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    readEventItem.mockRejectedValue(new Error('HTTP 500'));
    expect((await app.request(post(MONDAY_BODY), undefined, fakeEnv(), fakeCtx())).status).toBe(502);
  });

  it('refuses an item on another board', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    readEventItem.mockResolvedValue({ kind: 'wrong-board' });
    const ctx = fakeCtx();
    expect((await app.request(post(MONDAY_BODY), undefined, fakeEnv(), ctx)).status).toBe(404);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it('does nothing when the event no longer says Send Now', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    readEventItem.mockResolvedValue({ kind: 'not-requested', status: 'Sent' });
    const ctx = fakeCtx();
    const res = await app.request(post(MONDAY_BODY), undefined, fakeEnv(), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ notRequested: true });
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });

  it('answers 503 without the D1 guard', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ctx = fakeCtx();
    expect((await app.request(post(MONDAY_BODY), undefined, fakeEnv({ DB: undefined }), ctx)).status).toBe(503);
    expect(ctx.waitUntil).not.toHaveBeenCalled();
  });
});

describe('sendUnclaimedTexts', () => {
  const NOW = new Date('2026-12-20T01:30:00Z'); // Dec 19, 5:30 PM Pacific

  function run(sender: TextSender, overrides: Partial<RunInput> = {}) {
    return sendUnclaimedTexts({
      environment: 'sandbox',
      eventItemId: 9,
      eventName: 'Sunday Streets',
      eventConfig: sandbox.event,
      checkInConfig: sandbox.checkIns,
      maxTexts: 150,
      token: async () => 't',
      sender,
      db: {} as D1Database,
      now: () => NOW,
      ...overrides,
    });
  }
  const sender = (send: TextSender['send'] = vi.fn(async () => {})): TextSender & { send: ReturnType<typeof vi.fn> } =>
    ({ kind: 'dry-run', send }) as never;

  it('texts each eligible guest once and marks them Texted', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const s = sender();
    expect(await run(s)).toEqual({ sent: 2, failed: 0, alreadyTexted: 0, outcome: 'sent' });
    expect(s.send).toHaveBeenCalledWith({ checkInId: 101, to: '+14085550101', body: expect.stringContaining('tag 101') });
    expect(markTexted).toHaveBeenCalledWith(sandbox.checkIns, expect.any(Function), 101, NOW);
    expect(markTexted).toHaveBeenCalledWith(sandbox.checkIns, expect.any(Function), 107, NOW);
    expect(writeEventStatus).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 9, 'sent');
    // The run log carries counts, never a number.
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('"event":"bp-unclaimed-run"');
    expect(lines).not.toContain('555');
  });

  it('skips a guest already texted by an earlier run', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    claimText.mockResolvedValueOnce(false);
    const s = sender();
    expect(await run(s)).toMatchObject({ sent: 1, alreadyTexted: 1, outcome: 'sent' });
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it('frees the claim and reads Send Failed when a send fails, without logging the number', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = sender(vi.fn().mockRejectedValueOnce(new Error('provider refused +1 408 555 0101')).mockResolvedValue(undefined));
    expect(await run(s)).toMatchObject({ sent: 1, failed: 1, outcome: 'failed' });
    expect(releaseText).toHaveBeenCalledWith({}, 101, NOW.getTime());
    expect(markTexted).not.toHaveBeenCalledWith(sandbox.checkIns, expect.any(Function), 101, NOW);
    expect(writeEventStatus).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 9, 'failed');
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('555');
  });

  it('sends nothing when the guard fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    claimText.mockRejectedValue(new Error('no such table: texts'));
    const s = sender();
    expect(await run(s)).toMatchObject({ sent: 0, failed: 2, outcome: 'failed' });
    expect(s.send).not.toHaveBeenCalled();
  });

  it('sends nothing past the per-event cap', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const s = sender();
    expect(await run(s, { maxTexts: 1 })).toMatchObject({ sent: 0, outcome: 'failed' });
    expect(s.send).not.toHaveBeenCalled();
    expect(writeEventStatus).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 9, 'failed');
  });

  it('reads Send Failed when the check-in read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    readCheckIns.mockRejectedValue(new Error('HTTP 500'));
    expect(await run(sender())).toMatchObject({ outcome: 'failed' });
    expect(writeEventStatus).toHaveBeenCalledWith(sandbox.event, expect.any(Function), 9, 'failed');
  });

  it('reads Sent when no one needs a text', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    readCheckIns.mockResolvedValue({ recipients: [], skipped: { status: 3, noConsent: 0, noPhone: 0 }, total: 3 });
    expect(await run(sender())).toEqual({ sent: 0, failed: 0, alreadyTexted: 0, outcome: 'sent' });
  });
});
