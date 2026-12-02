-- Sign-in limits per client as well as per address (2026-11-30 audit). login_attempts gains
-- client_hash, a SHA-256 of the requesting client's rate-limit key (its IPv4 address, or its IPv6
-- /64), so one client can use up only its own share of an address's sign-in emails. The address
-- keeps an overall daily ceiling (rateLimit.emailDailyMaxPerAddress). Rows written before this
-- migration have no client_hash: they count toward the address ceiling only. code_failures gains
-- the same column, so wrong sign-in codes are capped per address and client
-- (rateLimit.codeFailuresPerClientDaily) under a per-address ceiling
-- (rateLimit.codeFailuresPerAddressDaily).
--
-- Apply to both D1 databases before merging the code that reads it (same reason as 0007-0010: the
-- deploy-sandbox job never applies migrations). The column is nullable, so the running build is
-- unaffected.
ALTER TABLE login_attempts ADD COLUMN client_hash TEXT;
CREATE INDEX idx_login_attempts_email_client_time ON login_attempts (email_hash, client_hash, attempted_at);
ALTER TABLE code_failures ADD COLUMN client_hash TEXT;
CREATE INDEX idx_code_failures_email_client_time ON code_failures (email_hash, client_hash, failed_at);
