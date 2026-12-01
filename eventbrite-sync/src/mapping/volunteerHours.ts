// Hours credited to a volunteer who completed a sign-up (#182): the whole event's scheduled length,
// earliest start to latest end across its listings (each shift is its own Eventbrite listing), so
// someone on one shift is credited the whole event. Eventbrite records check-ins, not check-outs.
// At most `capPerDay` hours for each Pacific calendar day the event spans.
// Import-free and strip-only TypeScript, so scripts/backfill-volunteer-hours-lib.mjs can load it under
// Node's type stripping and compute exactly what the consumer writes.
const TIME_ZONE = 'America/Los_Angeles';
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

// en-CA formats as YYYY-MM-DD.
const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });

export interface ListingTimes {
  startsAt: string | null;
  endsAt: string | null;
}

// Whole days between two YYYY-MM-DD dates.
const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/**
 * Null when no listing has a usable start and an end after it; a listing without them is left out.
 * An event ending exactly at midnight doesn't count the day it ends on. Rounded to two decimals.
 */
export function volunteerHours(listings: ListingTimes[], capPerDay: number): number | null {
  if (!(Number.isFinite(capPerDay) && capPerDay > 0)) throw new Error(`volunteerHours: the cap must be a positive number of hours, not ${capPerDay}`);
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const { startsAt, endsAt } of listings) {
    const s = startsAt === null ? Number.NaN : Date.parse(startsAt);
    const e = endsAt === null ? Number.NaN : Date.parse(endsAt);
    if (!(e > s)) continue; // NaN on either side fails this too
    start = Math.min(start, s);
    end = Math.max(end, e);
  }
  if (!(end > start)) return null;
  const days = daysBetween(pacificDate.format(start), pacificDate.format(end - 1)) + 1;
  const hours = Math.min((end - start) / HOUR_MS, capPerDay * days);
  return Math.round(hours * 100) / 100;
}
