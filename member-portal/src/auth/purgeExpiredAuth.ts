import type { AuthRetentionStore } from '../db/authRetention';
import { errorText } from '../logSafe';

export interface PurgeExpiredAuthDeps {
  store: AuthRetentionStore;
  // config.rateLimit.attemptRetentionHours — validated to exceed the rate-limit window.
  attemptRetentionHours: number;
  now: () => Date;
}

// Rows deleted per table, or null when that table's purge failed (already logged).
export interface PurgeExpiredAuthResult {
  loginAttempts: number | null;
  sessions: number | null;
  magicLinkTokens: number | null;
  codeFailures: number | null;
  verifiedEmails: number | null;
}

// verified_emails rows are kept two years after an address was last verified (decided on the
// 2026-11-25 security review follow-up), not forever.
export const VERIFIED_EMAIL_RETENTION_DAYS = 730;

// Daily retention purge for the auth tables (issue GL#31): login_attempts kept a row per submitted
// email forever, and expired sessions/magic-link tokens were never deleted. Each table is purged
// independently — scheduled() runs this ahead of the letter cron, so a D1 error on one table must
// not skip the rest.
export async function purgeExpiredAuthRows(deps: PurgeExpiredAuthDeps): Promise<PurgeExpiredAuthResult> {
  const now = deps.now();
  const nowISO = now.toISOString();
  const attemptCutoffISO = new Date(now.getTime() - deps.attemptRetentionHours * 3_600_000).toISOString();
  const verifiedCutoffISO = new Date(now.getTime() - VERIFIED_EMAIL_RETENTION_DAYS * 86_400_000).toISOString();

  return {
    loginAttempts: await attempt('login_attempts', () => deps.store.purgeLoginAttemptsBefore(attemptCutoffISO)),
    sessions: await attempt('sessions', () => deps.store.purgeSessionsExpiredBefore(nowISO)),
    magicLinkTokens: await attempt('magic_link_tokens', () => deps.store.purgeMagicLinkTokensExpiredBefore(nowISO)),
    codeFailures: await attempt('code_failures', () => deps.store.purgeCodeFailuresBefore(attemptCutoffISO)),
    verifiedEmails: await attempt('verified_emails', () => deps.store.purgeVerifiedEmailsBefore(verifiedCutoffISO)),
  };
}

async function attempt(table: string, purge: () => Promise<number>): Promise<number | null> {
  try {
    return await purge();
  } catch (err) {
    console.error(`member-portal scheduled: ${table} purge failed: ${errorText(err)}`);
    return null;
  }
}
