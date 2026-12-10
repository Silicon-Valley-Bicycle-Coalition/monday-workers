-- Benevity reports dropped in the watched Box folder. One row per (file, version): Box redelivers
-- webhooks and a re-uploaded file gets a new version id, so the pair is what makes a delivery
-- idempotent. `status` and the Monday/Box ids let the queue consumer resume step by step after a
-- retry; `workbooks` is a JSON array of {disbursementId, outcome} per block.
CREATE TABLE box_dropoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  box_file_id TEXT NOT NULL,
  box_version_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'received',
  monday_item_id TEXT,
  monday_asset_id TEXT,
  workbooks TEXT NOT NULL DEFAULT '[]',
  received_at TEXT NOT NULL,
  reason TEXT
);
CREATE UNIQUE INDEX idx_box_dropoffs_file_version ON box_dropoffs (box_file_id, box_version_id);
