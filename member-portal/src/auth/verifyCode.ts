import type { MagicLinkTokenStore } from '../db/tokens';
import type { CodeFailureStore } from '../db/codeFailures';
import { sha256Hex } from '../crypto/hash';
import { secretsMatch } from '../crypto/secretsMatch';
import { errorText } from '../logSafe';
import { clientHash } from '../db/loginAttempts';
import { startSession, type StartSessionDeps } from './session';

// Tries one request's code may take, right or wrong.
export const MAX_CODE_ATTEMPTS = 5;

// Not hex, so it never equals a code hash.
const NO_CODE = 'no-code';

export interface VerifyCodeDeps extends StartSessionDeps {
  tokenStore: MagicLinkTokenStore;
  codeFailureStore: CodeFailureStore;
  // Wrong codes allowed per address from one client, and from all clients, per rolling 24 hours.
  codeFailuresPerClientDaily: number;
  codeFailuresPerAddressDaily: number;
  // Wrong codes across all addresses in an hour that log an alert (rateLimit.codeFailuresGlobalHourlyAlert).
  codeFailuresGlobalHourlyAlert: number;
}

// requestId is the raw id the sign-in form carried; null for anything that isn't a live, matching
// code (the caller shows one generic error either way).
// client is the caller's rate-limit key (clientIpKey: an IPv4 address or IPv6 /64).
export async function verifyCode(requestId: string, code: string, client: string, deps: VerifyCodeDeps): Promise<string | null> {
  const now = deps.now();
  const nowISO = now.toISOString();
  const requestHash = await sha256Hex(requestId);

  // Uniform shape (the enumeration guard): whether or not the request matched a donor, this is one
  // D1 round trip and the presented code is hashed and compared. A request that matched no donor
  // has no row, so without this its refusal would come back measurably faster, telling anyone who
  // requested a code for an address from their own browser whether that address is on file.
  const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
  const attempt = await deps.tokenStore.takeCodeAttempt(requestHash, nowISO, MAX_CODE_ATTEMPTS, {
    sinceISO: since,
    clientHash: await clientHash(client),
    perClient: deps.codeFailuresPerClientDaily,
    perAddress: deps.codeFailuresPerAddressDaily,
  });
  const presented = await sha256Hex(`${requestId}:${code}`);
  // With no row, or a failure budget spent, compare against a value no hash can equal: the real
  // code is never checked, but the work matches a checked one.
  const usable = attempt !== null && attempt.failureSlot !== null;
  const matched = await secretsMatch(presented, usable ? attempt.codeHash : NO_CODE);
  if (!usable || !matched) {
    await alertOnGlobalFailures(deps, now);
    return null;
  }
  // A wrong guess kept the slot the store reserved; a right one gives it back.
  await deps.codeFailureStore.releaseFailure(attempt.failureSlot!);

  const consumed = await deps.tokenStore.claimByRequest(requestHash, nowISO);
  if (consumed === null) {
    return null;
  }
  return startSession(consumed, deps);
}

// The per-address cap stops guessing one address's code; this watches for guessing spread across
// many addresses. It runs on every refusal, with or without a row, so it adds the same D1 read to
// both and keeps the enumeration guard's timing uniform. Log-only: while the last hour's count is
// at or over the threshold, a refusal logs one console.error (which Workers Observability raises
// as an issue), at most once per ALERT_INTERVAL_MS per isolate, so a sustained spike doesn't log on
// every guess but can't slip past the threshold unlogged either. A failed count is logged and the
// refusal stands.
export const ALERT_INTERVAL_MS = 10 * 60_000;
let lastAlertAt = Number.NEGATIVE_INFINITY;

// Tests only: forget the last alert time.
export function resetGlobalFailureAlert(): void {
  lastAlertAt = Number.NEGATIVE_INFINITY;
}

async function alertOnGlobalFailures(deps: VerifyCodeDeps, now: Date): Promise<void> {
  const threshold = deps.codeFailuresGlobalHourlyAlert;
  try {
    const count = await deps.codeFailureStore.countSince(new Date(now.getTime() - 3_600_000).toISOString());
    if (count >= threshold && now.getTime() - lastAlertAt >= ALERT_INTERVAL_MS) {
      lastAlertAt = now.getTime();
      console.error(
        `member-portal sign-in alert: ${count} wrong sign-in codes across all addresses in the last hour ` +
          `(alert threshold ${threshold}); see member-portal/README.md, "Sign-in alert"`
      );
    }
  } catch (err) {
    console.error(`member-portal sign-in alert: counting wrong codes failed: ${errorText(err)}`);
  }
}
