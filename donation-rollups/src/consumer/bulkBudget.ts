// Bulk recomputes (a custodian sweep, a membership all=true backfill) can spend the whole
// account's Monday API daily limit in an afternoon: the sandbox membership backfill of
// 2026-12-15 queued 11,830 owners at ~4 calls each, about 40,000 calls against a 10,000/day
// limit shared by every Worker, sandbox and production alike. From 2027 Monday may fail calls
// over the limit, which would stall webhooks and the member portal until midnight UTC.
//
// So a bulk message first asks this gate. It reads the account's usage for the UTC day
// (platform_api: daily_limit.total and today's daily_analytics.by_day) and, once usage reaches `share` of the limit, holds bulk work to
// midnight UTC, when the limit resets. Live recomputes (a gift edited, a webhook) never ask.
//
// One reading serves many messages: it is cached per isolate for READ_TTL_MS, and once the
// gate closes it stays closed until midnight without reading again, so a backlog returning
// from the queue costs no Monday calls. A failed or empty read opens the gate (fail open):
// the guard must never stop the backfill it is only pacing, and Monday's own daily-limit
// error still defers the batch (processBatch.ts).
//
// Every hold aims at midnight plus a random offset of up to 6 hours (quota.ts
// secondsUntilSpreadMidnightUTC), so a held backlog comes back between 00:00 and 06:00 UTC, not
// all at 00:00. A hold made before 18:00 UTC first comes back at 18:00 (Queues' 12-hour cap),
// finds the gate still closed for the day, and defers again with no Monday call.

import { secondsUntilSpreadMidnightUTC } from './quota';

export interface DailyLimitReading {
  total: number;        // the account's limit today, add-on units included
  consumption: number;  // calls spent today (UTC), every app and user on the account
}

export const DEFAULT_BULK_DAILY_SHARE = 0.6;
export const READ_TTL_MS = 60_000;

const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

export class BulkBudget {
  constructor(private readonly random: () => number = Math.random) {}

  private closedForDay: string | null = null;
  private lastRead: { at: number; reading: DailyLimitReading | null } | null = null;
  private loggedReadFailure = false;

  // Seconds to hold a bulk message, or null to let it run now.
  async delaySeconds(read: () => Promise<DailyLimitReading | null>, share: number, now: Date): Promise<number | null> {
    const day = utcDay(now);
    if (this.closedForDay === day) return secondsUntilSpreadMidnightUTC(now, this.random);
    this.closedForDay = null;

    if (this.lastRead === null || now.getTime() - this.lastRead.at >= READ_TTL_MS || this.lastRead.at > now.getTime()) {
      let reading: DailyLimitReading | null = null;
      try {
        reading = await read();
      } catch (err) {
        if (!this.loggedReadFailure) {
          console.error(`donation-rollups consumer: could not read Monday's daily limit, bulk recomputes run unpaced: ${err instanceof Error ? err.message : String(err)}`);
          this.loggedReadFailure = true;
        }
      }
      this.lastRead = { at: now.getTime(), reading };
    }

    const reading = this.lastRead.reading;
    if (reading === null || !(reading.total > 0)) return null;
    if (reading.consumption < reading.total * share) return null;

    this.closedForDay = day;
    console.log(`donation-rollups consumer: Monday daily limit ${reading.consumption}/${reading.total} used, at or over the ${Math.round(share * 100)}% bulk share; holding bulk recomputes to midnight UTC`);
    return secondsUntilSpreadMidnightUTC(now, this.random);
  }
}
