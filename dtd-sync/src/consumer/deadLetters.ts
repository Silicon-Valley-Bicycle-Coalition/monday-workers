import type { ExportMessage, QueueMessageLike } from './ingestExport';

/**
 * The dead-letter queue's consumer: a no-op that logs. An export that failed every retry (about
 * four days of backoff) needs a person: its item on the DTD Sync board still reads Waiting for export,
 * and the fix is to drop the file again once the cause is gone, which is a new asset. Nothing is
 * written here, in any write mode, so the queue drains and the line below is the record.
 */
export function logDeadLetters(messages: readonly QueueMessageLike<ExportMessage>[]): void {
  for (const message of messages) {
    const { assetId, itemId } = (message.body ?? {}) as Partial<ExportMessage>;
    console.error(`dtd-sync dlq: export asset ${typeof assetId === 'string' ? assetId : '(unknown)'} on item ${typeof itemId === 'string' ? itemId : '(unknown)'} failed on every retry; upload the file again on the DTD Sync board once the cause is fixed`);
    message.ack();
  }
}
