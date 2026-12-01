-- One row per stewardship email the Worker has claimed (src/db/stewardshipSends.ts): the
-- never-twice ledger. The primary key is the guarantee: a person gets a stage once per cycle
-- (cycle_key = Member Since for welcomes, Member Until for renewals). state: pending (claimed,
-- send in flight), sent (provider accepted, Monday write-back still owed), failed (send threw;
-- retried until attempts reaches 3), written (Monday write-back confirmed). stage holds the
-- StageKey string. No email address is stored.
CREATE TABLE stewardship_sends (
  item_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  cycle_key TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  written_at TEXT,
  PRIMARY KEY (item_id, stage, cycle_key)
);
CREATE INDEX stewardship_sends_state ON stewardship_sends (state, created_at);
