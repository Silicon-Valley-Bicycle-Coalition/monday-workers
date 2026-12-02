-- Weekly manual sync: one row per file the "From DTD" webhook accepted, keyed by Monday's asset id,
-- so a redelivered webhook enqueues a file once and a redelivered queue message does not apply it
-- twice. status: queued (accepted, not yet read), done, needs-review (the file was read; see the
-- note on the DTD Sync item).
CREATE TABLE uploads (
  asset_id    TEXT PRIMARY KEY,
  item_id     TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'queued',
  received_at TEXT NOT NULL
);
