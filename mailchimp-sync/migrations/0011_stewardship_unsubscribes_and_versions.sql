-- Opt-outs from the stewardship emails' unsubscribe page (src/db/stewardshipUnsubscribes.ts), saved
-- before Monday is touched so none is lost to a hold or a failed write. stage is the StageKey of
-- the email the link came from, NULL when unknown (links sent before this table). applied_at: Member
-- Emails Off ticked on People. logged_at: the timeline entry written. The daily run finishes both.
CREATE TABLE stewardship_unsubscribes (
  item_id TEXT NOT NULL,
  stage TEXT,
  requested_at TEXT NOT NULL,
  applied_at TEXT,
  logged_at TEXT,
  PRIMARY KEY (item_id, requested_at)
);
CREATE INDEX stewardship_unsubscribes_open ON stewardship_unsubscribes (logged_at, applied_at);

-- copy_version: the hash of the email's copy as sent (src/stewardship/copy.ts), shown on the staff
-- preview page, so what a person received can be matched to the copy. renewed_at: the person renewed
-- after this reminder (the run cleared their renewal label).
ALTER TABLE stewardship_sends ADD COLUMN copy_version TEXT;
ALTER TABLE stewardship_sends ADD COLUMN renewed_at TEXT;
