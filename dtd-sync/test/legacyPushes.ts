// Rows the retired DTD API push left in `pushes` (migration 0001 shape). Nothing writes them any
// more; tests seed them to prove the export ledger and prompt guards still read them.
export async function seedLegacyPush(db: D1Database, mondayItemId: string, state: 'sent' | 'failed', sentAt: string | null = null): Promise<void> {
  await db
    .prepare('INSERT INTO pushes (monday_item_id, dtd_identifier, state, attempts, last_error, sent_at) VALUES (?, ?, ?, 1, NULL, ?)')
    .bind(mondayItemId, `monday-${mondayItemId}`, state, state === 'sent' ? sentAt : null)
    .run();
}
