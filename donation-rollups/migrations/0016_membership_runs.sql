-- Membership on any date (plan "Membership on any date: monday plan", Dec 15 2026): every
-- membership period ("run") of every owner, not just the latest one People keeps. Written by
-- the same recompute that writes People's membership columns, all of one owner's runs at once;
-- read by svbc-member-list to answer "who was a member on date D".
--
-- One row per run. start_date/end_date are ISO dates, inclusive; end_date NULL = Lifetime.
-- The first run's start and the last run's end are merged with the People board the same way
-- Member Since and Member Until are (Since only earlier, Until only later, Tier never down), so
-- the last row always agrees with People.
-- removed_at: set when a later recompute no longer derives this run (a late gift joined two runs
-- or moved a start). Kept, not deleted, so the Membership Terms board item can be archived.
CREATE TABLE membership_runs (
  owner_item_id TEXT NOT NULL,
  owner_board_id TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT,                     -- NULL = Lifetime
  kind TEXT NOT NULL,                -- 'new' | 'lapsedRenewal' | 'lifetime'
  activities INTEGER NOT NULL,       -- gifts, migrated terms and check-ins in the run
  term_item_id TEXT,                 -- Membership Terms board item; NULL = not mirrored yet
  mirrored_hash TEXT,                -- hash of what the board item last got; NULL = write it
  updated_at TEXT NOT NULL,
  removed_at TEXT,                   -- NULL = current
  PRIMARY KEY (owner_item_id, start_date)
);
CREATE INDEX idx_membership_runs_dates ON membership_runs (start_date, end_date) WHERE removed_at IS NULL;
