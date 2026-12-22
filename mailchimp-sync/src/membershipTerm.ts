// How long the membership term behind a Member Until is. donation-rollups gives 13 months for
// activity before 2027-01-01 and 12 months from then on (its config membership.termChange), so the
// renewal reminders and the renewal-due tag, which both count back from Member Until, have to know
// which one they are looking at.
//
// Pure: no I/O.

export interface TermChange {
  // The first activity date that earns termMonths, YYYY-MM-DD; an earlier one earned previousTermMonths.
  fromISO: string;
  termMonths: number;
  previousTermMonths: number;
}

const DAY_MS = 86_400_000;

// As donation-rollups' addMonths (src/membership/derive.ts), which sets Member Until: a day the
// month doesn't have rolls to the 1st of the next.
function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const lastDay = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  return new Date(d <= lastDay ? Date.UTC(y, m - 1 + months, d) : Date.UTC(y, m + months, 1)).toISOString().slice(0, 10);
}

const dayBefore = (date: string): string => new Date(Date.parse(`${date}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10);

/**
 * How many months shorter than the old term the one that set `memberUntil` is: 0 for an old term
 * (or with no `change`), previousTermMonths - termMonths for a new one. Dates are YYYY-MM-DD.
 *
 * Member Until alone tells them apart, except in the overlap: with the 2027-01-01 change, a January
 * 2028 date is either a December 2026 activity (13 months) or a January 2027 one (12). There it is a
 * new term only when `lastGiftDate` plus termMonths is exactly Member Until; anything else, a blank
 * `lastGiftDate` included, counts as the old term.
 */
export function monthsShorter(memberUntil: string, lastGiftDate: string, change: TermChange | null | undefined): number {
  if (!change || memberUntil < addMonths(change.fromISO, change.termMonths)) return 0;
  const shorter = change.previousTermMonths - change.termMonths;
  if (memberUntil > addMonths(dayBefore(change.fromISO), change.previousTermMonths)) return shorter;
  return lastGiftDate >= change.fromISO && addMonths(lastGiftDate, change.termMonths) === memberUntil ? shorter : 0;
}
