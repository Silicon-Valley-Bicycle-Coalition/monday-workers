// Daily run of the member email results board (docs/superpowers/specs/2026-12-08-member-email-results-board-design.md),
// on the daily cron after the stewardship emails. Recomputes the last `recomputeMonths` months of
// (stage, month) rows from the D1 ledgers plus gifts and registrations read from Monday, and writes
// each row to its board item, found through the D1 mapping (db/emailResults.ts).
//
// - Reads first, writes after: any read failure (D1 or Monday) writes nothing and ends `failed`; a
//   write failure stops the run `failed`; tomorrow recomputes everything, so nothing is lost.
// - Rows: a mapped item that is on the board is updated; a mapped id missing from the board is
//   recreated (and remapped) only if the row has sends; an unmapped row is created only if it has sends.
// - Groups: one per month, titled "December 2026". Missing ones are created oldest first, each placed
//   before the current top group, so the newest month ends on top.
// - Write switch: `hold`/`unknown` skip; `off` logs `email-results-would-write` and writes nothing.
// - Logs carry stages, months, counts and error names or codes only, never an address or a name.
import { runDisposition } from '../../flags';
import type { BatchSkipContext } from '../../writeSwitch';
import type { StewardshipConfig } from '../../types';
import { todayIn } from '../../renewalDue/plan';
import { readBouncesFor, readResultItems, readSendsSince, readUnsubscribesSince, saveResultItem } from '../../db/emailResults';
import { addDays } from '../plan';
import { stewardshipCopy } from '../copy';
import { computeResults, gaUrl, recomputeMonths } from './compute';
import { columnValues, type EmailResultsMonday } from './monday';

const TIME_ZONE = 'America/Los_Angeles';
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export interface EmailResultsSummary {
  outcome: 'done' | 'disabled' | 'skipped' | 'dry-run' | 'failed';
  rows: number;
  created: number;
  updated: number;
}

export interface EmailResultsDeps {
  settings: StewardshipConfig | null;
  monday: EmailResultsMonday;
  db: D1Database;
  now?: Date;
}

/** "2026-12" -> "December 2026". */
function groupTitle(month: string): string {
  return `${MONTH_NAMES[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;
}

function errorFields(err: unknown): Record<string, unknown> {
  const e = err as { name?: unknown; code?: unknown };
  return { error: typeof e?.name === 'string' ? e.name : 'Error', ...(e?.code !== undefined ? { code: String(e.code) } : {}) };
}

export async function runEmailResults(gate: BatchSkipContext, deps: EmailResultsDeps): Promise<EmailResultsSummary> {
  const summary: EmailResultsSummary = { outcome: 'done', rows: 0, created: 0, updated: 0 };
  const cfg = deps.settings?.results ?? null;
  if (deps.settings === null || cfg === null) return { ...summary, outcome: 'disabled' };
  const settings = deps.settings;
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));
  const logError = (event: string, extra: Record<string, unknown>) =>
    console.error(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));

  const disposition = runDisposition(gate.mode);
  if (disposition === 'skip') {
    log('email-results-skipped', { mode: gate.mode });
    return { ...summary, outcome: 'skipped' };
  }

  const now = deps.now ?? new Date();
  const today = todayIn(TIME_ZONE, now);
  const months = recomputeMonths(today, cfg.recomputeMonths);
  const firstDay = `${months[months.length - 1]}-01`;
  // Over-wide on purpose: computeResults filters by Pacific month.
  const sinceIso = `${addDays(firstDay, -1)}T00:00:00Z`;

  let rows;
  let itemIds: Set<string>;
  let groups: Map<string, string>;
  let mapped: Map<string, string>;
  try {
    const [sends, bounces, unsubscribes, gifts, registrations, board, items] = await Promise.all([
      readSendsSince(deps.db, sinceIso),
      readBouncesFor(deps.db, sinceIso),
      readUnsubscribesSince(deps.db, sinceIso),
      deps.monday.readGifts(cfg, firstDay, today),
      deps.monday.readRegistrations(cfg, sinceIso, now.toISOString()),
      deps.monday.readBoard(cfg),
      readResultItems(deps.db),
    ]);
    itemIds = board.itemIds;
    groups = new Map(board.groups);
    mapped = items;
    rows = computeResults({
      sends, bounces, unsubscribes, gifts, registrations, months,
      windowDays: cfg.windowDays, timeZone: TIME_ZONE, existing: new Set(items.keys()),
    });
  } catch (err) {
    logError('email-results-failed', { phase: 'read', ...errorFields(err) });
    return { ...summary, outcome: 'failed' };
  }
  summary.rows = rows.length;

  if (disposition === 'dry-run') {
    log('email-results-would-write', { rows: rows.map((r) => ({ ...r })) });
    return { ...summary, outcome: 'dry-run' };
  }

  const keyOf = (r: { stage: string; month: string }) => `${r.stage}|${r.month}`;
  const isUpdate = (r: { stage: string; month: string }) => {
    const id = mapped.get(keyOf(r));
    return id !== undefined && itemIds.has(id);
  };
  const toCreate = rows.filter((r) => !isUpdate(r) && r.sent > 0);

  try {
    // Missing month groups, oldest first, each before the current top, so the newest ends on top.
    let top: string | null = groups.values().next().value ?? null;
    const needed = [...new Set(toCreate.map((r) => r.month))].sort();
    for (const month of needed) {
      const title = groupTitle(month);
      if (groups.has(title)) continue;
      const id = await deps.monday.createGroup(cfg, title, top);
      groups.set(title, id);
      top = id;
    }

    const iso = now.toISOString();
    for (const row of rows) {
      const label = settings.plan.labels[row.stage];
      const campaign = stewardshipCopy(row.stage).campaign;
      const link = cfg.gaUrlTemplate === null ? null : gaUrl(cfg.gaUrlTemplate, campaign, row.month, cfg.windowDays);
      const values = columnValues(cfg, row, label, link, today);
      const id = mapped.get(keyOf(row));
      if (id !== undefined && itemIds.has(id)) {
        await deps.monday.updateItem(cfg, id, values);
        summary.updated += 1;
      } else if (row.sent > 0) {
        const created = await deps.monday.createItem(cfg, groups.get(groupTitle(row.month))!, label, values);
        await saveResultItem(deps.db, row.stage, row.month, created, iso);
        summary.created += 1;
      }
    }
  } catch (err) {
    logError('email-results-failed', { phase: 'write', created: summary.created, updated: summary.updated, ...errorFields(err) });
    return { ...summary, outcome: 'failed' };
  }

  log('email-results-done', { rows: summary.rows, created: summary.created, updated: summary.updated });
  return summary;
}
