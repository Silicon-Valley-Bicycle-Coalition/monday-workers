// Per-row shift times for volunteer sign-ups: Monday's Hour columns are wall-clock times in Pacific
// time, with no date, so a row's real start and end come from the listing's Pacific date.
// Also the rule for when the rows of one Shift agree on their times.
// Import-free and strip-only TypeScript (no enums, namespaces or constructor parameter properties),
// so scripts/backfill-volunteer-hours-lib.mjs can load it under Node's type stripping.
const TIME_ZONE = 'America/Los_Angeles';
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

// en-CA formats as YYYY-MM-DD.
const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const pacificOffset = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, timeZoneName: 'longOffset' });

export type HourValue = { hour: number; minute: number };

export interface ShiftRow {
  shift: string;
  status: string;
  start: HourValue | null;
  end: HourValue | null;
}

export type Agreement =
  | { kind: 'none' }
  | { kind: 'agreed'; start: HourValue; end: HourValue }
  | { kind: 'conflict'; pairs: { start: HourValue; end: HourValue }[] };

const isInt = (n: unknown, min: number, max: number): n is number => typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max;

/** Monday's stored Hour column JSON (`{"hour":8,"minute":0}`). Null when missing, unparsable or out of range. */
export function parseHourValue(raw: string | null): HourValue | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { hour, minute } = parsed as { hour?: unknown; minute?: unknown };
  return isInt(hour, 0, 23) && isInt(minute, 0, 59) ? { hour, minute } : null;
}

/** The value `change_multiple_column_values` takes for an Hour column. */
export function hourValueJson(v: HourValue): { hour: number; minute: number } {
  return { hour: v.hour, minute: v.minute };
}

// The Pacific UTC offset in ms (negative) at an instant, from a `GMT-07:00` style part.
function offsetMs(instant: number): number {
  const name = pacificOffset.formatToParts(instant).find((p) => p.type === 'timeZoneName')?.value ?? '';
  const m = /^GMT(?:([+-])(\d{1,2})(?::(\d{2}))?)?$/.exec(name);
  if (!m) throw new Error(`rowShift: unreadable time zone offset "${name}"`);
  if (m[1] === undefined) return 0;
  const ms = Number(m[2]) * HOUR_MS + Number(m[3] ?? 0) * MINUTE_MS;
  return m[1] === '-' ? -ms : ms;
}

// A Pacific wall time on a YYYY-MM-DD date, as a UTC instant in ms. `dayOffset` moves the date forward.
function pacificWallToInstant(date: string, v: HourValue, dayOffset: number): number {
  const naive = Date.parse(`${date}T00:00:00Z`) + dayOffset * DAY_MS + v.hour * HOUR_MS + v.minute * MINUTE_MS;
  const instant = naive - offsetMs(naive);
  return naive - offsetMs(instant); // the offset at the result can differ across a DST change
}

function instantsMs(listingStartsAt: string, start: HourValue, end: HourValue): { s: number; e: number } {
  const listing = Date.parse(listingStartsAt);
  if (Number.isNaN(listing)) throw new Error(`rowShift: unusable listing start "${listingStartsAt}"`);
  const date = pacificDate.format(listing);
  const s = pacificWallToInstant(date, start, 0);
  let e = pacificWallToInstant(date, end, 0);
  if (e <= s) e = pacificWallToInstant(date, end, 1);
  return { s, e };
}

/** ISO instants of a shift on the listing start's Pacific date; an end not after the start falls on the next day. */
export function shiftInstants(listingStartsAt: string, start: HourValue, end: HourValue): { startsAt: string; endsAt: string } {
  const { s, e } = instantsMs(listingStartsAt, start, end);
  return { startsAt: new Date(s).toISOString(), endsAt: new Date(e).toISOString() };
}

/** Hours of one shift, at most `capPerDay` in all, rounded to two decimals. */
export function rowShiftHours(listingStartsAt: string, start: HourValue, end: HourValue, capPerDay: number): number {
  if (!(Number.isFinite(capPerDay) && capPerDay > 0)) throw new Error(`rowShiftHours: the cap must be a positive number of hours, not ${capPerDay}`);
  const { s, e } = instantsMs(listingStartsAt, start, end);
  return Math.round(Math.min((e - s) / HOUR_MS, capPerDay) * 100) / 100;
}

/**
 * What the rows of one Shift say about its times. A row counts when it isn't Canceled and both times
 * are set. Differing pairs are listed once each, in first-seen order.
 */
export function agreedTimes(rows: ShiftRow[]): Agreement {
  const pairs: { start: HourValue; end: HourValue }[] = [];
  for (const { status, start, end } of rows) {
    if (status === 'Canceled' || start === null || end === null) continue;
    const seen = pairs.some((p) => p.start.hour === start.hour && p.start.minute === start.minute && p.end.hour === end.hour && p.end.minute === end.minute);
    if (!seen) pairs.push({ start, end });
  }
  const [first] = pairs;
  if (first === undefined) return { kind: 'none' };
  if (pairs.length === 1) return { kind: 'agreed', start: first.start, end: first.end };
  return { kind: 'conflict', pairs };
}

/** `8:00 AM`, `12:30 PM`; plain spaces, unlike what Intl emits in newer ICU. */
export function formatHour(v: HourValue): string {
  const h12 = v.hour % 12 === 0 ? 12 : v.hour % 12;
  return `${h12}:${String(v.minute).padStart(2, '0')} ${v.hour < 12 ? 'AM' : 'PM'}`;
}
