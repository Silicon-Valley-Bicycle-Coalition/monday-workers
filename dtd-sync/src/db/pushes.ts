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

/** Exported items DTD hasn't confirmed whose gift date is in [fromISO, toISO). */
export async function unconfirmedBetween(db: D1Database, fromISO: string, toISO: string): Promise<ExportRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM pushes WHERE confirmed_at IS NULL AND first_exported_at != '' AND gift_date >= ? AND gift_date < ?
       ORDER BY gift_date, monday_item_id`,
    )
    .bind(fromISO, toISO)
    .all<ExportDbRow>();
  return results.map(toExport);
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
