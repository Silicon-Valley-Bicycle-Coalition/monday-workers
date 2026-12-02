// The files the "From DTD" webhook accepted, one row per Monday asset id (migration 0006).
export type UploadStatus = 'queued' | 'done' | 'needs-review';

/** Records a newly accepted file. False when the asset was already recorded (a redelivered webhook). */
export async function recordUpload(db: D1Database, assetId: string, itemId: string, receivedAt: string): Promise<boolean> {
  const out = await db
    .prepare('INSERT INTO uploads (asset_id, item_id, status, received_at) VALUES (?, ?, ?, ?) ON CONFLICT(asset_id) DO NOTHING')
    .bind(assetId, itemId, 'queued', receivedAt)
    .run();
  return (out.meta?.changes ?? 0) > 0;
}

export async function getUploadStatus(db: D1Database, assetId: string): Promise<UploadStatus | null> {
  const row = await db.prepare('SELECT status FROM uploads WHERE asset_id = ?').bind(assetId).first<{ status: UploadStatus }>();
  return row?.status ?? null;
}

export async function finishUpload(db: D1Database, assetId: string, status: 'done' | 'needs-review'): Promise<void> {
  await db.prepare('UPDATE uploads SET status = ? WHERE asset_id = ?').bind(status, assetId).run();
}

/** Drops a record whose queue send failed, so the webhook's redelivery enqueues the file. */
export async function forgetUpload(db: D1Database, assetId: string): Promise<void> {
  await db.prepare("DELETE FROM uploads WHERE asset_id = ? AND status = 'queued'").bind(assetId).run();
}
