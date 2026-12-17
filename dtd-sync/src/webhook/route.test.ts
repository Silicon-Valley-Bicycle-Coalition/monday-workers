import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { createApp, type AppDeps } from './route';
import type { ExportMessage } from '../consumer/ingestExport';
import { DEFAULT_PII_KEYS, type SkipContext, type WriteMode } from '../flags';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';

const config = validateConfig({ ...sandbox, dtdSyncBoard: { ...sandbox.dtdSyncBoard, boardId: 777, fromDtd: 'files_from', status: 'st', owner: 'ow' } });
const URL_ = 'https://dtd.example/webhooks/monday/dtd-export';
const SIGNING_SECRET = 'app-signing-secret';

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const encodeJson = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)));
async function jwt(over: Record<string, unknown> = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const input = `${encodeJson({ alg: 'HS256', typ: 'JWT' })}.${encodeJson({ accountId: config.monday.accountId, aud: URL_, iat: now, exp: now + 60, ...over })}`;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SIGNING_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${input}.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(input))))}`;
}

const gate = (mode: WriteMode): SkipContext => ({ worker: 'dtd-sync', environment: 'sandbox', mode, logLevel: 'normal', deliveryId: 't', piiKeys: DEFAULT_PII_KEYS });
const event = (over: Record<string, unknown> = {}) => ({
  event: { pulseId: 42, boardId: 777, columnId: 'files_from', value: { files: [{ assetId: 'a1' }] }, ...over },
});

let sent: ExportMessage[];
let mode: WriteMode;
function app(over: Partial<AppDeps> = {}) {
  return createApp({
    db: env.DB,
    config,
    queue: { sendBatch: async (messages) => { sent.push(...messages.map((m) => m.body)); } },
    gate: async () => gate(mode),
    jwtPolicy: { signingSecret: SIGNING_SECRET, required: true, accountId: String(config.monday.accountId) },
    now: () => '2026-12-07T16:00:00.000Z',
    ...over,
  });
}
async function post(body: unknown, headers: Record<string, string> = {}, a = app()): Promise<Response> {
  return a.request(URL_, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
const signed = async (body: unknown, a = app()) => post(body, { Authorization: await jwt() }, a);

beforeEach(async () => {
  sent = [];
  mode = 'on';
  await env.DB.prepare('DELETE FROM uploads').run();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('POST /webhooks/monday/dtd-export', () => {
  it('echoes Monday’s challenge', async () => {
    const res = await post({ challenge: 'abc' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc' });
  });

  it('rejects a request without a valid JWT', async () => {
    expect((await post(event())).status).toBe(401);
    expect((await post(event(), { Authorization: 'Bearer not.a.jwt' })).status).toBe(401);
    expect((await post(event(), { Authorization: await jwt({ accountId: 1 }) })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it('logs the signing secret fingerprint, never the secret, when it refuses a delivery', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await post(event())).status).toBe(401);
    const line = String(error.mock.calls.at(-1)?.[0]);
    expect(line).toContain('JWT missing (signing secret fingerprint d402bd95)');
    expect(line).not.toContain(SIGNING_SECRET);
  });

  it('fails closed when JWT is required but no signing secret is set', async () => {
    const a = app({ jwtPolicy: { required: true, accountId: String(config.monday.accountId) } });
    expect((await post(event(), { Authorization: await jwt() }, a)).status).toBe(401);
  });

  it('enqueues the asset of a From DTD change on the DTD Sync board', async () => {
    const res = await signed(event());
    expect(res.status).toBe(200);
    expect(sent).toEqual([{ itemId: '42', assetId: 'a1' }]);
    const row = await env.DB.prepare('SELECT item_id, status FROM uploads WHERE asset_id = ?').bind('a1').first<{ item_id: string; status: string }>();
    expect(row).toEqual({ item_id: '42', status: 'queued' });
  });

  it('ignores events from other columns or boards', async () => {
    for (const over of [{ columnId: 'files_to' }, { columnId: 'other' }, { boardId: 1 }]) {
      const res = await signed(event(over));
      expect(res.status, JSON.stringify(over)).toBe(200);
      expect(await res.json()).toMatchObject({ ignored: true });
    }
    expect(sent).toEqual([]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM uploads').first<{ n: number }>())!.n).toBe(0);
  });

  it('ignores every event while the board is not provisioned (boardId 0)', async () => {
    const unset = { ...config, dtdSyncBoard: { ...config.dtdSyncBoard, boardId: 0 } };
    const res = await signed(event({ boardId: 0 }), app({ config: unset }));
    expect(await res.json()).toMatchObject({ ignored: true });
    expect(sent).toEqual([]);
  });

  it('ignores a change that left the column without files', async () => {
    const res = await signed(event({ value: { files: [] } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ignored: true });
    expect(sent).toEqual([]);
  });

  it('the same asset twice enqueues once', async () => {
    await signed(event());
    await signed(event());
    expect(sent).toEqual([{ itemId: '42', assetId: 'a1' }]);
  });

  it('a second file added to the column enqueues only the new one', async () => {
    await signed(event());
    await signed(event({ value: { files: [{ assetId: 'a1' }, { assetId: 'a2' }] } }));
    expect(sent.map((m) => m.assetId)).toEqual(['a1', 'a2']);
  });

  it('a failed send forgets the asset so Monday’s redelivery enqueues it', async () => {
    const failing = app({ queue: { sendBatch: async () => { throw new Error('queue down'); } } });
    expect((await signed(event(), failing)).status).toBe(500);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM uploads').first<{ n: number }>())!.n).toBe(0);
    expect((await signed(event())).status).toBe(200);
    expect(sent).toEqual([{ itemId: '42', assetId: 'a1' }]);
  });

  it('hold and unknown record and enqueue like on, for the consumer to hold and retry', async () => {
    for (const m of ['hold', 'unknown'] as const) {
      mode = m;
      sent = [];
      await env.DB.prepare('DELETE FROM uploads').run();
      expect((await signed(event())).status, m).toBe(200);
      expect(sent, m).toEqual([{ itemId: '42', assetId: 'a1' }]);
      expect((await env.DB.prepare("SELECT status FROM uploads WHERE asset_id = 'a1'").first<{ status: string }>())?.status).toBe('queued');
    }
  });

  it('off records nothing and stamps the message dropped', async () => {
    mode = 'off';
    expect((await signed(event())).status).toBe(200);
    expect(sent).toEqual([{ itemId: '42', assetId: 'a1', dropped: true }]);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM uploads').first<{ n: number }>())!.n).toBe(0);
  });

  it('answers the challenge even under hold', async () => {
    mode = 'hold';
    expect(await (await post({ challenge: 'abc' })).json()).toEqual({ challenge: 'abc' });
  });
});
