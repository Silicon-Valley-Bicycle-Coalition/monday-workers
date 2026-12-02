/** Mirror of a `pushes` row. */
export interface PushRow {
  mondayItemId: string;
  dtdIdentifier: string;
  state: 'sent' | 'failed';
  attempts: number;
  lastError: string | null;
  sentAt: string | null;
}

interface Row {
  monday_item_id: string;
  dtd_identifier: string;
  state: 'sent' | 'failed';
  attempts: number;
  last_error: string | null;
  sent_at: string | null;
}

// DTD error text can echo the donor's email back; the ledger must not keep it.
const EMAIL = /[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+\.[^\s@<>()[\]",;:]+/g;

export async function getPush(db: D1Database, mondayItemId: string): Promise<PushRow | null> {
  const r = await db.prepare('SELECT * FROM pushes WHERE monday_item_id = ?').bind(mondayItemId).first<Row>();
  return r
    ? { mondayItemId: r.monday_item_id, dtdIdentifier: r.dtd_identifier, state: r.state, attempts: r.attempts,
        lastError: r.last_error, sentAt: r.sent_at }
    : null;
}

/**
 * Marks the item sent (clearing any earlier failure) and counts the attempt.
 * @deprecated removed in Task 7 with push.ts
 */
export async function recordPush(db: D1Database, mondayItemId: string, dtdIdentifier: string, sentAtISO: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pushes (monday_item_id, dtd_identifier, state, attempts, last_error, sent_at)
       VALUES (?, ?, 'sent', 1, NULL, ?)
       ON CONFLICT(monday_item_id) DO UPDATE SET dtd_identifier = excluded.dtd_identifier, state = 'sent',
         attempts = pushes.attempts + 1, last_error = NULL, sent_at = excluded.sent_at`,
    )
    .bind(mondayItemId, dtdIdentifier, sentAtISO)
    .run();
}

/**
 * Records a failed attempt; emails in `error` are replaced with `[email]` before storing.
 * @deprecated removed in Task 7 with push.ts
 */
export async function recordPushFailure(db: D1Database, mondayItemId: string, dtdIdentifier: string, error: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO pushes (monday_item_id, dtd_identifier, state, attempts, last_error, sent_at)
       VALUES (?, ?, 'failed', 1, ?, NULL)
       ON CONFLICT(monday_item_id) DO UPDATE SET dtd_identifier = excluded.dtd_identifier, state = 'failed',
         attempts = pushes.attempts + 1, last_error = excluded.last_error`,
    )
    .bind(mondayItemId, dtdIdentifier, error.replace(EMAIL, '[email]'))
    .run();
}

/** A gift included in a manual CSV export, and whether DTD's feed has confirmed it since. */
export interface ExportRow {
  mondayItemId: string;
  firstExportedAt: string;
  lastExportedAt: string;
  confirmedAt: string | null;
  giftDate: string;
}

interface ExportDbRow {
  monday_item_id: string;
  first_exported_at: string;
  last_exported_at: string;
  confirmed_at: string | null;
  gift_date: string;
}

const toExport = (r: ExportDbRow): ExportRow => ({
  mondayItemId: r.monday_item_id, firstExportedAt: r.first_exported_at, lastExportedAt: r.last_exported_at,
  confirmedAt: r.confirmed_at, giftDate: r.gift_date,
});

/** Records gifts in an export: new items get both timestamps, items seen before keep `firstExportedAt`. */
export async function recordExports(
  db: D1Database,
  rows: { mondayItemId: string; giftDate: string }[],
  nowISO: string,
): Promise<void> {
  if (rows.length === 0) return;
  // Export rows carry state='failed', attempts=0 and dtd_identifier='' until Task 7 removes push.ts and the
  // API-era columns lose their meaning; 'failed' keeps push.ts from treating an export as sent.
  const stmt = db.prepare(
    `INSERT INTO pushes (monday_item_id, dtd_identifier, state, attempts, first_exported_at, last_exported_at, gift_date)
     VALUES (?, '', 'failed', 0, ?2, ?2, ?3)
     ON CONFLICT(monday_item_id) DO UPDATE SET last_exported_at = excluded.last_exported_at, gift_date = excluded.gift_date,
       first_exported_at = CASE WHEN pushes.first_exported_at = '' THEN excluded.first_exported_at ELSE pushes.first_exported_at END`,
  );
  await db.batch(rows.map((r) => stmt.bind(r.mondayItemId, nowISO, r.giftDate)));
}

/** Marks an exported item confirmed. True only the first time; false if already confirmed or never exported. */
export async function confirmExport(db: D1Database, mondayItemId: string, nowISO: string): Promise<boolean> {
  const res = await db
    .prepare('UPDATE pushes SET confirmed_at = ? WHERE monday_item_id = ? AND confirmed_at IS NULL')
    .bind(nowISO, mondayItemId)
    .run();
  return res.meta.changes > 0;
}

export async function getExport(db: D1Database, mondayItemId: string): Promise<ExportRow | null> {
  const r = await db.prepare('SELECT * FROM pushes WHERE monday_item_id = ?').bind(mondayItemId).first<ExportDbRow>();
  return r ? toExport(r) : null;
}

/** Exported items DTD hasn't confirmed, with a gift date on or after the floor, oldest gift first. */
export async function unconfirmedSince(db: D1Database, giftDateFloorISO: string): Promise<ExportRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM pushes WHERE confirmed_at IS NULL AND first_exported_at != '' AND gift_date >= ?
       ORDER BY gift_date, monday_item_id`,
    )
    .bind(giftDateFloorISO)
    .all<ExportDbRow>();
  return results.map(toExport);
}
