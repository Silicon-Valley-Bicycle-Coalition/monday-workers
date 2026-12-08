-- Which Monday item on the member email results board holds a stage's numbers for a month
-- (src/db/emailResults.ts), so the daily run updates the same item instead of making another.
-- month is YYYY-MM. No email address is stored.
CREATE TABLE email_results_items (
  stage TEXT NOT NULL,
  month TEXT NOT NULL,
  item_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (stage, month)
);
