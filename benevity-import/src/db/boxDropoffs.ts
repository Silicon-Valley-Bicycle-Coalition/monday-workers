export type DropoffStatus = 'received' | 'ignored' | 'attached' | 'filed' | 'done' | 'kept' | 'error';

export interface DropoffRow {
  id: number;
  boxFileId: string;
  boxVersionId: string;
  status: DropoffStatus;
  mondayItemId: string | null;
  mondayAssetId: string | null;
  // JSON WorkbookEntry[] (src/consumer/processDropoff.ts): {blockIndex, disbursementId, outcome}, outcome
  // 'pending' until filed, then 'written'|'exists'; or 'repeat'|'pre-cutoff'|'header-error' from the start.
  workbooks: string;
  receivedAt: string;
  reason: string | null;
}

export type DropoffPatch = Partial<Pick<DropoffRow, 'status' | 'mondayItemId' | 'mondayAssetId' | 'workbooks' | 'reason'>>;

export interface DropoffStore {
  record(boxFileId: string, boxVersionId: string, receivedAt: string): Promise<{ row: DropoffRow; created: boolean }>;
  get(boxFileId: string, boxVersionId: string): Promise<DropoffRow | null>;
  update(id: number, patch: DropoffPatch): Promise<void>;
  // Whether a drop-off other than `excludeId` recorded this disbursement as still to be filed
  // ('pending': one that failed after its ingest ran) and no drop-off has filed it since
  // ('written'/'exists'). A re-save of that report must still file it, though D1 `disbursements`
  // already knows the disbursement; once one has, the stale 'pending' must not file it twice.
  hasUnfiledDisbursement(disbursementId: string, excludeId: number): Promise<boolean>;
}

interface D1DropoffRecord {
  id: number;
  box_file_id: string;
  box_version_id: string;
  status: DropoffStatus;
  monday_item_id: string | null;
  monday_asset_id: string | null;
  workbooks: string;
  received_at: string;
  reason: string | null;
}

const COLUMNS = `id, box_file_id, box_version_id, status, monday_item_id, monday_asset_id, workbooks, received_at, reason`;

function toDropoffRow(record: D1DropoffRecord): DropoffRow {
  return {
    id: record.id,
    boxFileId: record.box_file_id,
    boxVersionId: record.box_version_id,
    status: record.status,
    mondayItemId: record.monday_item_id,
    mondayAssetId: record.monday_asset_id,
    workbooks: record.workbooks,
    receivedAt: record.received_at,
    reason: record.reason,
  };
}

// Patch key -> column. Keys come from this map, never from the caller, so the SET clause is
// built only from known column names.
const PATCH_COLUMNS = {
  status: 'status',
  mondayItemId: 'monday_item_id',
  mondayAssetId: 'monday_asset_id',
  workbooks: 'workbooks',
  reason: 'reason',
} as const;

export class D1DropoffStore implements DropoffStore {
  constructor(private db: D1Database) {}

  async record(boxFileId: string, boxVersionId: string, receivedAt: string): Promise<{ row: DropoffRow; created: boolean }> {
    const inserted = await this.db
      .prepare(
        `INSERT INTO box_dropoffs (box_file_id, box_version_id, received_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT DO NOTHING
         RETURNING ${COLUMNS}`
      )
      .bind(boxFileId, boxVersionId, receivedAt)
      .first<D1DropoffRecord>();
    if (inserted !== null) return { row: toDropoffRow(inserted), created: true };

    // Lost the race, or a redelivery: hand back the row that won.
    const existing = await this.get(boxFileId, boxVersionId);
    if (existing === null) {
      throw new Error(`db: box_dropoffs insert conflicted but no row found for file "${boxFileId}" version "${boxVersionId}"`);
    }
    return { row: existing, created: false };
  }

  async get(boxFileId: string, boxVersionId: string): Promise<DropoffRow | null> {
    const record = await this.db
      .prepare(`SELECT ${COLUMNS} FROM box_dropoffs WHERE box_file_id = ?1 AND box_version_id = ?2`)
      .bind(boxFileId, boxVersionId)
      .first<D1DropoffRecord>();
    return record === null ? null : toDropoffRow(record);
  }

  async hasUnfiledDisbursement(disbursementId: string, excludeId: number): Promise<boolean> {
    const hit = await this.db
      .prepare(
        `SELECT 1 AS hit FROM box_dropoffs, json_each(box_dropoffs.workbooks) AS wb
         WHERE box_dropoffs.id != ?2
           AND json_extract(wb.value, '$.disbursementId') = ?1
           AND json_extract(wb.value, '$.outcome') = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM box_dropoffs AS filed, json_each(filed.workbooks) AS fw
             WHERE json_extract(fw.value, '$.disbursementId') = ?1
               AND json_extract(fw.value, '$.outcome') IN ('written', 'exists')
           )
         LIMIT 1`
      )
      .bind(disbursementId, excludeId)
      .first<{ hit: number }>();
    return hit !== null;
  }

  async update(id: number, patch: DropoffPatch): Promise<void> {
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const key of Object.keys(PATCH_COLUMNS) as (keyof typeof PATCH_COLUMNS)[]) {
      if (patch[key] === undefined) continue;
      values.push(patch[key]);
      sets.push(`${PATCH_COLUMNS[key]} = ?${values.length + 1}`);
    }
    if (sets.length === 0) return;
    await this.db
      .prepare(`UPDATE box_dropoffs SET ${sets.join(', ')} WHERE id = ?1`)
      .bind(id, ...values)
      .run();
  }
}
