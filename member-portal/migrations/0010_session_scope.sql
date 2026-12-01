-- What a session may reach. 'full' is a sign-in (code or emailed link). 'email' is opened by the
-- unsubscribe link in a stewardship email (GET/POST /email-settings): it can see and change one
-- person's email settings and nothing else, because that link never expires and is in every email.
-- link_stage is the slug of the email the link came in (its `e`), for the opt-out's timeline entry;
-- NULL for full sessions.
--
-- Apply to both D1 databases before merging the code that reads it (same reason as 0007 and 0008:
-- the deploy-sandbox job never applies migrations, and getSession selects these columns).
ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full';
ALTER TABLE sessions ADD COLUMN link_stage TEXT;
