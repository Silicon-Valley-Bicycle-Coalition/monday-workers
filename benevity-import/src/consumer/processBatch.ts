import type { MondayClient } from '../monday/client';
import type { RowStore, DonationRowRecord } from '../db/rows';
import type { DisbursementStore } from '../db/disbursements';
import type { AliasStore } from '../db/aliases';
import type { DropoffStore } from '../db/boxDropoffs';
import { BoxApiError, type BoxClient } from '../box/client';
import type { BenevityImportConfig } from '../types';
import type { ParsedRow } from '../parse/report';
import { resolveOrganization } from '../matching/organizations';
import { isWithheld, resolvePerson } from '../matching/people';
import { BatchLookups } from '../matching/batchLookups';
import { splitRowIntoGifts } from '../mapping/giftSplit';
import { ensureWorklistItem, setWorklistLabel } from '../matching/worklist';
import { errorMessage } from '../util/errorMessage';
import { logDebug, messageDisposition, retryDelaySeconds, type WriteStamp } from '../flags';
import { dryRunConsumerDeps, type BatchSkipContext } from '../writeSwitch';
import { OutageBreaker } from '../monday/outage';
import { ingestUpload, type IngestDeps } from './ingestUpload';
import { processDropoff } from './processDropoff';
import { errorClass } from '../logSafe';

// Two kinds share the write queue: an uploaded report to fetch and parse (GL#74), sent by the upload
// webhook, and a row to write, sent once the report is ingested (or by a staff Retry). The
// optional stamp is the write switch's (src/flags.ts): a message enqueued while writes were `off`
// stays a dry run even if the mode is `on` by the time it is consumed.
export type RowMessage = { transactionId: string } & WriteStamp;
export type UploadMessage = { assetId: string } & WriteStamp;
// A third kind: a report saved into the watched Box folder (the Box drop-off webhook).
export type DropoffMessage = { boxFileId: string; boxVersionId: string } & WriteStamp;
export type BenevityQueueMessage = RowMessage | UploadMessage | DropoffMessage;

function isUploadMessage(body: BenevityQueueMessage): body is UploadMessage {
  return 'assetId' in body;
}

export function isDropoffMessage(body: BenevityQueueMessage): body is DropoffMessage {
  return 'boxFileId' in body;
}

// The delivery id the write switch logs for a message.
function deliveryIdOf(body: BenevityQueueMessage): string {
  if (isUploadMessage(body)) return `asset:${body.assetId}`;
  if (isDropoffMessage(body)) return `box:${body.boxFileId}`;
  return body.transactionId;
}

export interface QueueMessageLike<T> {
  body: T;
  // Cloudflare's Message.attempts (1 on first delivery). Optional so tests can omit it.
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface ProcessBatchDeps extends IngestDeps {
  aliasStore: AliasStore;
  // The Box drop-off's (processDropoff). Absent where Box isn't wired up: a drop-off message
  // then waits on the queue's backoff.
  boxClient?: BoxClient;
  dropoffStore?: DropoffStore;
}

/**
 * The queue() entry point for the write queue: the write switch's per-message decision in front
 * of processBenevityQueueBatch. `write` runs it with the real deps; `dry-run` runs the same code
 * against recording/read-only deps (src/writeSwitch.ts), which then acks; `retry` (`hold`, or a
 * KV read failure) leaves the message on the queue untouched, backing off like any retry.
 */
export async function consumeBenevityBatch(
  messages: QueueMessageLike<BenevityQueueMessage>[],
  deps: ProcessBatchDeps,
  gate: BatchSkipContext
): Promise<void> {
  // One breaker for the whole batch (GL#101): after a Monday outage the rest is deferred unrun.
  const breaker = new OutageBreaker();
  // And one set of read-only lookups, so rows from the same disbursement share them (GL#101).
  const lookups = new BatchLookups();
  for (const message of messages) {
    const ctx = { ...gate, deliveryId: deliveryIdOf(message.body) };
    const disposition = messageDisposition(gate.mode, message.body);
    logDebug(ctx, 'disposition', { disposition, writeStamp: message.body.writeStamp ?? null, attempts: message.attempts ?? null });
    if (disposition === 'retry') {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }
    await processBenevityQueueBatch([message], disposition === 'write' ? deps : dryRunConsumerDeps(deps, ctx), breaker, lookups);
  }
}

export async function processBenevityQueueBatch(
  messages: QueueMessageLike<BenevityQueueMessage>[],
  deps: ProcessBatchDeps,
  breaker: OutageBreaker = new OutageBreaker(),
  lookups: BatchLookups = new BatchLookups()
): Promise<void> {
  for (const message of messages) {
    // Monday is down or rate-limiting (GL#101): retry with backoff without calling it, rather than
    // spend the transport's in-process attempts again on every remaining message.
    if (breaker.open) {
      breaker.defer(message);
      continue;
    }
    if (isDropoffMessage(message.body)) {
      await processDropoffMessage(message.body, message, deps, breaker);
      continue;
    }
    if (isUploadMessage(message.body)) {
      await processUpload(message.body.assetId, message, deps, breaker);
      continue;
    }
    const { transactionId } = message.body;
    try {
      await processOne(transactionId, deps, lookups);
      message.ack();
    } catch (err) {
      const errMsg = errorMessage(err);
      const outage = breaker.trip(err);
      console.error(`benevity consumer: failed to process "${transactionId}": ${errorClass(err)}${outage ? ' — Monday unavailable, deferring the rest of the batch' : ''}`);
      // Left at 'ingested' (its only possible pre-write status here) so the queue's own
      // retry+DLQ handles it (once retries run out, src/consumer/deadLetters.ts puts it on the
      // worklist) — this is an unexpected/transient failure, not a business
      // decision, so it must not read as 'needs-review' on the board. Recording it is
      // bookkeeping: a D1 error here must not take the retry decision down with it (the throw
      // would fail the whole batch and retry every message in it immediately).
      try {
        await deps.rowStore.updateStatus(transactionId, 'ingested', { error: errMsg });
      } catch (recordErr) {
        console.error(`benevity consumer: could not record failure for "${transactionId}": ${errorClass(recordErr)}`);
      }
      if (outage) breaker.defer(message);
      else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

async function processUpload(assetId: string, message: QueueMessageLike<BenevityQueueMessage>, deps: ProcessBatchDeps, breaker: OutageBreaker): Promise<void> {
  try {
    await ingestUpload(assetId, deps);
    message.ack();
  } catch (err) {
    // ingestUpload has already marked the upload 'error' if it got as far as recording it; the
    // retry resumes the same asset from its first unfinished block.
    const outage = breaker.trip(err);
    console.error(`benevity consumer: failed to ingest asset "${assetId}": ${errorClass(err)}${outage ? ' — Monday unavailable, deferring the rest of the batch' : ''}`);
    if (outage) breaker.defer(message);
    else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

// A Box drop-off (processDropoff). Permanent failures are handled inside it (a Review item, then
// `error`), so a throw here is worth a retry: a Monday outage defers the rest of the batch as for
// uploads, and anything else (Box 429/5xx, a timeout, D1) backs off, raised to Box's Retry-After.
async function processDropoffMessage(
  body: DropoffMessage,
  message: QueueMessageLike<BenevityQueueMessage>,
  deps: ProcessBatchDeps,
  breaker: OutageBreaker
): Promise<void> {
  const { boxClient, dropoffStore } = deps;
  if (boxClient === undefined || dropoffStore === undefined) {
    console.error(`benevity consumer: Box drop-off not wired up; retrying Box file "${body.boxFileId}"`);
    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    return;
  }
  try {
    await processDropoff(body, { ...deps, boxClient, dropoffStore });
    message.ack();
  } catch (err) {
    const outage = breaker.trip(err);
    console.error(`benevity consumer: failed to process Box file "${body.boxFileId}": ${errorClass(err)}${outage ? ' — Monday unavailable, deferring the rest of the batch' : ''}`);
    if (outage) breaker.defer(message);
    else message.retry({ delaySeconds: retryDelaySeconds(message.attempts, err instanceof BoxApiError ? (err.retryAfterSeconds ?? undefined) : undefined) });
  }
}

async function processOne(transactionId: string, deps: ProcessBatchDeps, lookups: BatchLookups): Promise<void> {
  const row = await deps.rowStore.getRow(transactionId);
  if (row === null) {
    throw new Error(`benevity consumer: no row for transaction id "${transactionId}"`);
  }
  // Only an 'ingested' row has work left. 'written' is done; 'needs-review' is waiting on staff
  // (a Retry on its worklist item moves it back to 'ingested' before re-enqueueing it); 'skipped'
  // belongs to a disbursement the cutoff excluded, and stays that way unless staff Retry that
  // disbursement's notice (GL#40). A message for any of those is a redelivery or a stale duplicate.
  if (row.status !== 'ingested') return;

  const parsed = JSON.parse(row.rawRow) as ParsedRow;

  if (parsed.currency !== 'USD') {
    await worklistAndMarkReview(deps, row, parsed, `currency "${parsed.currency}" is not USD`);
    return;
  }
  if (parsed.totalDonationToBeAcknowledged < 0 || parsed.matchAmount < 0) {
    await worklistAndMarkReview(deps, row, parsed, 'row has a negative amount');
    return;
  }

  const orgResult = await lookups.get(`organization:${parsed.company}`, () =>
    resolveOrganization(deps.mondayClient, deps.aliasStore, deps.config, parsed.company)
  );
  if (orgResult.status === 'unresolved') {
    await worklistAndMarkReview(deps, row, parsed, orgResult.reason);
    return;
  }

  const personResult = await resolvePerson(
    deps.mondayClient,
    deps.config,
    {
      company: parsed.company,
      donorFirstName: parsed.donorFirstName,
      donorLastName: parsed.donorLastName,
      email: parsed.email,
    },
    orgResult.organizationItemId,
    lookups
  );
  if (personResult.status === 'unresolved') {
    await worklistAndMarkReview(deps, row, parsed, personResult.reason);
    return;
  }
  const personItemId = personResult.status === 'resolved' ? personResult.personItemId : null;

  // A miss throws inside the load, so it isn't remembered: the next row reads D1 again.
  const disbursement = await lookups.get(`disbursement:${row.disbursementId}`, async () => {
    const found = await deps.disbursementStore.getDisbursement(row.disbursementId);
    if (found === null) {
      throw new Error(`benevity consumer: no disbursement ${row.disbursementId} for transaction "${transactionId}"`);
    }
    return found;
  });

  const gifts = splitRowIntoGifts(
    {
      row: parsed,
      disbursementPeriodEnding: disbursement.periodEnding,
      organizationItemId: orgResult.organizationItemId,
      personItemId,
    },
    deps.config
  );

  const donationsBoardId = deps.config.monday.boards.donations;
  if (donationsBoardId === null) {
    throw new Error('config: monday.boards.donations is not configured');
  }
  const txnIdColumn = deps.config.benevityImport.donationsColumns.transactionId;

  let employeeItemId: string | undefined;
  let matchItemId: string | undefined;

  for (const gift of gifts) {
    const existing = await deps.mondayClient.findItemsByColumnValue(donationsBoardId, txnIdColumn, gift.transactionId);
    let itemId: string;
    if (existing.length > 0) {
      itemId = existing[0]!.id; // guarded by existing.length > 0 above
      await deps.mondayClient.changeColumnValues(donationsBoardId, itemId, gift.columnValues);
    } else {
      const { paymentMethod } = deps.config.benevityImport;
      const created = await deps.mondayClient.createItem(donationsBoardId, gift.itemName, {
        ...gift.columnValues,
        ...(paymentMethod ? { [paymentMethod.column]: paymentMethod.label } : {}),
      });
      itemId = created.id;
    }
    if (gift.transactionId === transactionId) {
      employeeItemId = itemId;
    } else {
      matchItemId = itemId;
    }
  }

  // A row replayed from the worklist (GL#34): close the loop for staff. Before the D1 write, so a
  // failure here retries the (idempotent) row rather than leaving the item showing Queued.
  if (row.worklistItemId !== null) {
    await setWorklistLabel(deps.mondayClient, deps.config, row.worklistItemId, 'done');
  }

  await deps.rowStore.updateStatus(transactionId, 'written', {
    ...(employeeItemId ? { mondayEmployeeItemId: employeeItemId } : {}),
    ...(matchItemId ? { mondayMatchItemId: matchItemId } : {}),
    writtenAt: deps.now(),
  });
}

async function worklistAndMarkReview(
  deps: ProcessBatchDeps,
  row: DonationRowRecord,
  parsed: ParsedRow,
  reason: string
): Promise<void> {
  // ensureWorklistItem reuses the item this row already has, or finds one an earlier attempt
  // posted before its D1 write was lost, so a retry never posts a second one (GL#34). Its id is
  // recorded in the same write that marks the row needs-review.
  const worklistItemId = await ensureWorklistItem(
    deps.mondayClient,
    deps.config,
    {
      key: row.transactionId,
      reason,
      // A withheld name is "Not shared by donor"; leave it out so the item falls back to the company.
      name: [parsed.donorFirstName, parsed.donorLastName].filter((part) => !isWithheld(part)).join(' '),
      email: parsed.email,
      company: parsed.company,
      amount: parsed.totalDonationToBeAcknowledged + parsed.matchAmount,
      date: parsed.donationDate,
    },
    row.worklistItemId
  );
  await deps.rowStore.updateStatus(row.transactionId, 'needs-review', { error: reason, worklistItemId });
}
