// The six-hourly consent sync (spec docs/superpowers/specs/2026-11-16-mailchimp-consent-columns-
// design.md): read every Mailchimp member's status, read each configured board's address and
// consent columns, and write only the consent values that differ. Stateless: a failed run, board
// or item is simply redone by the next run, so there is no cursor.
//
// Logs carry board names, column and item ids and counts only; never an address or a name.
import { runDisposition, type WriteMode } from '../flags';
import { dryRunConsentMonday, type BatchSkipContext } from '../writeSwitch';
import type { Config } from '../types';
import { applyGuard, planBoard, summarize, toWrites, type ConsentChange } from './plan';
import { ConsentShortReadError, type ConsentMonday } from './sources';
import { redactEmails } from '../logSafe';

// Every 6 hours (00:05, 06:05, 12:05, 18:05 UTC). It was hourly until 2026-12-22: a run reads about
// 25,000 items whether or not anything changed, about 74 Monday calls, so 24 a day was the biggest
// single use of the account's daily API limit.
export const CONSENT_CRON = '5 */6 * * *';

// The platform cancels a cron invocation at 15 minutes of wall time, before its log line or
// alert. Writes stop at 12 minutes from the start of the run (Monday paces them at roughly 2 items
// a second, so ~1,500 items fit after the reads) and the rest wait for the next run.
export const CONSENT_WRITE_BUDGET_MS = 12 * 60_000;

export interface ConsentRunDeps {
  config: Config;
  monday: ConsentMonday;
  readStatuses: () => Promise<Map<string, string>>;
  alert: (text: string) => Promise<void>;
  now?: () => number;
}

export interface ConsentRunSummary {
  outcome: 'disabled' | 'skipped' | 'short-read' | 'read-failed' | 'done';
  mode: WriteMode;
  // Items read, by board name.
  items: Record<string, number>;
  // Changes planned (written, dry-run or held), by board, column and transition.
  transitions: Record<string, number>;
  // Sendable changes held by the cap.
  held: number;
  written: number;
  failed: number;
  // Boards whose read failed; the others still ran.
  failedBoards: string[];
  // Writes stopped at CONSENT_WRITE_BUDGET_MS; the unwritten items count in `failed`.
  timedOut: boolean;
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'UnknownError');
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export async function runConsentSync(gate: BatchSkipContext, deps: ConsentRunDeps): Promise<ConsentRunSummary> {
  const { config } = deps;
  const deadline = (deps.now ?? Date.now)() + CONSENT_WRITE_BUDGET_MS;
  const summary: ConsentRunSummary = { outcome: 'done', mode: gate.mode, items: {}, transitions: {}, held: 0, written: 0, failed: 0, failedBoards: [], timedOut: false };
  const prefix = `mailchimp-sync consent (${gate.environment}):`;

  if (!config.consent.enabled) {
    console.log('mailchimp-sync consent: consent.enabled is false; skipping');
    return { ...summary, outcome: 'disabled' };
  }
  const disposition = runDisposition(gate.mode);
  if (disposition === 'skip') {
    console.warn(`mailchimp-sync consent: write mode is "${gate.mode}"; skipping the consent run`);
    return { ...summary, outcome: 'skipped' };
  }

  let statuses: Map<string, string>;
  try {
    statuses = await deps.readStatuses();
  } catch (err) {
    // A member missing from the read would plan as "Not in Mailchimp"; write nothing at all. Any
    // other failure (a 5xx page, a rotated key) also alerts: the sponsor send trusts these
    // columns, so a sync failing every run must not be silent.
    const shortRead = err instanceof ConsentShortReadError;
    const reason = shortRead ? `the Mailchimp read came back short (${err.message})` : `the Mailchimp read failed (${errName(err)}: ${redactEmails(errText(err))})`;
    const text = `${prefix} ${reason}; nothing written this run`;
    console.error(text);
    await deps.alert(text);
    return { ...summary, outcome: shortRead ? 'short-read' : 'read-failed' };
  }

  const changes: ConsentChange[] = [];
  for (const board of config.consent.boards) {
    try {
      const items = await deps.monday.readBoard(board);
      summary.items[board.name] = items.length;
      changes.push(...planBoard(board, items, statuses));
    } catch (err) {
      summary.failedBoards.push(board.name);
      console.error(JSON.stringify({ worker: 'mailchimp-sync', event: 'consent-board-failed', environment: gate.environment, board: board.name, boardId: board.boardId, error: errName(err) }));
    }
  }
  summary.transitions = summarize(changes);

  const { allowed, held, tripped } = applyGuard(changes, config.consent.maxChangesPerRun);
  summary.held = held.length;
  if (tripped) {
    const text = `${prefix} ${held.length} changes toward a sendable value exceed consent.maxChangesPerRun (${config.consent.maxChangesPerRun}); held them and wrote only the ${allowed.length} opt-outs. Transitions: ${JSON.stringify(summarize(held))}`;
    console.error(text);
    await deps.alert(text);
  }

  const monday = disposition === 'dry-run' ? dryRunConsentMonday(deps.monday, { ...gate, deliveryId: 'consent-cron' }) : deps.monday;
  const writes = toWrites(allowed);
  if (writes.length > 0) {
    const result = await monday.writeConsent(writes, { deadline });
    summary.written = result.written;
    summary.failed = result.failedItemIds.length;
    summary.timedOut = result.timedOut === true;
    if (result.failedItemIds.length > 0) {
      console.error(JSON.stringify({ worker: 'mailchimp-sync', event: 'consent-writes-failed', environment: gate.environment, itemIds: result.failedItemIds }));
    }
  }

  if (summary.failedBoards.length > 0 || summary.failed > 0) {
    const parts = [
      ...(summary.failedBoards.length > 0 ? [`could not read ${summary.failedBoards.join(', ')}`] : []),
      ...(summary.timedOut ? [`the run reached its write budget (${CONSENT_WRITE_BUDGET_MS / 60_000} minutes) with ${summary.failed} items unwritten`]
        : summary.failed > 0 ? [`${summary.failed} item writes failed`] : []),
    ];
    await deps.alert(`${prefix} ${parts.join('; ')}; the next run, within 6 hours, retries (see the consent-run log line)`);
  }

  console.log(JSON.stringify({ worker: 'mailchimp-sync', event: 'consent-run', environment: gate.environment, ...summary }));
  return summary;
}
