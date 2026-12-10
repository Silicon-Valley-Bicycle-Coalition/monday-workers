import type { ReportConfig } from './config';
import { countUnique, type CountedEvent, type CountResult } from './count';
import type { EventRow, ReportMondayClient, TrackerRow } from './monday/client';

export type CountRequest =
  | { from: string; to: string; mode: 'classes'; funders: string[] }
  | { from: string; to: string; mode: 'programs'; programs: string[] };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 3660;

// Returns the request or an error message for the page. Labels must be ones the config offers,
// so a request can't name an arbitrary Monday value.
export function parseCountRequest(raw: unknown, config: ReportConfig): CountRequest | string {
  if (typeof raw !== 'object' || raw === null) return 'expected a JSON object';
  const o = raw as Record<string, unknown>;
  const from = o.from;
  const to = o.to;
  if (typeof from !== 'string' || !DATE.test(from) || Number.isNaN(Date.parse(from))) return 'From must be a date';
  if (typeof to !== 'string' || !DATE.test(to) || Number.isNaN(Date.parse(to))) return 'To must be a date';
  if (from > to) return 'From must be on or before To';
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_RANGE_DAYS) return 'The range can be at most ten years';
  const pick = (key: string, allowed: string[]): string[] | string => {
    const v = o[key];
    if (!Array.isArray(v) || v.length === 0) return `Pick at least one ${key === 'funders' ? 'funder' : 'program'}`;
    if (v.some((x) => typeof x !== 'string' || !allowed.includes(x))) return `Unknown ${key === 'funders' ? 'funder' : 'program'}`;
    return [...new Set(v as string[])];
  };
  if (o.mode === 'classes') {
    const funders = pick('funders', config.funders.map((f) => f.label));
    return typeof funders === 'string' ? funders : { from, to, mode: 'classes', funders };
  }
  if (o.mode === 'programs') {
    const programs = pick('programs', config.programs);
    return typeof programs === 'string' ? programs : { from, to, mode: 'programs', programs };
  }
  return 'mode must be classes or programs';
}

// Which events count: by tracker link (classes) or by Program, then the date range and status.
export function selectEvents(request: CountRequest, config: ReportConfig, events: EventRow[], tracker: TrackerRow[]): CountedEvent[] {
  const inRange = (e: EventRow) =>
    e.date !== null && e.date >= request.from && e.date <= request.to && !(e.status !== null && config.events.skipStatusLabels.includes(e.status));
  if (request.mode === 'programs') {
    return events
      .filter((e) => inRange(e) && e.program !== null && request.programs.includes(e.program))
      .map((e) => ({ id: e.id, name: e.name, date: e.date!, funders: [] }));
  }
  const funders = new Map<string, Set<string>>();
  for (const row of tracker) {
    if (row.status !== null && config.tracker.skipStatusLabels.includes(row.status)) continue;
    if (!request.funders.includes(row.funder)) continue;
    for (const id of row.eventIds) {
      let set = funders.get(id);
      if (!set) funders.set(id, (set = new Set()));
      set.add(row.funder);
    }
  }
  return events
    .filter((e) => funders.has(e.id) && inRange(e))
    .map((e) => ({ id: e.id, name: e.name, date: e.date!, funders: [...funders.get(e.id)!].sort() }));
}

export async function runCount(request: CountRequest, config: ReportConfig, monday: ReportMondayClient): Promise<CountResult> {
  const [events, tracker] = await Promise.all([monday.readEvents(), request.mode === 'classes' ? monday.readTracker() : Promise.resolve([])]);
  const selected = selectEvents(request, config, events, tracker);
  const registrations = selected.length ? await monday.readRegistrations(selected.map((e) => e.id)) : [];
  return countUnique(selected, registrations);
}
