// The member email results board's numbers, computed from the stewardship ledgers plus the gifts and
// event registrations (people checked in at an event) read from Monday. Pure: no I/O, and no email
// address is held or handled here.

import type { LedgerBounce, LedgerSend, LedgerUnsubscribe } from '../../db/emailResults';
import type { StageKey } from '../emails';
import { addDays } from '../plan';

export interface Gift { giftId: string; donorIds: string[]; date: string /* YYYY-MM-DD */; amount: number }
export interface Registration { registrationId: string; personIds: string[]; createdAt: string /* ISO */ }
export interface ResultRow {
  stage: StageKey; month: string /* YYYY-MM */; sent: number; bounced: number; spam: number;
  unsubscribed: number; renewed: number; gave: number; giftTotal: number; registered: number;
}

const STAGE_ORDER: readonly StageKey[] = [
  'welcomeDayAfter', 'welcome3Weeks', 'renewal3Weeks', 'renewal1Week', 'renewalDayOf', 'lapsed',
];
const DAY_MS = 24 * 60 * 60 * 1000;

// One formatter per time zone: building an Intl.DateTimeFormat is costly and this runs twice per
// send, under the daily cron's CPU limit.
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    formatters.set(timeZone, f);
  }
  return f;
}

function zoneParts(iso: string, timeZone: string): { year: string; month: string; day: string } {
  const parts = formatterFor(timeZone).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { year: get('year'), month: get('month'), day: get('day') };
}

/** YYYY-MM of an ISO timestamp in `timeZone`. */
export function monthOf(iso: string, timeZone: string): string {
  const { year, month } = zoneParts(iso, timeZone);
  return `${year}-${month}`;
}

/** The `count` months ending with the one holding `today`, newest first. */
export function recomputeMonths(today: string, count: number): string[] {
  let year = Number(today.slice(0, 4));
  let month = Number(today.slice(5, 7));
  const months: string[] = [];
  for (let i = 0; i < count; i++) {
    months.push(`${year}-${String(month).padStart(2, '0')}`);
    month -= 1;
    if (month === 0) { month = 12; year -= 1; }
  }
  return months;
}

function emptyRow(stage: StageKey, month: string): ResultRow {
  return { stage, month, sent: 0, bounced: 0, spam: 0, unsubscribed: 0, renewed: 0, gave: 0, giftTotal: 0, registered: 0 };
}

export function computeResults(input: {
  sends: LedgerSend[]; bounces: LedgerBounce[]; unsubscribes: LedgerUnsubscribe[];
  gifts: Gift[]; registrations: Registration[]; months: string[]; windowDays: number; timeZone: string;
  existing: Set<string>;
}): ResultRow[] {
  const { windowDays, timeZone } = input;
  const windowMs = windowDays * DAY_MS;
  const months = new Set(input.months);

  const bounced = new Set<string>();
  const spam = new Set<string>();
  for (const b of input.bounces) {
    (b.kind === 'complaint' ? spam : bounced).add(`${b.itemId}|${b.stage}|${b.cycleKey}`);
  }
  const unsubsByKey = new Map<string, number[]>();
  for (const u of input.unsubscribes) {
    const key = `${u.itemId}|${u.stage}`;
    const list = unsubsByKey.get(key) ?? [];
    list.push(Date.parse(u.requestedAt));
    unsubsByKey.set(key, list);
  }
  const giftsByDonor = new Map<string, Gift[]>();
  for (const g of input.gifts) {
    for (const id of new Set(g.donorIds)) giftsByDonor.set(id, [...(giftsByDonor.get(id) ?? []), g]);
  }
  const regsByPerson = new Map<string, number[]>();
  for (const r of input.registrations) {
    for (const id of new Set(r.personIds)) {
      regsByPerson.set(id, [...(regsByPerson.get(id) ?? []), Date.parse(r.createdAt)]);
    }
  }

  const sets = new Map<string, {
    sent: Set<string>; bounced: Set<string>; spam: Set<string>; unsubscribed: Set<string>;
    renewed: Set<string>; gave: Set<string>; registered: Set<string>; gifts: Map<string, number>;
  }>();

  for (const s of input.sends) {
    const month = monthOf(s.sentAt, timeZone);
    if (!months.has(month)) continue;
    const key = `${s.stage}|${month}`;
    let row = sets.get(key);
    if (!row) {
      row = { sent: new Set(), bounced: new Set(), spam: new Set(), unsubscribed: new Set(), renewed: new Set(),
        gave: new Set(), registered: new Set(), gifts: new Map() };
      sets.set(key, row);
    }
    const sentMs = Date.parse(s.sentAt);
    const endMs = sentMs + windowMs;
    const inWindow = (ms: number) => ms >= sentMs && ms <= endMs;
    const sendKey = `${s.itemId}|${s.stage}|${s.cycleKey}`;

    row.sent.add(s.itemId);
    if (bounced.has(sendKey)) row.bounced.add(s.itemId);
    if (spam.has(sendKey)) row.spam.add(s.itemId);
    if ((unsubsByKey.get(`${s.itemId}|${s.stage}`) ?? []).some(inWindow)) row.unsubscribed.add(s.itemId);
    if (s.renewedAt && inWindow(Date.parse(s.renewedAt))) row.renewed.add(s.itemId);
    if ((regsByPerson.get(s.itemId) ?? []).some(inWindow)) row.registered.add(s.itemId);

    const first = zoneParts(s.sentAt, timeZone);
    const firstDay = `${first.year}-${first.month}-${first.day}`;
    const lastDay = addDays(firstDay, windowDays);
    for (const g of giftsByDonor.get(s.itemId) ?? []) {
      if (g.date >= firstDay && g.date <= lastDay) {
        row.gave.add(s.itemId);
        row.gifts.set(g.giftId, g.amount);
      }
    }
  }

  const out: ResultRow[] = [];
  for (const month of input.months) {
    for (const stage of STAGE_ORDER) {
      const key = `${stage}|${month}`;
      const row = sets.get(key);
      if (!row) {
        if (input.existing.has(key)) out.push(emptyRow(stage, month));
        continue;
      }
      let total = 0;
      for (const amount of row.gifts.values()) total += amount;
      out.push({
        stage, month, sent: row.sent.size, bounced: row.bounced.size, spam: row.spam.size,
        unsubscribed: row.unsubscribed.size, renewed: row.renewed.size, gave: row.gave.size,
        giftTotal: Math.round(total * 100) / 100, registered: row.registered.size,
      });
    }
  }
  return out;
}

/** The Google Analytics link for a month's row: `{start}` and `{end}` as YYYYMMDD, `{campaign}` encoded. */
export function gaUrl(template: string, campaign: string, month: string, windowDays: number): string {
  const year = Number(month.slice(0, 4));
  const mon = Number(month.slice(5, 7));
  const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  const compact = (d: string) => d.replaceAll('-', '');
  const start = `${month}-01`;
  const end = addDays(`${month}-${String(lastDay).padStart(2, '0')}`, windowDays);
  return template
    .replaceAll('{start}', compact(start))
    .replaceAll('{end}', compact(end))
    .replaceAll('{campaign}', encodeURIComponent(campaign));
}
