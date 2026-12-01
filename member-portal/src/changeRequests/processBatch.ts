import type { ChangeRequestRow, ChangeRequestStore } from '../db/changeRequests';
import type { MondayClient } from '../monday/client';
import type { Config } from '../types';
import { FIELD_LABELS, MAX_NEW_VALUE_LENGTH, PREF_VALUES, type ChangeQueueMessage } from './submitChangeRequest';
import { retryDelaySeconds, type QueueMessageLike } from '../queueRetry';
import { logDebug, messageDisposition } from '../flags';
import { dryRunChangeDeps, type BatchSkipContext } from '../writeSwitch';
import { errorText } from '../logSafe';
import { applyEmployerAnswer } from './applyEmployer';
import { applyPreference, type EmailPreferenceSink } from './applyPreference';
import { isPrefField } from './submitChangeRequest';

export interface ProcessChangeBatchDeps {
  store: ChangeRequestStore;
  monday: MondayClient;
  config: Config;
  // mailchimp-sync's PreferenceSync (the writer's MAILCHIMP_PREFS binding); required only for an
  // email preference.
  emailPreferences?: EmailPreferenceSink;
}

// The queue entry point (index.ts): the write switch's mode, read once for the batch, decides per
// message whether it writes (`on`, unstamped — including messages enqueued before the switch
// existed), dry-runs against recording proxies (`off`, or stamped dropped), or waits on the queue
// (`hold`, `unknown`). A dry run leaves the row 'queued': nothing re-enqueues queued rows on its
// own (the purge keeps them, and only the donor re-submitting the same change re-sends one).
export async function consumeChangeQueueBatch(
  messages: QueueMessageLike<ChangeQueueMessage>[],
  deps: ProcessChangeBatchDeps,
  gate: BatchSkipContext
): Promise<void> {
  for (const message of messages) {
    if (!hasValidShape(message.body)) {
      rejectMalformed(message);
      continue;
    }
    const disposition = messageDisposition(gate.mode, message.body);
    if (disposition === 'retry') {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    } else if (disposition === 'write') {
      await handleMessage(message, deps);
    } else {
      const ctx = { ...gate, deliveryId: `change-request:${message.body.requestId}` };
      logDebug(ctx, 'message', message.body);
      await handleMessage(message, dryRunChangeDeps(deps, ctx));
    }
  }
}

// Every message live — the `write` path above, and the tests that predate the switch.
export async function processChangeQueueBatch(
  messages: QueueMessageLike<ChangeQueueMessage>[],
  deps: ProcessChangeBatchDeps
): Promise<void> {
  for (const message of messages) {
    if (!hasValidShape(message.body)) {
      rejectMalformed(message);
      continue;
    }
    await handleMessage(message, deps);
  }
}

// The queue body is all this consumer trusts before it reads D1, so it must be a positive integer
// id. Anything else can never succeed: log it (no body contents — it is untrusted) and retry
// rather than ack, so it exhausts its retries into the dead-letter queue instead of vanishing.
function hasValidShape(body: unknown): body is ChangeQueueMessage {
  if (typeof body !== 'object' || body === null) return false;
  const id = (body as { requestId?: unknown }).requestId;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

function rejectMalformed(message: QueueMessageLike<ChangeQueueMessage>): void {
  console.error('member-portal consumer: malformed change-request message (requestId is not a positive integer); retrying, so it reaches the dead-letter queue after max_retries');
  message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
}

async function handleMessage(message: QueueMessageLike<ChangeQueueMessage>, deps: ProcessChangeBatchDeps): Promise<void> {
  try {
    await processOne(message.body.requestId, deps);
    message.ack();
  } catch (err) {
    console.error(
      `member-portal consumer: failed to process change request ${message.body.requestId}: ${errorText(err)}`
    );
    message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
  }
}

async function processOne(requestId: number, deps: ProcessChangeBatchDeps): Promise<void> {
  const row = await deps.store.getRequest(requestId);
  if (row === null) {
    // A queued message with no row is a bug worth surfacing — let retries exhaust into the DLQ
    // rather than acking it into silence.
    throw new Error(`no change_requests row for id ${requestId}`);
  }
  if (row.status === 'written') {
    return; // redelivery after a crash between write and ack — nothing to do
  }
  // The reader validated this row before writing it, but the reader/writer split exists so that a
  // compromised reader can do no more than the writer allows: check it again here.
  const invalid = invalidRowReason(row);
  if (invalid !== null) {
    throw new Error(`change request ${requestId} failed the writer's checks (${invalid}); not written`);
  }

  const boardId = deps.config.changeRequests.boardId;
  if (boardId === null) {
    throw new Error('config: changeRequests.boardId is not configured');
  }

  const fieldLabel = FIELD_LABELS[row.field];
  // The D1 id in the name makes it unique per request (AUTOINCREMENT never reuses an id), so the
  // lookup below can tell "my earlier create landed" from "another request for the same donor".
  const itemName = `${fieldLabel} change — ${row.donorName} (#${row.id})`;

  // A create that failed ambiguously (5xx, timeout — AmbiguousWriteError) may have committed on
  // Monday's side while this row stayed unwritten; the retry must adopt that item, not create a
  // second one for staff to deduplicate by hand.
  const existingItemId = await deps.monday.findChangeRequestItem({ boardId, itemName });
  if (existingItemId !== null) {
    console.log(
      `member-portal consumer: change request ${row.id} already on Monday as item ${existingItemId}; adopting it`
    );
    await deps.store.markWritten(row.id, new Date().toISOString());
    return;
  }

  // An employer answer or a communication preference is applied before it's logged; the log item
  // is the last write, so finding it above means the whole request is done. Contact details are
  // logged for staff to apply by hand.
  const logged =
    row.field === 'employer'
      ? await applyEmployerAnswer(row, deps)
      : isPrefField(row.field)
        ? await applyPreference(row, deps)
        : { fieldLabel, newValue: row.newValue };

  await deps.monday.createChangeRequestItem({
    boardId,
    columns: deps.config.changeRequests.columns,
    itemName,
    donorItemId: row.donorItemId,
    fieldLabel: logged.fieldLabel,
    oldValue: row.oldValue,
    newValue: logged.newValue,
    // Use the row's own submission time, not "now" — this consumer may be processing a retry
    // or a DLQ replay well after the donor actually submitted (see Finding 2).
    submittedAtISO: row.createdAt,
  });
  await deps.store.markWritten(row.id, new Date().toISOString());
}

// Item names on the Donors board are far shorter; this only bounds what a forged row can carry.
const MAX_DONOR_NAME_LENGTH = 255;
// oldValue is read from Monday by the reader (an address can run long), so it gets a looser cap.
const MAX_OLD_VALUE_LENGTH = 2000;

// Returns why a D1 row is not one the reader could have written, or null when it passes. The
// reason names the check only, never the row's contents.
export function invalidRowReason(row: ChangeRequestRow): string | null {
  if (!Object.prototype.hasOwnProperty.call(FIELD_LABELS, row.field)) return 'unknown field';
  if (typeof row.donorItemId !== 'string' || !/^\d{1,20}$/.test(row.donorItemId)) return 'donorItemId is not a Monday item id';
  if (typeof row.donorName !== 'string' || row.donorName.length > MAX_DONOR_NAME_LENGTH) return 'donorName too long';
  if (typeof row.oldValue !== 'string' || row.oldValue.length > MAX_OLD_VALUE_LENGTH) return 'oldValue too long';
  if (typeof row.newValue !== 'string') return 'newValue missing';
  const newValue = row.newValue;
  if (newValue.length === 0 || newValue !== newValue.trim() || newValue.length > MAX_NEW_VALUE_LENGTH) return 'newValue empty, untrimmed or too long';
  if (isPrefField(row.field) && newValue !== PREF_VALUES[row.field].on && newValue !== PREF_VALUES[row.field].off) return 'unknown preference value';
  return null;
}
