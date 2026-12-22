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

const config = validateConfig({ ...sandbox, dtdSyncBoard: { ...sandbox.dtdSyncBoard, boardId: 777, fromDtd: 'files_from', status: 'st', owner: 'ow' } });
const NOW = new Date('2026-12-08T18:00:00Z');
const HEADER = 'Timestamp,Donation Amount,Email,Company,Matching Gift Stage,Identifier,Source,Employer Identification,Matched Amount';
const GOOD = `${HEADER}\n2026-11-28,25,pat@example.org,Acme,Waiting for Donor,fr-1,,Complete,\n2026-11-29,50,sam@example.org,Acme,Waiting for Donor,fr-2,,Complete,\n`;

const result = (over: Partial<ApplyResult> = {}): ApplyResult => ({ rows: 2, written: 2, unchanged: 0, confirmed: 0, unresolved: 0, notOnPeople: 0, ownMismatch: 0, ownMismatchIds: [], ...over });

interface Harness { deps: IngestDeps; statuses: string[]; updates: string[]; applied: string[][]; fetched: string[]; calls: string[]; byItem: string[] }
function harness(opts: { csv?: string; itemName?: string; item?: 'ok' | 'other-board' | 'gone'; assetIds?: string[]; asset?: 'gone' | 'ok'; apply?: ApplyResult; fetchError?: Error; boardError?: Error; waiting?: { id: string; name: string }[]; waitingError?: Error } = {}): Harness {
  const h = { statuses: [] as string[], updates: [] as string[], applied: [] as string[][], fetched: [] as string[], calls: [] as string[], byItem: [] as string[] } as Harness;
  const board = {
    getAsset: async (id: string) => {
      if (opts.boardError) throw opts.boardError;
      return opts.asset === 'gone' ? null : { id, name: 'export.csv', publicUrl: `https://files.example/${id}` };
    },
    getUploadContext: async () => (
      opts.item === 'gone' ? null
        : { name: opts.itemName ?? 'DTD sync 2026-12-07', boardId: opts.item === 'other-board' ? '1' : '777', assetIds: opts.assetIds ?? ['a1'] }
    ),
    setStatus: async (item: string, label: string) => { h.statuses.push(label); h.byItem.push(`${item}:status:${label}`); },
    postUpdate: async (item: string, body: string) => { h.updates.push(body); h.byItem.push(`${item}:note`); },
    itemsWithStatus: async (label: string, prefix: string) => {
      h.calls.push(`itemsWithStatus:${label}:${prefix}`);
      if (opts.waitingError) throw opts.waitingError;
      return opts.waiting ?? [];
    },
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
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => { logs.push(String(line)); });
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

  it('ownMismatch > 0 sets Needs review, after applying, and lists the failing gifts by id', async () => {
    const h = harness({ apply: result({ ownMismatch: 2, ownMismatchIds: ['501', '502'] }) });
    await ingestExport(msg(), h.deps);
    expect(h.applied).toHaveLength(1);
    expect(h.statuses).toEqual(['Needs review']);
    expect(h.updates[0]).toMatch(/2 .*ownership/);
    expect(h.updates[0]).toContain('monday-501');
    expect(h.updates[0]).toContain('monday-502');
    expect(h.updates[0]).not.toMatch(/@/);
  });

  it('a weekly item whose file was applied writes the heartbeat even when row problems make it Needs review', async () => {
    const mismatch = harness({ apply: result({ ownMismatch: 1, ownMismatchIds: ['501'] }) });
    await ingestExport(msg(), mismatch.deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBe(NOW.toISOString());

    await env.FLAGS.delete(WEEKLY_DONE_KEY);
    await env.DB.prepare("UPDATE uploads SET status = 'queued'").run();
    await ingestExport(msg(), harness({ csv: `${GOOD}short,row\n` }).deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBe(NOW.toISOString());
  });

  it('a backfill item never writes the heartbeat, whatever the case of its name', async () => {
    await ingestExport(msg(), harness({ itemName: 'DTD backfill', apply: result({ ownMismatch: 1, ownMismatchIds: ['501'] }) }).deps);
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

  it('refuses an item that is not on the DTD Sync board: logs and writes nothing', async () => {
    for (const item of ['other-board', 'gone'] as const) {
      const h = harness({ item });
      await ingestExport(msg(), h.deps);
      expect(h.statuses, item).toEqual([]);
      expect(h.updates, item).toEqual([]);
      expect(h.fetched, item).toEqual([]);
    }
    expect(logs.some((l) => l.includes('is not on the DTD Sync board'))).toBe(true);
  });

  it('an asset that is not in the item’s From DTD column sets Needs review and applies nothing', async () => {
    const h = harness({ assetIds: ['other'] });
    await ingestExport(msg(), h.deps);
    expect(h.fetched).toEqual([]);
    expect(h.applied).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
    expect(await uploadStatus()).toBe('needs-review');
  });

  it('posts the note after the status and heartbeat, so a failing finish step cannot leave a note ahead of them', async () => {
    const h = harness();
    const order: string[] = [];
    h.deps.board.setStatus = async () => { order.push('status'); };
    h.deps.board.postUpdate = async () => { order.push('note'); };
    h.deps.flags = { put: async () => { order.push('heartbeat'); } };
    await ingestExport(msg(), h.deps);
    expect(order).toEqual(['status', 'heartbeat', 'note']);
    await env.DB.prepare("UPDATE uploads SET status = 'queued'").run();
    const failing = harness();
    failing.deps.board.setStatus = async () => { throw new Error('monday down'); };
    await expect(ingestExport(msg(), failing.deps)).rejects.toThrow();
    expect(failing.updates).toEqual([]);
  });

  it('Done on a backfill item does not write the heartbeat', async () => {
    const h = harness({ itemName: 'DTD backfill 2026-06' });
    await ingestExport(msg(), h.deps);
    expect(h.statuses).toEqual(['Done']);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
  });

  it('a file sent through the upload form (an item of its own) writes the heartbeat and closes the weekly items still waiting', async () => {
    const h = harness({ itemName: 'DTD upload', waiting: [{ id: '7', name: 'DTD sync 2026-12-07' }, { id: '6', name: 'DTD sync 2026-11-30' }] });
    await ingestExport(msg(), h.deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBe(NOW.toISOString());
    expect(h.calls).toEqual(['itemsWithStatus:Waiting for export:DTD sync ']);
    expect(h.byItem).toEqual(['42:status:Done', '42:note', '7:status:Done', '7:note', '6:status:Done', '6:note']);
    expect(h.updates[1]).toBe('The file for this week came in through the upload form, on the item "DTD upload". Its note has the counts.');
    expect(await uploadStatus()).toBe('done');
  });

  it('a form upload with row problems writes the heartbeat but leaves the weekly items waiting', async () => {
    const h = harness({ itemName: 'DTD upload', apply: result({ ownMismatch: 1, ownMismatchIds: ['501'] }), waiting: [{ id: '7', name: 'DTD sync 2026-12-07' }] });
    await ingestExport(msg(), h.deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBe(NOW.toISOString());
    expect(h.calls).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
  });

  it('a form upload that applies nothing neither writes the heartbeat nor closes a weekly item', async () => {
    const h = harness({ itemName: 'DTD upload', csv: 'a,b\n1,2\n', waiting: [{ id: '7', name: 'DTD sync 2026-12-07' }] });
    await ingestExport(msg(), h.deps);
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();
    expect(h.calls).toEqual([]);
    expect(h.statuses).toEqual(['Needs review']);
  });

  it('a file on the weekly item itself or on a backfill item closes no other item', async () => {
    for (const itemName of ['DTD sync 2026-12-07', 'DTD Backfill']) {
      await env.DB.prepare("UPDATE uploads SET status = 'queued'").run();
      const h = harness({ itemName, waiting: [{ id: '7', name: 'DTD sync 2026-11-30' }] });
      await ingestExport(msg(), h.deps);
      expect(h.calls, itemName).toEqual([]);
      expect(h.statuses, itemName).toEqual(['Done']);
    }
  });

  it('a failure closing the weekly items is logged and the upload stays Done', async () => {
    const h = harness({ itemName: 'DTD upload', waitingError: new Error('monday down') });
    await ingestExport(msg(), h.deps);
    expect(h.statuses).toEqual(['Done']);
    expect(await uploadStatus()).toBe('done');
    expect(logs.some((l) => l.includes('closing the waiting weekly items failed'))).toBe(true);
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

  it('an outage thrown by the apply step leaves the upload queued and not Done, and a second delivery finishes', async () => {
    const h = harness();
    let calls = 0;
    h.deps.apply = async () => {
      calls++;
      if (calls === 1) throw new MondayApiError('Monday 429', { httpStatus: 429 });
      return result();
    };
    const first = queued(msg(), 1);
    const second = queued(msg({ assetId: 'a2' }), 1);
    await consumeExportBatch([first, second], h.deps, ctx('on'));
    expect(first.acked).toBe(false);
    expect(first.retried).toEqual({ delaySeconds: 60 });
    expect(second.retried).toEqual({ delaySeconds: 60 }); // deferred by the breaker
    expect(h.statuses).toEqual([]);
    expect(await uploadStatus()).toBe('queued');
    expect(await env.FLAGS.get(WEEKLY_DONE_KEY)).toBeNull();

    const again = queued(msg(), 2);
    await consumeExportBatch([again], h.deps, ctx('on'));
    expect(again.acked).toBe(true);
    expect(h.statuses).toEqual(['Done']);
    expect(await uploadStatus()).toBe('done');
  });

  it('another failure retries just that message and carries on', async () => {
    const h = harness({ fetchError: new Error('HTTP 502') });
    const first = queued(msg({ assetId: 'a1' }));
    await consumeExportBatch([first], h.deps, ctx('on'));
    expect(first.retried).toEqual({ delaySeconds: 60 });
  });
});

describe('the same export uploaded twice, through the real applyRecords', () => {
  it('the second asset writes nothing, confirms nothing twice and ends Done', async () => {
    const { applyRecords } = await import('../jobs/applyRecords');
    const { recordExports, getExport } = await import('../db/pushes');
    await env.DB.prepare('DELETE FROM dtd_records').run();
    await env.DB.prepare('DELETE FROM pushes').run();
    await recordExports(env.DB, [{ mondayItemId: '501', giftDate: '2026-11-28' }], '2026-12-01T00:00:00.000Z');
    const gift = (id: string, over: Record<string, unknown> = {}) => ({
      id, amount: 25, date: '2026-11-28', status: 'Received', giftType: 'Donation', funraiseId: null, salesforceId: null, benevityTransactionId: null,
      anonymous: false, donorItemId: '900', matchedByItemId: null, matchesGiftItemId: null, matchPairing: null, matchStatus: null, sentToDtd: null, updatedAt: '', ...over,
    });
    const items = new Map([['500', gift('500', { funraiseId: 'fr-1' })], ['501', gift('501')]]);
    const writes: string[] = [];
    const monday = {
      findDonationByFunraiseId: async (id: string) => [...items.values()].find((i) => i.funraiseId === id) ?? null,
      findDonationBySalesforceId: async () => null,
      getDonation: async (id: string) => items.get(id) ?? null,
      getPeople: async () => [{ id: '900', email: 'pat@example.org', householdEmail: null, firstName: 'Pat', lastName: 'Example', phone: null }],
      updateDonation: async (id: string) => { writes.push(`donation:${id}`); },
      updatePerson: async (id: string) => { writes.push(`person:${id}`); },
    } as unknown as DtdMondayClient;
    const csv = `${HEADER}\n2026-11-28,25,pat@example.org,Acme,Waiting for Donor,fr-1,,Complete,\n2026-11-28,25,pat@example.org,Acme,Waiting for Donor,monday-501,CSV Import,Complete,\n`;

    const run = async (assetId: string) => {
      await env.DB.prepare("INSERT INTO uploads (asset_id, item_id, status, received_at) VALUES (?, '42', 'queued', 'now')").bind(assetId).run();
      const h = harness({ csv, assetIds: [assetId] });
      let applied: ApplyResult | null = null;
      h.deps.monday = monday;
      h.deps.apply = async (d, r, n) => (applied = await applyRecords(d, r, n));
      await ingestExport(msg({ assetId }), h.deps);
      return { applied: applied as ApplyResult | null, statuses: h.statuses };
    };

    const first = await run('first');
    expect(first.applied).toMatchObject({ rows: 2, written: 2, confirmed: 1 });
    expect(first.statuses).toEqual(['Done']);
    const confirmedAt = (await getExport(env.DB, '501'))!.confirmedAt;
    expect(confirmedAt).toBe(NOW.toISOString());
    writes.length = 0;

    const second = await run('second');
    expect(writes).toEqual([]);
    expect(second.applied).toMatchObject({ rows: 2, written: 0, confirmed: 0, unresolved: 0, ownMismatch: 0 });
    expect(second.statuses).toEqual(['Done']);
    expect((await getExport(env.DB, '501'))!.confirmedAt).toBe(confirmedAt);
  });
});
