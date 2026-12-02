import { sha256Hex } from '../crypto/hash';

// The cooldown, window and daily limits count per address and client together, so one client
// (one IP, or one IPv6 /64) that keeps asking for a donor's address uses up only its own share and
// the donor, asking from anywhere else, still gets a sign-in email (2026-11-30 audit).
// maxPerDayPerAddress caps the address across all clients, which bounds the email the donor can
// be sent and, with 5 tries per code, the guesses against their codes.
export interface LoginSendLimits {
  // No second send to one address for one client within this many seconds of the last.
  cooldownSeconds: number;
  windowSeconds: number;
  maxInWindow: number;
  // Rolling 24 hours, per address and client.
  maxPerDay: number;
  // Rolling 24 hours, per address across every client.
  maxPerDayPerAddress: number;
}

export interface LoginAttemptStore {
  // Claims one login-email slot for `email`, asked for by `client` (a rate-limit key, see
  // clientIp.ts), at `now` if every limit still has room, and reports whether it did. A denied
  // call writes nothing, so it can't extend a lockout (issue GL#62).
  tryReserve(email: string, client: string, now: Date, limits: LoginSendLimits): Promise<boolean>;
}

const DAY_MS = 86_400_000;

// Rows are keyed by a SHA-256 of the lowercased address, not the address itself (issue GL#62).
// Unkeyed, so it only keeps addresses out of plain sight in D1 dumps and query results: anyone
// holding the table and a candidate address can still test for it. Rows live
// rateLimit.attemptRetentionHours.
export function emailHash(email: string): Promise<string> {
  return sha256Hex(`login-attempt:${email.toLowerCase()}`);
}

// Hashed like the address, so a D1 read doesn't list who asked from where.
export function clientHash(client: string): Promise<string> {
  return sha256Hex(`login-client:${client}`);
}

export class D1LoginAttemptStore implements LoginAttemptStore {
  constructor(private db: D1Database) {}

  async tryReserve(email: string, client: string, now: Date, limits: LoginSendLimits): Promise<boolean> {
    const nowMs = now.getTime();
    const since = (ms: number) => new Date(nowMs - ms).toISOString();
    // One statement, so the check and the insert are atomic in D1: requests racing in from many
    // IPs can't all read "room left" before any of them records (check-then-insert could).
    const result = await this.db
      .prepare(
        `INSERT INTO login_attempts (email_hash, client_hash, attempted_at)
         SELECT ?1, ?8, ?2
         WHERE NOT EXISTS (SELECT 1 FROM login_attempts WHERE email_hash = ?1 AND client_hash = ?8 AND attempted_at > ?3)
           AND (SELECT COUNT(*) FROM login_attempts WHERE email_hash = ?1 AND client_hash = ?8 AND attempted_at > ?4) < ?5
           AND (SELECT COUNT(*) FROM login_attempts WHERE email_hash = ?1 AND client_hash = ?8 AND attempted_at > ?6) < ?7
           AND (SELECT COUNT(*) FROM login_attempts WHERE email_hash = ?1 AND attempted_at > ?6) < ?9`
      )
      .bind(
        await emailHash(email),
        now.toISOString(),
        since(limits.cooldownSeconds * 1000),
        since(limits.windowSeconds * 1000),
        limits.maxInWindow,
        since(DAY_MS),
        limits.maxPerDay,
        await clientHash(client),
        limits.maxPerDayPerAddress
      )
      .run();
    return result.meta.changes === 1;
  }
}
