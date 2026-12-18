-- Per-guest send guard: one row per BP Check-ins item this Worker has texted, or is texting right
-- now. A check-in with a row is never texted again, however many webhooks arrive for its event.
-- claimed_at is epoch milliseconds. A failed send deletes its own claim, so staff can retry.
CREATE TABLE texts (
  checkin_id INTEGER PRIMARY KEY,
  event_id INTEGER NOT NULL,
  claimed_at INTEGER NOT NULL
);
