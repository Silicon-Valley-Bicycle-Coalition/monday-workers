-- Event update emails can be sent more than once per event (Update 1, Update 2, ...), each reaching
-- each person at most once, so the ledger's key gains the round. Every other kind is round 0, and the
-- rows already here become round 0. SQLite can't change a primary key in place, so the table is
-- rebuilt. Ids and statuses only, as before. Design: docs/superpowers/specs/2026-12-10-event-update-emails-design.md
CREATE TABLE class_email_recipients_new (
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  round INTEGER NOT NULL DEFAULT 0,
  registration_item_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'claimed',
  claimed_at TEXT NOT NULL,
  resolved_at TEXT,
  PRIMARY KEY (event_id, kind, round, registration_item_id)
);

INSERT INTO class_email_recipients_new (event_id, kind, round, registration_item_id, status, claimed_at, resolved_at)
  SELECT event_id, kind, 0, registration_item_id, status, claimed_at, resolved_at FROM class_email_recipients;

DROP TABLE class_email_recipients;

ALTER TABLE class_email_recipients_new RENAME TO class_email_recipients;
