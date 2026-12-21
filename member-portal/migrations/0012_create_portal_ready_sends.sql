-- "Your Portal is ready" email (Volunteer's Journey plan PR 5): one row per People item that the
-- daily run has emailed, or tried to. The primary key makes the email once per person, ever.
-- status: 'sending' (claimed; an email may have gone out, so it is never sent again
-- automatically), 'sent', or 'skipped' (no usable address, or the person opted out of email).
CREATE TABLE portal_ready_sends (
  person_item_id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
