-- Manual weekly CSV sync: `pushes` now records what each export contained and whether DTD's
-- later feed confirmed it. The API-era columns (dtd_identifier, state, attempts, last_error,
-- sent_at) stay; D1 can't drop columns cheaply and push.ts still reads them until it is removed.
ALTER TABLE pushes ADD COLUMN first_exported_at TEXT NOT NULL DEFAULT '';
ALTER TABLE pushes ADD COLUMN last_exported_at TEXT NOT NULL DEFAULT '';
ALTER TABLE pushes ADD COLUMN confirmed_at TEXT;
ALTER TABLE pushes ADD COLUMN gift_date TEXT NOT NULL DEFAULT '';

-- A gift the API registered with DTD is already confirmed by definition.
UPDATE pushes SET first_exported_at = sent_at, last_exported_at = sent_at, confirmed_at = sent_at
  WHERE state = 'sent' AND sent_at IS NOT NULL;

-- unconfirmedSince: WHERE confirmed_at IS NULL AND gift_date >= ? ORDER BY gift_date.
CREATE INDEX idx_pushes_confirmed_gift_date ON pushes (confirmed_at, gift_date);
