import { describe, it, expect } from 'vitest';
import { isD1QuotaError, secondsUntilMidnightUTC, secondsUntilSpreadMidnightUTC, MAX_QUEUE_DELAY_SECONDS, MIDNIGHT_SPREAD_SECONDS } from './quota';

// D1's Free-tier daily limit errors (enforced since 2026-09-01) — the exact texts from
// developers.cloudflare.com/d1/observability/debug-d1/#error-list.
const WRITE_LIMIT = "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.";
const READ_LIMIT = "Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue. See https://developers.cloudflare.com/d1/platform/limits/ for more details.";

describe('isD1QuotaError', () => {
  it('recognizes the daily row write and row read limit errors', () => {
    expect(isD1QuotaError(new Error(WRITE_LIMIT))).toBe(true);
    expect(isD1QuotaError(new Error(READ_LIMIT))).toBe(true);
    expect(isD1QuotaError(WRITE_LIMIT)).toBe(true); // D1 sometimes surfaces plain strings via cause chains
  });

  it('does not match other D1 or Monday errors', () => {
    expect(isD1QuotaError(new Error('D1_ERROR: no such column: archived'))).toBe(false);
    expect(isD1QuotaError(new Error('monday API: HTTP 500'))).toBe(false);
    expect(isD1QuotaError(new Error('Too many subrequests by single Worker invocation.'))).toBe(false);
    expect(isD1QuotaError(null)).toBe(false);
  });
});

describe('secondsUntilMidnightUTC', () => {
  it('counts whole seconds to the next midnight UTC', () => {
    // The minute the 09-03 flood stalled: 3h51m to go.
    expect(secondsUntilMidnightUTC(new Date('2026-09-03T20:09:00Z'))).toBe(3 * 3600 + 51 * 60);
  });

  it('clamps to the 12-hour queue maximum when midnight is further away', () => {
    // The minute the 09-09 flood stalled: 22h02m to go — Queues allows at most 43,200 s.
    expect(secondsUntilMidnightUTC(new Date('2026-09-09T01:58:00Z'))).toBe(MAX_QUEUE_DELAY_SECONDS);
    expect(MAX_QUEUE_DELAY_SECONDS).toBe(43_200);
  });

  it('never returns less than a minute right before midnight', () => {
    expect(secondsUntilMidnightUTC(new Date('2026-09-03T23:59:59.500Z'))).toBe(60);
  });
});

describe('secondsUntilSpreadMidnightUTC', () => {
  // 2026-12-16T20:00:00Z (noon Pacific) is 4 h before midnight UTC.
  const NOON_PT = new Date('2026-12-16T20:00:00Z');

  it('aims at midnight plus a random offset of up to six hours', () => {
    expect(MIDNIGHT_SPREAD_SECONDS).toBe(6 * 3600);
    expect(secondsUntilSpreadMidnightUTC(NOON_PT, () => 0)).toBe(4 * 3600);
    expect(secondsUntilSpreadMidnightUTC(NOON_PT, () => 0.5)).toBe(7 * 3600);
    expect(secondsUntilSpreadMidnightUTC(NOON_PT, () => 0.999_999_9)).toBeLessThan(10 * 3600);
  });

  it('spreads a backlog held at the same moment across the window instead of one instant', () => {
    const delays = Array.from({ length: 1_000 }, () => secondsUntilSpreadMidnightUTC(NOON_PT));
    const hours = new Set(delays.map((d) => Math.floor((d - 4 * 3600) / 3600)));
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(4 * 3600);
    expect(Math.max(...delays)).toBeLessThan(10 * 3600);
    expect(hours).toEqual(new Set([0, 1, 2, 3, 4, 5]));
  });

  it('waits until 6 h before midnight first when midnight is further away, so the offset always fits under 12 h', () => {
    // 10 h to midnight (14:00 UTC): come back at 18:00 UTC, then draw the offset.
    expect(secondsUntilSpreadMidnightUTC(new Date('2026-12-16T14:00:00Z'), () => 0.99)).toBe(4 * 3600);
    // 23 h to midnight (01:00 UTC): Queues' cap first, then 18:00 UTC.
    expect(secondsUntilSpreadMidnightUTC(new Date('2026-12-16T01:00:00Z'), () => 0.5)).toBe(MAX_QUEUE_DELAY_SECONDS);
    // Seconds past 18:00 UTC's mark: at least a minute, like secondsUntilMidnightUTC.
    expect(secondsUntilSpreadMidnightUTC(new Date('2026-12-16T17:59:50Z'), () => 0)).toBe(60);
    // From 18:00 UTC on, the whole window is available.
    expect(secondsUntilSpreadMidnightUTC(new Date('2026-12-16T18:00:00Z'), () => 0.999_999_9)).toBeLessThanOrEqual(MAX_QUEUE_DELAY_SECONDS);
  });

  it('treats an out-of-range random value as the edge of the window', () => {
    expect(secondsUntilSpreadMidnightUTC(NOON_PT, () => -1)).toBe(4 * 3600);
    expect(secondsUntilSpreadMidnightUTC(NOON_PT, () => 2)).toBeLessThan(10 * 3600);
  });
});
