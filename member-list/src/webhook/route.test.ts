import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createApp, type AppDeps } from './route';
import type { RequestMessage } from '../consumer/buildList';
import { DEFAULT_PII_KEYS, type SkipContext, type WriteMode } from '../flags';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';

const config = validateConfig(sandbox);
const board = config.requestsBoard!;
const URL_ = 'https://member-list.example/webhooks/monday/member-list';
const SIGNING_SECRET = 'app-signing-secret';

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encodeJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
async function jwt(over: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const input = `${encodeJson({ alg: 'HS256', typ: 'JWT' })}.${encodeJson({ accountId: config.monday.accountId, aud: URL_, iat: now, exp: now + 60, ...over })}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SIGNING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))))}`;
}

const gate = (mode: WriteMode): SkipContext => ({ worker: 'member-list', environment: 'sandbox', mode, logLevel: 'normal', deliveryId: 't', piiKeys: DEFAULT_PII_KEYS });
const event = (over: Record<string, unknown> = {}) => ({
  event: { pulseId: 42, boardId: board.boardId, columnId: board.columns.status, value: { label: { text: board.statusLabels.build } }, ...over },
});

let sent: RequestMessage[];
let mode: WriteMode;
function app(over: Partial<AppDeps> = {}) {
  return createApp({
    config,
    queue: { send: async (message) => { sent.push(message); } },
    gate: async () => gate(mode),
    jwtPolicy: { signingSecret: SIGNING_SECRET, required: true, accountId: String(config.monday.accountId) },
    ...over,
  });
}
async function post(body: unknown, headers: Record<string, string> = {}, a = app()): Promise<Response> {
  return a.request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const signed = async (body: unknown, a = app()) => post(body, { Authorization: await jwt() }, a);

beforeEach(() => {
  sent = [];
  mode = 'on';
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('POST /webhooks/monday/member-list', () => {
  it('echoes Monday’s challenge', async () => {
    const res = await post({ challenge: 'abc' });
    expect(await res.json()).toEqual({ challenge: 'abc' });
    expect(sent).toEqual([]);
  });

  it('refuses a delivery without a valid JWT', async () => {
    expect((await post(event())).status).toBe(401);
    expect((await post(event(), { Authorization: await jwt({ accountId: 1 }) })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it('enqueues the item when Status becomes Build list', async () => {
    const res = await signed(event());
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ itemId: '42' }]);
  });

  it('ignores other labels, columns and boards', async () => {
    await signed(event({ value: { label: { text: board.statusLabels.ready } } }));
    await signed(event({ columnId: board.columns.asOf }));
    await signed(event({ boardId: 1 }));
    await signed({ event: { pulseId: 'x', boardId: board.boardId, columnId: board.columns.status } });
    expect(sent).toEqual([]);
  });

  it('stamps a message enqueued while writes are off, so it stays a dry run', async () => {
    mode = 'off';
    await signed(event());
    expect(sent).toEqual([{ itemId: '42', dropped: true }]);
  });

  it('enqueues under hold, for the consumer to hold', async () => {
    mode = 'hold';
    await signed(event());
    expect(sent).toEqual([{ itemId: '42' }]);
  });

  it('ignores everything when no requests board is configured', async () => {
    const res = await signed(event(), app({ config: { ...config, requestsBoard: null } }));
    expect(await res.json()).toEqual({ ok: true, ignored: true });
    expect(sent).toEqual([]);
  });

  it('answers 500 when the queue refuses, so Monday redelivers', async () => {
    const res = await signed(event(), app({ queue: { send: async () => { throw new Error('queue down'); } } }));
    expect(res.status).toBe(500);
  });
});
