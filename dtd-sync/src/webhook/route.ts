// POST /webhooks/monday/dtd-export: Monday's "column changed" webhook on the DTD Sync board's From
// DTD file column. Registered through monday-auth's Staff sync app, so every delivery carries a JWT
// (src/mondayJwt.ts; MONDAY_WEBHOOK_JWT_REQUIRED is "true"). The route only records and enqueues
// each new file; the consumer (consumer/ingestExport.ts) reads and applies it.
import { Hono } from 'hono';
import type { DtdSyncConfig } from '../config';
import { forgetUpload, getUploadStatus, recordUpload } from '../db/uploads';
import type { ExportMessage } from '../consumer/ingestExport';
import { logSkip, stampFor, type SkipContext } from '../flags';
import { redactText } from '../logSafe';
import { checkMondayWebhookJwt, type MondayJwtPolicy } from '../mondayJwt';
import { secretFingerprint } from '../secretFingerprint';

export interface AppDeps {
  db: D1Database;
  config: DtdSyncConfig;
  queue: { sendBatch(messages: { body: ExportMessage }[]): Promise<unknown> };
  /** The write switch's mode and log level, read once per accepted request, after the JWT check. */
  gate: () => Promise<SkipContext>;
  jwtPolicy: MondayJwtPolicy;
  now: () => string;
}

function isChallenge(body: unknown): body is { challenge: string } {
  return typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).challenge === 'string';
}

interface ExportEvent { itemId: string; boardId: string; columnId: string; assetIds: string[] }

// A change on a file column: { event: { pulseId, boardId, columnId, value: { files: [{ assetId }] } } }.
function exportEvent(body: unknown): ExportEvent | null {
  const e = (body as { event?: Record<string, unknown> } | null)?.event;
  if (typeof e !== 'object' || e === null) return null;
  const { pulseId, boardId, columnId, value } = e;
  if ((typeof pulseId !== 'number' && typeof pulseId !== 'string') || (typeof boardId !== 'number' && typeof boardId !== 'string') || typeof columnId !== 'string') return null;
  const files = typeof value === 'object' && value !== null ? (value as { files?: unknown }).files : undefined;
  const assetIds = Array.isArray(files)
    ? files
        .map((f) => (typeof f === 'object' && f !== null ? (f as { assetId?: unknown }).assetId : undefined))
        .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
        .map(String)
    : [];
  return { itemId: String(pulseId), boardId: String(boardId), columnId, assetIds };
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true }));

  app.post('/webhooks/monday/dtd-export', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: 'invalid JSON body' }, 400);
    }
    // The subscribe handshake: an echo with no side effect, answered before anything else.
    if (isChallenge(body)) return c.json(body, 200);

    const jwt = await checkMondayWebhookJwt(c.req.header('Authorization'), c.req.url, deps.jwtPolicy);
    if (!jwt.accept) {
      // The fingerprint says which Signing Secret the Worker holds (src/secretFingerprint.ts);
      // it shows nothing usable about the secret itself.
      const fp = await secretFingerprint(deps.jwtPolicy.signingSecret);
      console.error(`dtd-sync webhook: rejected delivery: JWT ${jwt.reason} (signing secret fingerprint ${fp})`);
      return c.json({ ok: false }, 401);
    }
    if (!jwt.verified && jwt.note === 'missing') {
      console.warn('dtd-sync webhook: delivery carried no Authorization JWT; accepted because MONDAY_WEBHOOK_JWT_REQUIRED is not true');
    }

    const gate = await deps.gate();
    const board = deps.config.dtdSyncBoard;
    const event = exportEvent(body);
    if (event === null || board.boardId === 0 || event.boardId !== String(board.boardId) || event.columnId !== board.fromDtd || event.assetIds.length === 0) {
      return c.json({ ok: true, ignored: true }, 200);
    }

    // One message per file not seen before. Under `hold` or `unknown` the file is recorded and
    // enqueued as under `on`: the consumer holds the message and retries it with backoff, so a long
    // hold loses nothing. Under `off` nothing is recorded (the consumer only dry-runs it), so the
    // same file is accepted again once writes are `on`.
    const live = gate.mode !== 'off';
    const stamp = stampFor(gate.mode);
    const fresh: string[] = [];
    try {
      for (const assetId of event.assetIds) {
        const isNew = live
          ? await recordUpload(deps.db, assetId, event.itemId, deps.now())
          : (await getUploadStatus(deps.db, assetId)) === null;
        if (isNew) fresh.push(assetId);
      }
      if (!live && fresh.length > 0) logSkip({ ...gate, deliveryId: `item:${event.itemId}` }, 'D1', 'recordUpload', [fresh.length]);
      if (fresh.length > 0) {
        await deps.queue.sendBatch(fresh.map((assetId) => ({ body: { itemId: event.itemId, assetId, ...(stamp.writeStamp ? { dropped: true as const } : {}) } })));
      }
    } catch (err) {
      console.error(`dtd-sync webhook: failed to enqueue item ${event.itemId}: ${err instanceof Error ? redactText(err.message) : 'unknown error'}`);
      // Forget what was recorded so Monday's redelivery enqueues it; a failed forget is only logged.
      if (live) await Promise.all(fresh.map((id) => forgetUpload(deps.db, id).catch(() => undefined)));
      return c.json({ ok: false }, 500);
    }
    return c.json({ ok: true, enqueued: fresh.length }, 200);
  });

  return app;
}
