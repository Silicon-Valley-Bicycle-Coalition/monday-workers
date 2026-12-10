// What a volunteer event's roster says about each Shift (ticket type): who is on it and whether its
// rows agree on their times. Pure: no I/O, no logging.
import type { EventRow } from '../types';
import { agreedTimes, formatHour, shiftInstants, type HourValue, type ShiftRow } from '../mapping/rowShift';
import type { RosterEntry } from './plan';

export interface ShiftSummary {
  shift: string;
  label: string;
  // Non-Canceled rows with an address.
  recipients: number;
  // Non-Canceled rows missing a start or end time.
  blankRows: number;
  startTime: string | null;
  endTime: string | null;
  // Each differing pair, as `8:00 AM–12:00 PM`; null unless the rows disagree.
  conflict: string[] | null;
}

const NO_TICKET_TYPE = '(no ticket type)';

const labelOf = (shift: string): string => (shift === '' ? NO_TICKET_TYPE : shift);
const pairText = (p: { start: HourValue; end: HourValue }): string => `${formatHour(p.start)}–${formatHour(p.end)}`;
const toShiftRow = (e: RosterEntry): ShiftRow => ({ shift: e.shift, status: e.attendance, start: e.start, end: e.end });

export function summarizeShifts(roster: RosterEntry[]): ShiftSummary[] {
  const byShift = new Map<string, RosterEntry[]>();
  for (const e of roster) byShift.set(e.shift, [...(byShift.get(e.shift) ?? []), e]);
  return [...byShift].map(([shift, entries]) => {
    const counted = entries.filter((e) => e.attendance !== 'Canceled');
    const agreement = agreedTimes(entries.map(toShiftRow));
    return {
      shift,
      label: labelOf(shift),
      recipients: counted.filter((e) => e.email.trim() !== '').length,
      blankRows: counted.filter((e) => e.start === null || e.end === null).length,
      startTime: agreement.kind === 'agreed' ? formatHour(agreement.start) : null,
      endTime: agreement.kind === 'agreed' ? formatHour(agreement.end) : null,
      conflict: agreement.kind === 'conflict' ? agreement.pairs.map(pairText) : null,
    };
  }).sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}

// The instants a Shift's emails are about: the rows' agreed times on the listing's date, else the
// listing's own times. When rows disagree, `conflict` is the refusal text.
export function shiftFacts(event: EventRow, roster: RosterEntry[], shift: string): { startsAt: string | null; endsAt: string | null; conflict: string | null } {
  const listing = { startsAt: event.startsAt, endsAt: event.endsAt };
  const agreement = agreedTimes(roster.filter((e) => e.shift === shift).map(toShiftRow));
  if (agreement.kind === 'conflict') {
    const pairs = agreement.pairs.map(pairText).join(', ');
    return { ...listing, conflict: `Shift "${labelOf(shift)}" has different times on its rows (${pairs}), so no emails can be sent to it until they match.` };
  }
  if (agreement.kind === 'agreed' && event.startsAt !== null) {
    return { ...shiftInstants(event.startsAt, agreement.start, agreement.end), conflict: null };
  }
  return { ...listing, conflict: null };
}
