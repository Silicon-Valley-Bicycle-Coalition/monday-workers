-- Education Tracker rows whose CRM Event the Worker filled in (src/tracker/link.ts). A row here
-- with a blank link was unlinked by a person, and is never linked again. Monday item ids only.
CREATE TABLE tracker_links (
  tracker_item_id TEXT PRIMARY KEY,
  event_item_id TEXT NOT NULL,
  linked_at TEXT NOT NULL
);
