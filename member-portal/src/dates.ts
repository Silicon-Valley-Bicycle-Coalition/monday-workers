// Monday's date columns come back as plain "YYYY-MM-DD" text (no time component) — parsed at
// UTC midnight and formatted in UTC too, so the displayed date never shifts by a day depending
// on the reader's or the Worker's local timezone (same approach as card/loadCardData.ts's
// formatExpiry).
export function formatShortDate(isoDate: string): string {
  const date = new Date(`${isoDate}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return isoDate;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// SVBC's own calendar. A tax letter's year, "today" for the January email's start date, and the
// date printed on a letter all follow it, not UTC: midnight UTC is 4 or 5 PM the day before in
// San José, so a UTC clock would show a year's letter on the afternoon of 31 December, before
// that day's gifts are in. A fork in another time zone changes this one constant.
export const ORG_TIME_ZONE = 'America/Los_Angeles';

// The ORG_TIME_ZONE calendar date as YYYY-MM-DD (en-CA formats that way).
export function todayInLosAngeles(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ORG_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

// The ORG_TIME_ZONE calendar year. Years before it are complete and can have a letter.
export function yearInLosAngeles(now: Date): number {
  return Number(todayInLosAngeles(now).slice(0, 4));
}

// "January 2, 2027": the date printed on a letter or statement.
export function formatLongDateInLosAngeles(now: Date): string {
  return now.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: ORG_TIME_ZONE });
}
