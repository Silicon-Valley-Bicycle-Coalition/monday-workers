// The export consumer: reads the file staff dropped in a DTD Sync item's "From DTD" column, applies
// it (jobs/applyRecords.ts) and reports on the item. Modelled on benevity-import's consumer. The
// file's text is read with a byte cap and never logged: it holds donor names and email addresses.
import type { DtdSyncConfig } from '../config';
import { finishUpload, getUploadStatus } from '../db/uploads';
import { messageDisposition, recordingProxy, retryDelaySeconds, type SkipContext } from '../flags';
import type { ApplyDeps, ApplyResult } from '../jobs/applyRecords';
import type { DtdDonation } from '../dtd/types';
import { STATUS, WEEKLY_ITEM_PREFIX } from '../jobs/weekly';
import { parseDtdExport } from '../manual/exportCsv';
import { redactText } from '../logSafe';
import type { DtdMondayClient } from '../monday/client';
import { OutageBreaker } from '../monday/outage';
import type { SyncBoardClient } from '../monday/syncBoard';
import { dryRunBoard, dryRunDb, dryRunMonday } from '../writeSwitch';

/** What the upload webhook enqueues. `dropped` stamps a message enqueued while writes were `off`. */
export interface ExportMessage {
  itemId: string;
  assetId: string;
  dropped?: true;
}

/** A DTD Donations export is a few hundred KB; anything near this is not one. */
export const MAX_EXPORT_BYTES = 10 * 1024 * 1024;

/** FLAGS key holding the ISO time a file was last read and applied (Done, or Needs review for row problems only), on any item but a backfill; the watchdog reads it. */
export const WEEKLY_DONE_KEY = 'dtd-sync:weekly-done';

/**
 * A history load, not a weekly file: it never counts as the week's run. The runbook names it
 * "DTD backfill"; any item with "backfill" in its name counts, whatever its case.
 */
export function isBackfillItem(name: string): boolean {
  return /backfill/i.test(name);
}

/** Thrown once a response passes MAX_EXPORT_BYTES. A plain error is retried; this one is final. */
export class ExportTooLargeError extends Error {}

/**
 * A response body as text, never holding more than MAX_EXPORT_BYTES of it. Content-Length is only a
 * fast path: a body without one is counted as it streams and cancelled the moment it passes the cap.
 */
async function readExportText(response: Response): Promise<string> {
  const declared = Number(response.headers.get('Content-Length'));
  if (declared > MAX_EXPORT_BYTES) {
    await response.body?.cancel();
    throw new ExportTooLargeError(`Content-Length ${declared}`);
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_EXPORT_BYTES) {
      await reader.cancel();
      throw new ExportTooLargeError(`over ${MAX_EXPORT_BYTES} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export const EXPORT_FETCH_TIMEOUT_MS = 60_000;

/** Downloads an asset's public URL, capped in size and time. Any failure but ExportTooLargeError retries. */
export async function fetchExportCsv(url: string, fetchImpl: typeof fetch = fetch, timeoutMs: number = EXPORT_FETCH_TIMEOUT_MS): Promise<string> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`DTD export fetch: HTTP ${response.status}`);
    }
    return await readExportText(response);
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(`DTD export fetch: timed out after ${timeoutMs} ms`);
    }
    throw err;
  }
}

export interface IngestDeps {
  board: SyncBoardClient;
  monday: DtdMondayClient;
  db: D1Database;
  config: DtdSyncConfig;
  /** FLAGS, for the heartbeat. */
  flags: { put(key: string, value: string): Promise<void> };
  fetchCsv: (url: string) => Promise<string>;
  /** applyRecords; a seam so tests need no Monday harness. */
  apply: (deps: ApplyDeps, records: DtdDonation[], now: Date) => Promise<ApplyResult>;
  now: () => Date;
}

/** How many failing gift ids the note lists before it says "and N more". */
const MAX_LISTED_IDS = 25;

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function listIds(ids: string[]): string {
  const shown = ids.slice(0, MAX_LISTED_IDS).map((id) => `monday-${id}`).join(', ');
  return ids.length > MAX_LISTED_IDS ? `${shown} and ${ids.length - MAX_LISTED_IDS} more` : shown;
}

/** The note staff read: counts only, never a donor, an email or a row. */
function summary(result: ApplyResult, malformedRows: number): string {
  const lines = [
    `${plural(result.rows, 'gift', 'gifts')} in the file. ${result.written} updated in Monday, ${result.unchanged} unchanged, ${result.confirmed} confirmed as received by DTD.`,
  ];
  if (result.unresolved > 0) lines.push(`${result.unresolved} not matched to a gift yet; they are kept and tried again with the next file.`);
  if (result.notOnPeople > 0) lines.push(`${result.notOnPeople} on gifts whose donor is not on People, so DTD's match could not be checked against a person. Add the donor to People; the next file picks them up.`);
  if (result.ownMismatch > 0) lines.push(`${result.ownMismatch} failed the ownership check: the identifier points at a gift whose donor email or amount does not agree. They were not applied. Check them in DTD. Donations item ids: ${listIds(result.ownMismatchIds)}.`);
  if (malformedRows > 0) lines.push(`${plural(malformedRows, 'row', 'rows')} had fewer cells than the header and ${malformedRows === 1 ? 'was' : 'were'} skipped.`);
  return lines.join(' ');
}

/**
 * `applied`: the file was read and applied, so a weekly item counts as this week's run even when
 * row-level problems leave it Needs review. A file nothing was applied from is not a heartbeat.
 */
async function finish(message: ExportMessage, deps: IngestDeps, outcome: 'done' | 'needs-review', note: string, itemName: string, applied = false): Promise<void> {
  const { board, db, flags } = deps;
  await board.setStatus(message.itemId, outcome === 'done' ? STATUS.done : STATUS.review);
  // Any applied file but a backfill is the heartbeat: on the weekly item, or on an item the board's
  // upload form made. The watchdog reads it to tell a missed week from a quiet one.
  if (applied && !isBackfillItem(itemName)) await flags.put(WEEKLY_DONE_KEY, deps.now().toISOString());
  // The note comes after the steps that are likelier to fail, and before the ledger row that stops
  // a redelivery, so a retry repeats it only if finishing the ledger itself fails.
  await board.postUpdate(message.itemId, note);
  await finishUpload(db, message.assetId, outcome);
}

/**
 * Applies one uploaded export. A throw leaves the message to the queue's backoff; a file that can
 * never be applied (too large, a missing column, a quote left open, gone from Monday) is reported
 * on the item as Needs review and returns, since a retry would only fail the same way.
 */
export async function ingestExport(message: ExportMessage, deps: IngestDeps): Promise<void> {
  const { board, config } = deps;
  const known = await getUploadStatus(deps.db, message.assetId);
  if (known === 'done' || known === 'needs-review') return; // a redelivery of a file already handled

  // The webhook's JWT does not sign its body, so the asset id and item are checked against Monday.
  const context = await board.getUploadContext(message.itemId, config.dtdSyncBoard.fromDtd);
  if (context === null || context.boardId !== String(config.dtdSyncBoard.boardId)) {
    // Not an item on the DTD Sync board: there is nothing of ours to report on, so only log.
    console.error(`dtd-sync: export asset ${message.assetId} refused: item ${message.itemId} is not on the DTD Sync board`);
    return;
  }
  const review = (note: string) => finish(message, deps, 'needs-review', `${note} Nothing was applied.`, context.name);
  if (!context.assetIds.includes(message.assetId)) {
    return review('The file the webhook named is not in the From DTD column of this item.');
  }

  const asset = await board.getAsset(message.assetId);
  if (asset === null) return review('The file is no longer on the board, so it could not be read. Upload it again.');

  let text: string;
  try {
    text = await deps.fetchCsv(asset.publicUrl);
  } catch (err) {
    if (!(err instanceof ExportTooLargeError)) throw err; // a failed fetch is worth a retry
    return review('The file is over 10 MB, far larger than a DTD export. Check it is the Donations export.');
  }

  const parsed = parseDtdExport(text, config.exportColumns);
  if (parsed.missingHeaders.length > 0) {
    return review(`The file has no ${parsed.missingHeaders.map((h) => `"${h}"`).join(', ')} column. Export the full Donations list from DTD and upload it again.`);
  }
  if (parsed.unterminatedQuote) {
    return review('The file ends inside a quoted cell, so the rows after it may have been swallowed. Export it again from DTD and upload the new file.');
  }

  const result = await deps.apply({ monday: deps.monday, db: deps.db, config }, parsed.records, deps.now());
  console.log(`dtd-sync: export applied, ${result.rows} rows, ${result.written} written, ${result.unresolved} unresolved, ${result.notOnPeople} not on People, ${result.ownMismatch} ownership mismatches, ${parsed.malformedRows} malformed`);
  const clean = parsed.malformedRows === 0 && result.ownMismatch === 0;
  await finish(message, deps, clean ? 'done' : 'needs-review', summary(result, parsed.malformedRows), context.name, true);
  if (clean && !context.name.startsWith(WEEKLY_ITEM_PREFIX) && !isBackfillItem(context.name)) {
    await closeWaitingWeeklyItems(board, context.name);
  }
}

/**
 * A clean file sent through the upload form lands on an item of its own, so the weekly items still
 * waiting for a file (this week's, and any missed week's: a 90-day export covers them) are closed
 * with a note naming that item. Tidying only: a failure is logged and the upload stays Done.
 */
async function closeWaitingWeeklyItems(board: SyncBoardClient, uploadItemName: string): Promise<void> {
  try {
    for (const item of await board.itemsWithStatus(STATUS.waiting, WEEKLY_ITEM_PREFIX)) {
      await board.setStatus(item.id, STATUS.done);
      await board.postUpdate(item.id, `The file for this week came in through the upload form, on the item "${uploadItemName}". Its note has the counts.`);
    }
  } catch (err) {
    console.error(`dtd-sync: closing the waiting weekly items failed ${err instanceof Error ? redactText(err.message).slice(0, 200) : 'unknown error'}`);
  }
}

export interface QueueMessageLike<T> {
  body: T;
  /** Cloudflare's Message.attempts (1 on first delivery). */
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** `off` (or a message stamped dropped): reads run, every write is logged instead of made. */
function dryRunDeps(deps: IngestDeps, ctx: SkipContext): IngestDeps {
  return {
    ...deps,
    board: dryRunBoard(deps.board, ctx),
    monday: dryRunMonday(deps.monday, ctx),
    db: dryRunDb(deps.db, ctx),
    flags: recordingProxy(deps.flags, 'FLAGS', { put: async () => undefined }, ctx),
  };
}

/**
 * The queue() entry point for the export queue: the write switch's decision per message in front
 * of ingestExport. `hold` or `unknown` retries without reading anything; `off` or a dropped stamp
 * runs against dry-run deps and acks. One OutageBreaker serves the batch: once Monday is down or
 * rate-limiting, the remaining messages are retried with backoff without calling it.
 */
export async function consumeExportBatch(
  messages: QueueMessageLike<ExportMessage>[],
  deps: IngestDeps,
  gate: Omit<SkipContext, 'deliveryId'>,
): Promise<void> {
  const breaker = new OutageBreaker();
  for (const message of messages) {
    const ctx: SkipContext = { ...gate, deliveryId: `asset:${message.body.assetId}` };
    const disposition = messageDisposition(gate.mode, message.body.dropped ? { writeStamp: 'dropped' } : {});
    if (disposition === 'retry') {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }
    if (breaker.open) {
      breaker.defer(message);
      continue;
    }
    try {
      await ingestExport(message.body, disposition === 'write' ? deps : dryRunDeps(deps, ctx));
      message.ack();
    } catch (err) {
      const outage = breaker.trip(err);
      console.error(`dtd-sync: export asset ${message.body.assetId} failed ${err instanceof Error ? redactText(err.message) : 'unknown error'}${outage ? '; Monday unavailable, deferring the rest of the batch' : ''}`);
      if (outage) breaker.defer(message);
      else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

