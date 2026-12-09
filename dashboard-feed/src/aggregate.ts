import { EMAIL_METRICS, type FeedConfig } from './config';
import type { Item } from './monday/client';

// Monthly totals for the staff Data Studio dashboard, as "long" rows (one number per row) so a
// Sheet and Data Studio can filter and pivot them without a schema change when a new funding
// stream or program appears. Only counts and sums leave this module: no names, emails or ids.

export type Section = 'giving' | 'events' | 'email';
export interface Row { month: string; section: Section; metric: string; breakdown: string; value: number | null }

export const ALL = 'All';
const TIME_ZONE = 'America/Los_Angeles'; // SVBC time, as every other Worker's month boundaries

// 'YYYY-MM' for each of the last `count` calendar months in SVBC time, oldest first, ending with
// the month `now` falls in.
export function monthWindow(now: Date, count: number): string[] {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')!.value);
  const month = Number(parts.find((p) => p.type === 'month')!.value);
  const out: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const index = year * 12 + (month - 1) - i;
    out.push(`${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, '0')}`);
  }
  return out;
}

const monthOf = (date: string | null): string | null => (date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(0, 7) : null);

// Monday's numeric text, tolerating thousands separators. Blank or unparseable is null.
export function parseNumber(text: string | null): number | null {
  if (text === null) return null;
  const n = Number(text.replace(/,/g, '').trim());
  return text.trim() === '' || !Number.isFinite(n) ? null : n;
}

const cents = (n: number) => Math.round(n * 100) / 100;
const labelOr = (text: string | null, fallback: string) => (text === null || text.trim() === '' ? fallback : text.trim());

// ── Giving ────────────────────────────────────────────────────────────────────────────────────

export interface Gift { month: string; amount: number; donor: string | null; stream: string }

export function givingRows(items: Item[], config: FeedConfig, months: string[]): Row[] {
  const c = config.donations.columns;
  const gifts: Gift[] = [];
  for (const item of items) {
    const cell = (id: string) => item.cells.get(id);
    if (cell(c.status)?.text !== config.donations.receivedLabel) continue; // Pledged, Refunded, blank: not money in
    const month = monthOf(cell(c.date)?.date ?? null);
    if (month === null) continue;
    gifts.push({
      month,
      amount: parseNumber(cell(c.amount)?.text ?? null) ?? 0,
      donor: cell(c.donor)?.linkedIds[0] ?? null,
      stream: labelOr(cell(c.fundingStream)?.text ?? null, 'Unclassified'),
    });
  }

  // A donor's first month ever, over the whole board, so "new donors" means new to SVBC and not
  // just new to the window.
  const firstMonth = new Map<string, string>();
  for (const g of gifts) {
    if (g.donor === null) continue;
    const seen = firstMonth.get(g.donor);
    if (seen === undefined || g.month < seen) firstMonth.set(g.donor, g.month);
  }

  const rows: Row[] = [];
  for (const month of months) {
    const monthGifts = gifts.filter((g) => g.month === month);
    const groups = new Map<string, Gift[]>([[ALL, monthGifts]]);
    for (const g of monthGifts) groups.set(g.stream, [...(groups.get(g.stream) ?? []), g]);
    const blank = blankedDollars(groups, config.minCellGifts, config.dominantShare);
    for (const [breakdown, group] of groups) {
      const donors = new Set(group.flatMap((g) => (g.donor === null ? [] : [g.donor])));
      const dollars = cents(group.reduce((sum, g) => sum + g.amount, 0));
      rows.push({ month, section: 'giving', metric: 'gifts', breakdown, value: group.length });
      rows.push({ month, section: 'giving', metric: 'dollars', breakdown, value: blank.has(breakdown) ? null : dollars });
      rows.push({ month, section: 'giving', metric: 'donors', breakdown, value: donors.size });
      if (breakdown === ALL) {
        const newDonors = [...donors].filter((d) => firstMonth.get(d) === month).length;
        rows.push({ month, section: 'giving', metric: 'new_donors', breakdown, value: newDonors });
      }
    }
  }
  return rows;
}

// Which of a month's dollar cells to publish blank.
//
// Primary: a cell from fewer than `min` gifts, or where one gift is more than `dominantShare` of
// the total (the total would show roughly what that gift was), is blank. That applies to All too.
//
// Complementary: while All shows, All minus the shown streams gives the blank streams' combined
// total. That combined total must not itself give away a hidden stream or a few gifts, so while
// one blank stream is more than `dominantShare` of the blank streams' sum, or they hold fewer than
// `min` gifts between them, the smallest shown stream at
// least as large as it is blanked too; with none that large, every dollar cell, All included, is blank.
export function blankedDollars(groups: Map<string, Gift[]>, min: number, dominantShare: number): Set<string> {
  const total = (k: string) => groups.get(k)!.reduce((sum, g) => sum + g.amount, 0);
  const blank = new Set<string>();
  for (const [breakdown, group] of groups) {
    const sum = group.reduce((acc, g) => acc + g.amount, 0);
    const largest = group.reduce((acc, g) => Math.max(acc, g.amount), 0);
    if (group.length < min || (sum > 0 && largest > dominantShare * sum)) blank.add(breakdown);
  }
  if (blank.has(ALL)) return blank;
  const streams = [...groups.keys()].filter((k) => k !== ALL);
  for (;;) {
    const hidden = streams.filter((s) => blank.has(s));
    if (hidden.length === 0) break;
    const hiddenSum = hidden.reduce((sum, s) => sum + total(s), 0);
    const hiddenMax = Math.max(...hidden.map(total));
    const hiddenGifts = hidden.reduce((n, s) => n + groups.get(s)!.length, 0);
    if (hidden.length >= 2 && hiddenMax <= dominantShare * hiddenSum && hiddenGifts >= min) break;
    const cover = streams
      .filter((s) => !blank.has(s) && total(s) >= hiddenMax)
      .sort((a, b) => total(a) - total(b) || (a < b ? -1 : 1))[0];
    if (cover === undefined) {
      // Nothing large enough to hide behind: blank every stream and All too, since with every
      // stream blank All alone is their combined total.
      for (const s of streams) blank.add(s);
      blank.add(ALL);
      break;
    }
    blank.add(cover);
  }
  return blank;
}

// ── Events ────────────────────────────────────────────────────────────────────────────────────

// Registrations count in the month of their event's date (Events board), grouped by the event's
// Program. A registration with no event, or an event with no date, is left out.
export function eventRows(eventItems: Item[], registrationItems: Item[], config: FeedConfig, months: string[]): Row[] {
  const ec = config.events.columns;
  const rc = config.registrations.columns;
  const events = new Map<string, { month: string; program: string }>();
  for (const item of eventItems) {
    const month = monthOf(item.cells.get(ec.date)?.date ?? null);
    if (month === null) continue;
    events.set(item.id, { month, program: labelOr(item.cells.get(ec.program)?.text ?? null, 'No program') });
  }

  interface Tally { registered: number; attended: number; canceled: number; events: Set<string> }
  const tallies = new Map<string, Tally>(); // key: month \u0000 breakdown
  const tally = (month: string, breakdown: string): Tally => {
    const key = `${month}\u0000${breakdown}`;
    let t = tallies.get(key);
    if (!t) tallies.set(key, (t = { registered: 0, attended: 0, canceled: 0, events: new Set() }));
    return t;
  };
  const inWindow = new Set(months);
  for (const item of registrationItems) {
    const eventId = item.cells.get(rc.event)?.linkedIds[0];
    const event = eventId === undefined ? undefined : events.get(eventId);
    if (!event || !inWindow.has(event.month)) continue;
    const attendance = item.cells.get(rc.attendance)?.text ?? null;
    for (const t of [tally(event.month, ALL), tally(event.month, event.program)]) {
      if (attendance === config.registrations.canceledLabel) {
        t.canceled += 1;
        continue;
      }
      t.registered += 1;
      t.events.add(eventId!);
      if (attendance === config.registrations.attendedLabel) t.attended += 1;
    }
  }

  const rows: Row[] = [];
  for (const month of months) tally(month, ALL); // every month gets its All rows, zeros included
  for (const [key, t] of tallies) {
    const [month, breakdown] = key.split('\u0000') as [string, string];
    rows.push({ month, section: 'events', metric: 'registrations', breakdown, value: t.registered });
    rows.push({ month, section: 'events', metric: 'attended', breakdown, value: t.attended });
    rows.push({ month, section: 'events', metric: 'canceled', breakdown, value: t.canceled });
    rows.push({ month, section: 'events', metric: 'events', breakdown, value: t.events.size });
  }
  return rows;
}

// ── Member emails ─────────────────────────────────────────────────────────────────────────────

// Copies the Member Email Results board (mailchimp-sync), one row per stage per month. Its numbers
// are per email and not exclusive (mailchimp-sync README), so no All total is made here either.
export function emailRows(items: Item[], config: FeedConfig, months: string[]): Row[] {
  const c = config.emailResults.columns;
  const inWindow = new Set(months);
  const sums = new Map<string, Map<string, number | null>>(); // month \u0000 stage → metric → value
  for (const item of items) {
    const month = monthOf(item.cells.get(c.month)?.date ?? null);
    if (month === null || !inWindow.has(month)) continue;
    const stage = labelOr(item.cells.get(c.stage)?.text ?? null, 'Unknown');
    const key = `${month}\u0000${stage}`;
    const metrics = sums.get(key) ?? new Map<string, number | null>();
    for (const metric of EMAIL_METRICS) {
      const value = parseNumber(item.cells.get(c[metric])?.text ?? null);
      const prior = metrics.get(metric) ?? null;
      metrics.set(metric, value === null ? prior : (prior ?? 0) + value);
    }
    sums.set(key, metrics);
  }
  const rows: Row[] = [];
  for (const [key, metrics] of sums) {
    const [month, breakdown] = key.split('\u0000') as [string, string];
    for (const metric of EMAIL_METRICS) {
      let value = metrics.get(metric) ?? null;
      if (metric === 'giftTotal' && value !== null) value = (metrics.get('gave') ?? 0) >= config.minCellGifts ? cents(value) : null;
      rows.push({ month, section: 'email', metric: metric === 'giftTotal' ? 'gift_dollars' : metric, breakdown, value });
    }
  }
  return rows;
}

// ── Output ────────────────────────────────────────────────────────────────────────────────────

export function sortRows(rows: Row[]): Row[] {
  const key = (r: Row) => [r.month, r.section, r.metric, r.breakdown === ALL ? '' : r.breakdown].join('\u0000');
  return [...rows].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

// A label staff typed in Monday lands in a Google Sheet: one starting with = + - @ would run as a
// formula there, so it is prefixed with an apostrophe (shown as text, the apostrophe hidden).
function cellText(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export const CSV_HEADER = 'month,section,metric,breakdown,value';

export function toCsv(rows: Row[]): string {
  const lines = [CSV_HEADER];
  for (const r of sortRows(rows)) {
    lines.push([`${r.month}-01`, r.section, r.metric, cellText(r.breakdown), r.value === null ? '' : String(r.value)].join(','));
  }
  return `${lines.join('\n')}\n`;
}
