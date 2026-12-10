import { toISODate } from '../util/isoDate';
import { isFrozen } from './qualify';
import type { TrackerEvent, TrackerRow } from './types';

// Fills a tracker row's blank CRM Event with its Eventbrite event, so staff don't have to link
// rows by hand for the totals to arrive. A wrong link would put another class's numbers on a
// funder's row, so a row is linked only when exactly one event that day holds every word of its
// name (and its part number, if both have one); anything else is left blank, with a warning when
// more than one event or row is in play.

const DAY_MS = 24 * 60 * 60 * 1000;
// Events are made in Eventbrite a few weeks ahead; rows further out are looked at once they're near.
export const LINK_AHEAD_DAYS = 60;

// Words too common in class and event names to tell one from another, and the funders that sit in
// row names but rarely in Eventbrite titles. Not 'biking': it is what tells Biking Basics from
// E-Bike Basics.
const COMMON = new Set([
  'a', 'an', 'and', 'at', 'for', 'in', 'of', 'on', 'the', 'to', 'with',
  'bike', 'bikes', 'bicycle', 'class', 'classes', 'online', 'virtual', 'person', 'part',
  'vta', 'smc', 'srp', 'smcta', 'tbd', 'new', 'date',
]);

export interface LinkCandidate extends TrackerEvent {
  name: string;
}

export interface LinkPlan {
  links: { trackerItemId: string; eventItemId: string }[];
  warnings: string[];
}

export interface LinkInput {
  rows: (TrackerRow & { name: string })[];
  // Events whose Date is one of the rows' Dates, by that Date.
  candidatesByDate: Map<string, LinkCandidate[]>;
  // Rows the Worker linked before. A blank link on one of them means a person removed it.
  linkedBefore: Set<string>;
  skipStatusLabels: string[];
  volunteerPrograms: string[];
  startDate: string;
  now: Date;
}

const CANCELED = new Set(['Canceled', 'Cancelled']);

function tokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0);
}

const isNumber = (w: string) => /^\d+$/.test(w);

export function words(name: string): Set<string> {
  return new Set(tokens(name).filter((w) => !COMMON.has(w) && !isNumber(w)));
}

// The bare numbers in a name, such as a class's part number. Its Date is not one of them.
export function numbers(name: string): Set<string> {
  return new Set(tokens(name).filter(isNumber));
}

// "Part 1" and "Part 2" share every word, so a row and an event that both carry numbers must share
// one. A number on only one side, like an event's year, says nothing either way.
// An event matches only when its name holds every word of the row's: one shared word like "ride"
// or "basics" is too weak to put a funder's numbers on it.
function hasEvery(rowWords: Set<string>, eventWords: Set<string>): boolean {
  return [...rowWords].every((w) => eventWords.has(w));
}

function numbersAgree(rowNumbers: Set<string>, eventName: string): boolean {
  const eventNumbers = numbers(eventName);
  if (rowNumbers.size === 0 || eventNumbers.size === 0) return true;
  return [...eventNumbers].some((n) => rowNumbers.has(n));
}

// The rows the link job looks at: blank link, a Date from startDate up to LINK_AHEAD_DAYS ahead,
// not frozen, not skipped, and never unlinked by a person.
export function wantsLink(row: TrackerRow, input: Pick<LinkInput, 'linkedBefore' | 'skipStatusLabels' | 'startDate' | 'now'>): boolean {
  if (row.eventItemIds.length > 0 || row.date === '' || row.date < input.startDate) return false;
  if (input.skipStatusLabels.includes(row.status) || input.linkedBefore.has(row.itemId)) return false;
  if (isFrozen(row.date, input.now)) return false;
  const horizon = toISODate(input.now.getTime() + LINK_AHEAD_DAYS * DAY_MS);
  return horizon !== null && row.date <= horizon;
}

export function planLinks(input: LinkInput): LinkPlan {
  const plan: LinkPlan = { links: [], warnings: [] };
  // An event already on a row isn't offered to another: two rows for one event is a person's call.
  const taken = new Set(input.rows.flatMap((row) => row.eventItemIds));
  const claims = new Map<string, string[]>();

  for (const row of input.rows) {
    if (!wantsLink(row, input)) continue;
    const rowWords = words(row.name);
    const rowNumbers = numbers(row.name);
    if (rowWords.size === 0) continue;
    const matches = (input.candidatesByDate.get(row.date) ?? [])
      .filter((e) => e.active && e.eventbriteId !== '' && e.date === row.date && !CANCELED.has(e.status))
      .filter((e) => !input.volunteerPrograms.includes(e.program) && !taken.has(e.itemId))
      .filter((e) => hasEvery(rowWords, words(e.name)) && numbersAgree(rowNumbers, e.name));
    if (matches.length === 0) continue;
    if (matches.length > 1) {
      plan.warnings.push(`row ${row.itemId}: ${matches.length} events on ${row.date} match its name equally (${matches.map((e) => e.itemId).join(', ')}); link it by hand`);
      continue;
    }
    const eventItemId = matches[0]!.itemId;
    claims.set(eventItemId, [...(claims.get(eventItemId) ?? []), row.itemId]);
  }

  for (const [eventItemId, rowIds] of claims) {
    if (rowIds.length > 1) plan.warnings.push(`event ${eventItemId}: rows ${rowIds.join(', ')} all match it; link it by hand`);
    else plan.links.push({ trackerItemId: rowIds[0]!, eventItemId });
  }
  return plan;
}
