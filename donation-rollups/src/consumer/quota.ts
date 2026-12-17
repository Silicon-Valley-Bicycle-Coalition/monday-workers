// D1 Free-tier daily limits (enforced since 2026-09-01): once an account passes 100k rows
// written (or 5M read) in a UTC day, every D1 query fails with a fixed error text until midnight
// UTC. Retrying such a message in minutes only burns its retries into the DLQ (README
// "operational findings, 2026-09-17", fix 4) — the useful retry is the one after midnight.

// Cloudflare Queues caps a retry delay at 12 hours. When midnight is further away the message
// comes back once mid-way, fails cheaply (no Monday calls — see processBatch), and delays again.
export const MAX_QUEUE_DELAY_SECONDS = 43_200;
const MIN_DELAY_SECONDS = 60;

const QUOTA_TEXT = /exceeded D1's free tier daily row (read|write) limit/i;

export function isD1QuotaError(err: unknown): boolean {
  const text = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return QUOTA_TEXT.test(text);
}

// The retry delay itself — for these midnight deferrals, Monday rate limits and every other
// transient failure — is flags.ts's shared retryDelaySeconds; secondsUntilSpreadMidnightUTC below is
// its hint in the consumer.
export function secondsUntilMidnightUTC(now: Date): number {
  return Math.min(MAX_QUEUE_DELAY_SECONDS, secondsUntilMidnightUTCUncapped(now));
}

// Spread midnight releases over the first hours of the UTC day. Everything deferred to
// midnight used to come back at 00:00:00 together: on 2026-12-17 about 1,540 held owners
// recomputed between 00:00 and 00:20 UTC (4 PM Pacific), some 6,800 Monday calls before the
// bulk gate's next reading could see them, and the account passed its 10,000 daily calls by
// 10:30 UTC. Each deferral now aims at midnight plus a random offset of up to
// MIDNIGHT_SPREAD_SECONDS, so a backlog returns at a pace the gate can still read and stop.
//
// Queues caps a delay at 12 hours, and trimming a later target to 12 hours would stack every
// trimmed message on the same instant. So a hold made more than 6 hours before midnight (before
// 18:00 UTC, 10 AM Pacific) first waits until 18:00 UTC, finds the gate or the limit still
// closed, and only then draws its offset, which always fits under the cap. A hold made before
// 06:00 UTC takes three hops; any other takes one or two.
export const MIDNIGHT_SPREAD_SECONDS = 6 * 3600;

const LAST_HOP_SECONDS = MAX_QUEUE_DELAY_SECONDS - MIDNIGHT_SPREAD_SECONDS;

export function secondsUntilSpreadMidnightUTC(now: Date, random: () => number = Math.random): number {
  const untilMidnight = secondsUntilMidnightUTCUncapped(now);
  if (untilMidnight > LAST_HOP_SECONDS) {
    return Math.min(MAX_QUEUE_DELAY_SECONDS, Math.max(MIN_DELAY_SECONDS, untilMidnight - LAST_HOP_SECONDS));
  }
  const offset = Math.floor(Math.min(Math.max(random(), 0), 0.999_999) * MIDNIGHT_SPREAD_SECONDS);
  return untilMidnight + offset;
}

function secondsUntilMidnightUTCUncapped(now: Date): number {
  const nextMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(MIN_DELAY_SECONDS, Math.ceil((nextMidnight - now.getTime()) / 1000));
}
