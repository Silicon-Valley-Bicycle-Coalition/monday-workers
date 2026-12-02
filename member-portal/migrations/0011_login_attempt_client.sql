-- Sign-in email limits per client as well as per address (2026-11-30 audit). login_attempts gains
-- client_hash, a SHA-256 of the requesting client's rate-limit key (its IPv4 address, or its IPv6
-- /64), so one client can use up only its own share of an address's sign-in emails. The address
-- keeps an overall daily ceiling (rateLimit.emailDailyMaxPerAddress). Rows written before this
-- migration have no client_hash: they count toward the address ceiling only.
--
-- Apply to both D1 databases before merging the code that reads it (same reason as 0007-0010: the
-- deploy-sandbox job never applies migrations). The column is nullable, so the running build is
-- unaffected.
ALTER TABLE login_attempts ADD COLUMN client_hash TEXT;
CREATE INDEX idx_login_attempts_email_client_time ON login_attempts (email_hash, client_hash, attempted_at);
