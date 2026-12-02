import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { consumeExportBatch, fetchExportCsv, ingestExport, MAX_EXPORT_BYTES, WEEKLY_DONE_KEY, type ExportMessage, type IngestDeps } from './ingestExport';
import type { ApplyResult } from '../jobs/applyRecords';
import type { SyncBoardClient } from '../monday/syncBoard';
import type { DtdMondayClient } from '../monday/client';
import { MondayApiError } from '../monday/graphql';
import { DEFAULT_PII_KEYS, type SkipContext, type WriteMode } from '../flags';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';

const config = validateConfig(sandbox);
const NOW = new Date('2026-12-08T18:00:00Z');
const HEADER = 'Timestamp,Donation Amount,Email,Company,Matching Gift Stage,Identifier,Source,Employer Identification,Matched Amount';
const GOOD = `${HEADER}\n2026-11-28,25,pat@example.org,Acme,Waiting for Donor,fr-1,,Complete,\n2026-11-29,50,sam@example.org,Acme,Waiting for Donor,fr-2,,Complete,\n`;

const result = (over: Partial<ApplyResult> = {}): ApplyResult => ({ rows: 2, written: 2, unchanged: 0, confirmed: 0, unresolved: 0, notOnPeople: 0, ownMismatch: 0, ...over });

interface Harness { deps: IngestDeps; statuses: string[]; updates: string[]; applied: string[][]; fetched: string[]; calls: string[] }
function harness(opts: { csv?: string; itemName?: string | null; asset?: 'gone' | 'ok'; apply?: ApplyResult; fetchError?: Error; boardError?: Error } = {}): Harness {
  const h = { statuses: [] as string[], updates: [] as string[], applied: [] as string[][], fetched: [] as string[], calls: [] as string[] } as Harness;
  const board = {
    getAsset: async (id: string) => {
      if (opts.boardError) throw opts.boardError;
      return opts.asset === 'gone' ? null : { id, name: 'export.csv', publicUrl: `https://files.example/${id}` };
    },
    getItemName: async () => (opts.itemName === undefined ? 'DTD sync 2026-12-07' : opts.itemName),
    setStatus: async (_item: string, label: string) => { h.statuses.push(label); },
    postUpdate: async (_item: string, body: string) => { h.updates.push(body); },
  } as unknown as SyncBoardClient;
  h.deps = {
    board,
    monday: {} as DtdMondayClient,
    db: env.DB,
    config,
    flags: { put: async (key: string, value: string) => { await env.FLAGS.put(key, value); } },
    fetchCsv: async (url) => {
      h.fetched.push(url);
      if (opts.fetchError) throw opts.fetchError;
      return opts.csv ?? GOOD;
    },
    apply: async (_deps, records) => { h.applied.push(records.map((r) => r.donation_identifier)); return opts.apply ?? result(); },
    now: () => NOW,
  };
  return h;
}
const msg = (over: Partial<ExportMessage> = {}): ExportMessage => ({ itemId: '42', assetId: 'a1', ...over });

let logs: string[];
beforeEach(async () => {
  logs = [];
  await env.DB.prepare('DELETE FROM uploads').run();
  await env.FLAGS.delete(WEEKLY_DONE_KEY);
  await env.DB.prepare("INSERT INTO uploads (asset_id, item_id, status, received_at) VALUES ('a1', '42', 'queued', '2026-12-07T16:00:00.000Z')").run();
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

const uploadStatus = async () => (await env.DB.prepare("SELECT status FROM uploads WHERE asset_id = 'a1'").first<{ status: string }>())?.status;

describe('ingestExport', () => {
  it('parses, applies, posts counts, sets Done', async () => {
    const h = harness({ apply: result({ rows: 2, written: 1, unchanged: 1, confirmed: 1, unresolved: 3, notOnPeople: 2 }) });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toEqual([['fr-1', 'fr-2']]);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatch(/2 gifts in the file/);
    expect(h.updates[0]).toMatch(/1 updated/);
    expect(h.updates[0]).toMatch(/1 unchanged/);
    expect(h.updates[0]).toMatch(/1 confirmed/);
    expect(h.updates[0]).toMatch(/3 not matched to a gift yet/);
    expect(h.updates[0]).toMatch(/2 .*not on People/);
    expect(h.statuses).toEqual(['Done']);
    expect(await uploadStatus()).toBe('done');
  });

  it('never puts an email or a row in the update', async () => {
    const h = harness();
    await ingestExport(msg(), h.deps);
    expect(h.updates.join('\n')).not.toMatch(/@|Acme|fr-1/);
  });

  it('missing header sets Needs review naming it and writes nothing', async () => {
    const h = harness({ csv: 'Timestamp,Email\n2026-11-28,pat@example.org\n' });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/Identifier/);
    expect(h.updates[0]).toMatch(/Nothing was applied/);
    expect(await uploadStatus()).toBe('needs-review');
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
  });

  it('an unterminated quote sets Needs review and applies nothing', async () => {
    const h = harness({ csv: `${GOOD}2026-11-30,10,lee@example.org,"Acme,Waiting for Donor,fr-3,,Complete,\n` });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/quote/i);
  });

  it('ownMismatch > 0 sets Needs review, after applying', async () => {
    const h = harness({ apply: result({ ownMismatch: 2 }) });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toHaveLength(1);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/2 .*ownership/);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
  });

  it('malformed rows set Needs review but the good rows are still applied', async () => {
    const h = harness({ csv: `${GOOD}short,row\n` });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toEqual([['fr-1', 'fr-2']]);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/1 row.*skipped/);
  });

  it('over 10 MB sets Needs review and applies nothing', async () => {
    const h = harness();
    h.deps.fetchCsv = async () => { throw new (await import('./ingestExport')).ExportTooLargeError('over'); };
    await ingestExport(msg(), h.deps);
    expect(h.applied).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/10 MB/);
    expect(await uploadStatus()).toBe('needs-review');
  });

  it('a file gone from Monday sets Needs review', async () => {
    const h = harness({ asset: 'gone' });
    await ingestExport(msg(), h.deps);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.fetched).toEqual([]);
  });

  it('Done on a weekly item writes FLAGS dtd-sync:weekly-done = now', async () => {
    await ingestExport(msg(), harness().deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBe(NOW.toISOString());
  });

  it('Done on a backfill item does not write the heartbeat', async () => {
    const h = harness({ itemName: 'DTD backfill 2026-06' });
    await ingestExport(msg(), h.deps);
    expect(h.statuses).toEqual(['Done']);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
  });

  it('a redelivery of a finished asset does nothing', async () => {
    await env.DB.prepare("UPDATE uploads SET status = 'done' WHERE asset_id = 'a1'").run();
    const h = harness();
    await ingestExport(msg(), h.deps);
    expect(h.fetched).toEqual([]);
    expect(h.statuses).toEqual([]);
  });

  it('a failed fetch throws so the message retries', async () => {
    await expect(ingestExport(msg(), harness({ fetchError: new Error('HTTP 502') }).deps)).rejects.toThrow(/502/);
    expect(await uploadStatus()).toBe('queued');
  });
});

describe('fetchExportCsv', () => {
  it('reads the body as text', async () => {
    expect(await fetchExportCsv('https://x', async () => new Response('a,b\n'))).toBe('a,b\n');
  });
  it('refuses a declared length over the cap without reading it', async () => {
    const big = new Response('x', { headers: { 'Content-Length': String(MAX_EXPORT_BYTES + 1) } });
    await expect(fetchExportCsv('https://x', async () => big)).rejects.toThrow(/over|Content-Length/);
  });
  it('cancels a streamed body once it passes the cap', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024 * 1024)); } });
    await expect(fetchExportCsv('https://x', async () => new Response(body))).rejects.toThrow(/over/);
    expect(pulled).toBeLessThan(15);
  });
  it('an HTTP error throws a plain error (retried, not a Needs review)', async () => {
    const { ExportTooLargeError } = await import('./ingestExport');
    const err = await fetchExportCsv('https://x', async () => new Response('no', { status: 502 })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ExportTooLargeError);
  });
});

interface Msg { body: ExportMessage; attempts: number; acked: boolean; retried: { delaySeconds?: number } | null; ack(): void; retry(o?: { delaySeconds?: number }): void }
function queued(body: ExportMessage, attempts = 1): Msg {
  const m: Msg = { body, attempts, acked: false, retried: null, ack() { m.acked = true; }, retry(o) { m.retried = o ?? {}; } };
  return m;
}
const ctx = (mode: WriteMode): Omit<SkipContext, 'deliveryId'> => ({ worker: 'dtd-sync', environment: 'sandbox', mode, logLevel: 'normal', piiKeys: DEFAULT_PII_KEYS });

describe('consumeExportBatch', () => {
  it('on: processes and acks', async () => {
    const h = harness();
    const m = queued(msg());
    await consumeExportBatch([m], h.deps, ctx('on'));
    expect(m.acked).toBe(true);
    expect(h.statuses).toEqual(['Done']);
  });

  it('hold: the message retries and nothing is read or written', async () => {
    for (const mode of ['hold', 'unknown'] as const) {
      const h = harness();
      const m = queued(msg(), 3);
      await consumeExportBatch([m], h.deps, ctx(mode));
      expect(m.retried).toEqual({ delaySeconds: 240 });
      expect(m.acked).toBe(false);
      expect(h.fetched).toEqual([]);
      expect(h.statuses).toEqual([]);
    }
  });

  it('off: logs the writes, makes none, and acks', async () => {
    const h = harness();
    const m = queued(msg());
    await consumeExportBatch([m], h.deps, ctx('off'));
    expect(m.acked).toBe(true);
    expect(h.statuses).toEqual([]);
    expect(h.updates).toEqual([]);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
    expect(await uploadStatus()).toBe('queued');
    expect(logs.some((l) => l.includes('"operation":"setStatus"'))).toBe(true);
    expect(logs.some((l) => l.includes('"sink":"FLAGS"') && l.includes('"operation":"put"'))).toBe(true);
    expect(logs.some((l) => l.includes('"sink":"D1"'))).toBe(true);
  });

  it('a message stamped dropped stays a dry run when the mode is on', async () => {
    const h = harness();
    const m = queued(msg({ dropped: true }));
    await consumeExportBatch([m], h.deps, ctx('on'));
    expect(m.acked).toBe(true);
    expect(h.statuses).toEqual([]);
  });

  it('a Monday outage stops the batch and retries with backoff', async () => {
    const outage = new MondayApiError('Monday 503', { httpStatus: 503 });
    const h = harness({ boardError: outage });
    const getAsset = vi.spyOn(h.deps.board, 'getAsset');
    const first = queued(msg({ assetId: 'a1' }), 2);
    const second = queued(msg({ assetId: 'a2' }), 1);
    await consumeExportBatch([first, second], h.deps, ctx('on'));
    expect(getAsset).toHaveBeenCalledTimes(1);
    expect(first.retried).toEqual({ delaySeconds: 120 });
    expect(second.retried).toEqual({ delaySeconds: 60 });
    expect(first.acked || second.acked).toBe(false);
  });

  it('another failure retries just that message and carries on', async () => {
    const h = harness({ fetchError: new Error('HTTP 502') });
    const first = queued(msg({ assetId: 'a1' }));
    await consumeExportBatch([first], h.deps, ctx('on'));
    expect(first.retried).toEqual({ delaySeconds: 60 });
  });
});
