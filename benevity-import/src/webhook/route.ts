import { Hono, type Context } from 'hono';
import type { MondayClient } from '../monday/client';
import type { UploadStore } from '../db/uploads';
import type { DisbursementStore } from '../db/disbursements';
import type { RowStore } from '../db/rows';
import type { BenevityImportConfig } from '../types';
import { isChallenge, validateRetryEvent, validateUploadEvent } from './validate';
import { annotateWorklistItem, setWorklistLabel } from '../matching/worklist';
import { errorMessage } from '../util/errorMessage';
import type { BenevityQueueMessage } from '../consumer/processBatch';
import type { DropoffStore } from '../db/boxDropoffs';
import { verifyBoxSignature, type BoxWebhookKeys } from '../box/signature';
import { sendInBatches, type BatchSender } from '../util/sendBatch';
import { logSkip, stampFor } from '../flags';
import { checkMondayWebhookJwt, type MondayJwtPolicy } from '../mondayJwt';
import type { BatchSkipContext } from '../writeSwitch';

// Queue producer surface the routes need. Messages are sent with sendBatch (chunked to Queues' 100
// messages / 256 KB per call, see util/sendBatch.ts) rather than one send() per message, so a
// block Retry doesn't spend one subrequest per row inside the webhook request.
export type QueueLike = BatchSender<BenevityQueueMessage>;

// Shared-secret check for the Monday webhook URLs. Fails closed when the secret is unset or
// empty (an empty `?secret=` must never match), and compares SHA-256 digests of both sides with a
// non-short-circuiting loop so the response time doesn't leak how much of a guess was right.
// Same shape as funraise-sync's secretsMatch (no shared package between Workers).
export async function secretsMatch(presented: string | undefined, expected: string | undefined): Promise<boolean> {
  if (presented === undefined || expected === undefined || expected === '') return false;
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(presented)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ]);
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export interface AppDeps {
  mondayClient: MondayClient;
  uploadStore: UploadStore;
  disbursementStore: DisbursementStore;
  rowStore: RowStore;
  // Box drop-off (design: 2026-12-10-benevity-box-dropoff-design.md): one row per Box file version.
  dropoffStore: DropoffStore;
  // The Box webhook's two signing keys (BOX_WEBHOOK_PRIMARY_KEY / _SECONDARY_KEY). Fails closed
  // when neither is set.
  boxWebhookKeys: BoxWebhookKeys;
  config: BenevityImportConfig;
  queue: QueueLike;
  // The write switch's mode and log level (flags.ts), read once per accepted request. The
  // challenge echo is answered before it; `hold`/`unknown` then answer 503 before any store or
  // Monday call, and under `off` the upload route stamps what it enqueues `dropped`.
  gate: () => Promise<BatchSkipContext>;
  // Shared secret required as `?secret=...` on the registered Monday webhook URL
  // (`cf workers secrets update BENEVITY_WEBHOOK_SECRET --worker <name>`). Fails closed when unset.
  webhookSecret: string | undefined;
  // Second factor: a webhook created by an app (through monday-auth's Staff sync app) carries
  // `Authorization: <JWT>` signed with the app's Signing Secret; one created with a personal token
  // carries none. See src/mondayJwt.ts for the rollout policy. Absent = the URL secret alone
  // decides, as before.
  jwtPolicy?: MondayJwtPolicy;
  now: () => string;
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true }));

  app.post('/webhooks/monday/benevity-upload', async (c) => {
    const body = await readMondayWebhook(c, deps);
    if (body instanceof Response) return body;

    const gate = await deps.gate();
    if (gate.mode !== 'on' && gate.mode !== 'off') return writesHeld(c);

    let event;
    try {
      event = validateUploadEvent(body);
    } catch (err) {
      console.error(`benevity webhook: rejected delivery: ${errorMessage(err)}`);
      return c.json({ ok: false, error: errorMessage(err) }, 200);
    }

    if (event.columnId !== deps.config.benevityImport.uploadsBoard.fileColumn) {
      // The webhook subscription should already be scoped to this one column at setup time —
      // this is a defensive double-check, not the primary filter (see the note on
      // ValidatedUploadEvent.columnId in webhook/validate.ts).
      return c.json({ ok: true, ignored: true }, 200);
    }

    // The payload is only as trustworthy as the URL secret (GL#106): don't ingest any asset id it
    // names. The event must come from the Uploads board, and every asset must really be in that
    // item's file column there. Monday is asked, so a forged payload can't vouch for itself.
    const uploadsBoardId = deps.config.monday.boards.benevityUploads;
    if (uploadsBoardId === null || event.boardId !== String(uploadsBoardId)) {
      console.error(`benevity webhook: refused item "${event.itemId}": event is not from the Uploads board`);
      return c.json({ ok: true, ignored: true }, 200);
    }
    let attached;
    try {
      attached = await deps.mondayClient.fetchItemAssets(event.itemId, event.columnId);
    } catch (err) {
      console.error(`benevity webhook: failed to verify item "${event.itemId}": ${errorMessage(err)}`);
      return c.json({ ok: false }, 500); // Monday redelivers
    }
    if (attached === null || attached.boardId !== String(uploadsBoardId)) {
      console.error(`benevity webhook: refused item "${event.itemId}": not an item on the Uploads board`);
      return c.json({ ok: true, ignored: true }, 200);
    }
    const onItem = new Set(attached.assetIds);
    const assetIds = event.assetIds.filter((id) => onItem.has(id));
    if (assetIds.length !== event.assetIds.length) {
      console.error(`benevity webhook: item "${event.itemId}": ignored ${event.assetIds.length - assetIds.length} asset id(s) not in its file column`);
    }

    // Record and enqueue; the consumer fetches, parses and ingests the file (GL#74), so a large
    // report costs this request a few D1 calls and one queue send, never a parse or a row loop.
    // Recording the upload here is what lets a redelivery of a fully ingested asset stop at once.
    const stamp = stampFor(gate.mode);
    const messages: BenevityQueueMessage[] = [];
    try {
      for (const assetId of assetIds) {
        const existing = await deps.uploadStore.getUploadByAssetId(assetId);
        if (existing?.status === 'parsed') continue; // a redelivery of a fully ingested asset
        // Anything else is (re-)enqueued: a new upload, one whose earlier send never went
        // through, or one at 'error' or stuck at 'parsing'. A duplicate message is harmless —
        // the consumer runs one at a time and the second finds the upload 'parsed', or resumes.
        if (existing === null) await deps.uploadStore.createUpload(assetId, deps.now());
        messages.push({ assetId, ...stamp });
      }
      await sendInBatches(deps.queue, messages);
    } catch (err) {
      console.error(`benevity webhook: failed to record item "${event.itemId}"'s upload: ${errorMessage(err)}`);
      return c.json({ ok: false }, 500); // Monday redelivers; recording and enqueueing are safe to repeat
    }

    return c.json({ ok: true }, 200);
  });

  // Replay (GL#34): staff set a worklist item's Retry status column to the configured `retry`
  // label once they've fixed what it reported (created the Organization, attached the Person,
  // checked the block's totals, ...). A Monday webhook on that column lands here. The Worker
  // moves the row — or, for a block-level item, every row of that disbursement — from
  // 'needs-review' back to 'ingested', enqueues it, and sets the item to `queued`; the consumer
  // later sets `done` or, if it still can't resolve the row, `needsReview` with the new reason.
  // Idempotent: a repeated Retry re-sends only rows still pending, and the consumer ignores a
  // message for a row that has since been written or re-reviewed.
  app.post('/webhooks/monday/benevity-retry', async (c) => {
    const body = await readMondayWebhook(c, deps);
    if (body instanceof Response) return body;

    const gate = await deps.gate();
    if (gate.mode !== 'on' && gate.mode !== 'off') return writesHeld(c);

    const retry = deps.config.benevityImport.uploadsBoard.retry;
    if (!retry) {
      return c.json({ ok: true, ignored: true }, 200);
    }

    let event;
    try {
      event = validateRetryEvent(body);
    } catch (err) {
      console.error(`benevity retry webhook: rejected delivery: ${errorMessage(err)}`);
      return c.json({ ok: false, error: errorMessage(err) }, 200);
    }
    // Only a change *to* Retry on the Retry column. Every other label — including the Worker's
    // own Queued/Done/Needs review writes, which fire this same webhook — is ignored.
    if (event.columnId !== retry.column || event.label !== retry.labels.retry) {
      return c.json({ ok: true, ignored: true }, 200);
    }

    if (gate.mode === 'off') {
      // A replay is all writes (worklist labels, requeues, queue sends), so there is nothing to
      // dry-run: say so and leave the item at Retry for when writes are on.
      logSkip({ ...gate, deliveryId: `item:${event.itemId}` }, 'benevity-retry', 'replayWorklistItem', { itemId: event.itemId });
      return c.json({ ok: true, skipped: true }, 200);
    }

    // The payload is only as trustworthy as the URL secret: a forged delivery naming a real
    // worklist item would release rows held for review (a totals mismatch, the Salesforce cutoff).
    // Ask Monday whether the item is on the Uploads board and its Retry column really says Retry.
    const uploadsBoardId = deps.config.monday.boards.benevityUploads;
    let current;
    try {
      current = await deps.mondayClient.fetchItemStatus(event.itemId, retry.column);
    } catch (err) {
      console.error(`benevity retry webhook: failed to verify worklist item "${event.itemId}": ${errorMessage(err)}`);
      return c.json({ ok: false }, 500); // Monday redelivers
    }
    if (uploadsBoardId === null || current === null || current.boardId !== String(uploadsBoardId)) {
      console.error(`benevity retry webhook: refused item "${event.itemId}": not an item on the Uploads board`);
      return c.json({ ok: true, ignored: true }, 200);
    }
    if (current.label !== retry.labels.retry) {
      // Also what a stale redelivery looks like once the item has moved on to Queued or Done.
      console.error(`benevity retry webhook: refused item "${event.itemId}": its Retry column is not at Retry`);
      return c.json({ ok: true, ignored: true }, 200);
    }

    let result: ReplayResult;
    try {
      result = await replayWorklistItem(event.itemId, deps);
    } catch (err) {
      console.error(`benevity retry webhook: failed to replay worklist item "${event.itemId}": ${errorMessage(err)}`);
      return c.json({ ok: false }, 500); // Monday redelivers; the replay is safe to repeat
    }
    console.log(`benevity retry webhook: worklist item "${event.itemId}": ${result.outcome}, ${result.enqueued} row(s) enqueued`);
    return c.json({ ok: true, ...result }, 200);
  });

  // Box drop-off: a file saved into the watched Box folder fires FILE.UPLOADED here. The signed
  // payload only names the file; the consumer re-reads it from Box (it never trusts the payload's
  // name or folder beyond this cheap filter). Anything signed but out of scope answers 200 so Box
  // doesn't retry it; a failure while recording answers 500 so it does.
  app.post('/webhooks/box/benevity-dropoff', async (c) => {
    const raw = await c.req.text();
    const signed = await verifyBoxSignature(
      raw,
      {
        timestamp: c.req.header('box-delivery-timestamp'),
        primary: c.req.header('box-signature-primary'),
        secondary: c.req.header('box-signature-secondary'),
      },
      deps.boxWebhookKeys,
      new Date()
    );
    if (!signed) return c.json({ ok: false }, 401);

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.json({ ok: false, error: 'invalid JSON body' }, 400);
    }

    const box = deps.config.box;
    if (box === null) return c.json({ ok: true, ignored: true }, 200); // not set up in this environment
    const file = boxUploadedFile(body);
    if (file === null || file.parentId !== box.folderId || !file.name.toLowerCase().endsWith('.csv')) {
      return c.json({ ok: true, ignored: true }, 200);
    }

    // Unlike the Monday routes, a hold (or a KV read failure) doesn't 503 here: Box redelivers only
    // for a limited window, so a long hold would lose the drop-off. Recording and enqueueing write
    // nothing outside D1, so the drop-off is accepted unstamped and the consumer holds it until
    // writes are back on. `off` stamps it dropped, a dry run.
    const gate = await deps.gate();
    const stamp = stampFor(gate.mode);
    try {
      const { row } = await deps.dropoffStore.record(file.id, file.versionId, deps.now());
      // A redelivery of a finished drop-off does nothing. `error` already put a Review item up;
      // the fix is re-saving the file, which is a new Box version. Anything still in flight
      // (received/attached/filed) is re-enqueued: the consumer resumes it, and a duplicate is harmless.
      if (row.status === 'done' || row.status === 'ignored' || row.status === 'kept' || row.status === 'error') {
        return c.json({ ok: true, duplicate: true }, 200);
      }
      await sendInBatches(deps.queue, [{ boxFileId: file.id, boxVersionId: file.versionId, ...stamp }]);
    } catch (err) {
      console.error(`benevity box webhook: failed to record file "${file.id}": ${errorMessage(err)}`);
      return c.json({ ok: false }, 500); // Box redelivers; recording and enqueueing are safe to repeat
    }
    return c.json({ ok: true }, 200);
  });

  return app;
}

interface BoxUploadedFile {
  id: string;
  versionId: string;
  parentId: string;
  name: string;
}

// The fields of a FILE.UPLOADED payload the route needs, or null for any other shape.
function boxUploadedFile(body: unknown): BoxUploadedFile | null {
  if (typeof body !== 'object' || body === null) return null;
  const { trigger, source } = body as { trigger?: unknown; source?: unknown };
  if (trigger !== 'FILE.UPLOADED' || typeof source !== 'object' || source === null) return null;
  const s = source as { id?: unknown; name?: unknown; type?: unknown; file_version?: { id?: unknown } | null; parent?: { id?: unknown } | null };
  if (s.type !== 'file' || typeof s.name !== 'string') return null;
  const id = s.id;
  const versionId = s.file_version?.id;
  const parentId = s.parent?.id;
  if (typeof id !== 'string' || typeof versionId !== 'string' || typeof parentId !== 'string') return null;
  return { id, versionId, parentId, name: s.name };
}

// Under `hold` (or a KV read failure) the webhook is not accepted: 503 makes Monday redeliver
// once writes are back on, rather than the delivery being absorbed with nothing done.
function writesHeld(c: Context): Response {
  return c.json({ ok: false, error: 'writes are on hold' }, 503);
}

// Shared front half of every Monday webhook route: shared-secret check (fails closed when
// unset), JSON parse, the subscribe handshake, and the app JWT when one is configured. Returns the parsed body, or the Response to
// send instead.
async function readMondayWebhook(c: Context, deps: AppDeps): Promise<unknown> {
  if (!(await secretsMatch(c.req.query('secret'), deps.webhookSecret))) {
    return c.json({ ok: false }, 401);
  }
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: 'invalid JSON body' }, 200);
  }
  if (isChallenge(body)) {
    return c.json(body, 200);
  }
  // After the handshake: the echo has no side effect and the URL secret already gated it.
  const jwt = await checkMondayWebhookJwt(c.req.header('Authorization'), c.req.url, deps.jwtPolicy ?? {});
  if (!jwt.accept) {
    console.error(`benevity webhook: rejected delivery: JWT ${jwt.reason}`);
    return c.json({ ok: false }, 401);
  }
  if (!jwt.verified && jwt.note === 'missing') {
    console.warn('benevity webhook: delivery carried no Authorization JWT; accepted on the URL secret alone (MONDAY_WEBHOOK_JWT_REQUIRED is not true). Re-register the subscription with the Staff sync app token.');
  }
  return body;
}

interface ReplayResult {
  outcome: 'row' | 'block' | 'row already written' | 'row skipped' | 'row purged' | 'nothing to retry' | 'unknown item';
  enqueued: number;
  purged?: number;
}

const UNKNOWN_ITEM_REASON =
  "Can't retry this item: the Worker has no record linking it to a Benevity row — it was created before " +
  'Retry support was added (#34), or by hand. Enter the gift by hand on the Donations board from the ' +
  "report (re-uploading won't re-import a row the Worker has already seen), or ask engineering to re-queue it.";

function purgedReason(count: number, retentionDays: number, ofBlock: boolean): string {
  const which = ofBlock ? `${count} row(s) in this block` : 'this row';
  return (
    `Can't retry ${which}: the Worker deletes a row's Benevity details ${retentionDays} days after import ` +
    `(unresolvedRowRetentionDays), so there is nothing left to re-run. Enter the gift by hand on the ` +
    `Donations board from the original report — re-uploading the report won't re-import a row the Worker has already seen.`
  );
}

async function replayWorklistItem(itemId: string, deps: AppDeps): Promise<ReplayResult> {
  let outcome: ReplayResult['outcome'];
  let transactionIds: string[];
  const retentionDays = deps.config.benevityImport.unresolvedRowRetentionDays;

  const row = await deps.rowStore.getRowByWorklistItemId(itemId);
  if (row !== null) {
    if (row.status === 'written' || row.status === 'skipped') {
      // Nothing to redo. Say so on the board rather than leaving the item at Retry.
      await setWorklistLabel(deps.mondayClient, deps.config, itemId, 'done');
      return { outcome: row.status === 'written' ? 'row already written' : 'row skipped', enqueued: 0 };
    }
    const { requeued, purged } = await deps.rowStore.requeueRow(row.transactionId);
    if (purged > 0) {
      await annotateWorklistItem(deps.mondayClient, deps.config, itemId, purgedReason(1, retentionDays, false));
      return { outcome: 'row purged', enqueued: 0, purged };
    }
    outcome = 'row';
    transactionIds = requeued;
  } else {
    const disbursement = await deps.disbursementStore.getByWorklistItemId(itemId);
    if (disbursement === null) {
      // No D1 record links this item to a row or block: it was posted before worklist item ids
      // were recorded (migration 0003), or made by hand. Say so on the item rather than leaving
      // it sitting at Retry.
      await annotateWorklistItem(deps.mondayClient, deps.config, itemId, UNKNOWN_ITEM_REASON);
      return { outcome: 'unknown item', enqueued: 0 };
    }
    // Staff have checked the block (e.g. its totals mismatch was a Benevity rounding quirk), or
    // confirmed that a disbursement the cutoff skipped was never keyed into Salesforce (GL#40):
    // release every row the block held back. A header-error block parsed no rows, so this is
    // empty for it — the fix there is a corrected upload, not a Retry.
    const { requeued, purged } = await deps.rowStore.requeueDisbursementRows(disbursement.id);
    if (requeued.length === 0) {
      await annotateWorklistItem(
        deps.mondayClient,
        deps.config,
        itemId,
        purged > 0
          ? purgedReason(purged, retentionDays, true)
          : "Nothing to retry: this block has no held-back rows (its header didn't parse, or every row has " +
              'since been written). If the file was wrong, fix it and upload it as a new file.'
      );
      return { outcome: purged > 0 ? 'row purged' : 'nothing to retry', enqueued: 0, purged };
    }
    if (purged > 0) {
      // Release what can be released; say on the item which rows can't be.
      await annotateWorklistItem(deps.mondayClient, deps.config, itemId, purgedReason(purged, retentionDays, true));
    }
    outcome = 'block';
    transactionIds = requeued;
  }

  // Queued goes on BEFORE the enqueue: once a message is sent the consumer may finish and write
  // Done/Needs review at any moment, and that final label must never be overwritten by Queued.
  await setWorklistLabel(deps.mondayClient, deps.config, itemId, 'queued');
  await sendInBatches(
    deps.queue,
    transactionIds.map((transactionId) => ({ transactionId }))
  );
  return { outcome, enqueued: transactionIds.length };
}
