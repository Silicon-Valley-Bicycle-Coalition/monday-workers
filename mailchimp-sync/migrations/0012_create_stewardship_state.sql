-- Small key/value state for the stewardship run (src/db/stewardshipState.ts). One row today:
-- key 'last_good_day', value the last SVBC-time day (YYYY-MM-DD) whose stewardship run finished
-- cleanly. Only runStewardship advances it, and never backwards, so a run after a pause can
-- catch up on the days since. No email address is stored. IF NOT EXISTS: the sandbox D1 applied
-- this table under the name 0011_create_stewardship_state.sql before main took 0011.
CREATE TABLE IF NOT EXISTS stewardship_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
