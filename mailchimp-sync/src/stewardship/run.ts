// Daily run of the stewardship emails (plan.ts), on the daily cron after the renewal-due tag.
// Reads People and plans (Member Emails Off and Do Not Solicit leave people out). For each email
// due: claim it in the D1 ledger (db/stewardshipSends.ts), render it (emails.ts), send it through
// the EMAIL binding, record it sent, set the 🔒 Stewardship Email label, add a timeline entry, and
// record it written. The label is still the plan's state; the ledger is what keeps an email from
// going twice, whatever the label reads. A renewal label is cleared after a renewal (label only).
//
// - Never twice: a claim that exists is never sent again. A send whose outcome is unknown stays
//   `pending`, stops the run, and is reported `stewardship-stuck` on later runs, never resent.
// - Repair: each run first finishes sends whose label or timeline write failed (state `sent`).
//   Repairs and sends share maxSendsPerRun (repairs first); label clears are not counted.
// - send: false: the run logs `stewardship-sending-off` and does nothing else. The unsubscribe
//   page (mounted while the block is non-null) keeps working for emails already delivered.
// - Write switch: `hold`/`unknown` skip the day; `off` plans the normal window, logs
//   `stewardship-would-send` and advances the cursor (its only D1 statement), touching neither the
//   ledger, the binding nor Monday, so what `off` skipped stays skipped.
// - Cursor (db/stewardshipState.ts): the window runs from the day after the last good day
//   (plan.ts windowFrom; `catchUpFrom` before the first), so a run after a gap catches up. It
//   advances to today always under `off`, and otherwise only when the run settled: nothing
//   deferred (cap, outage, stop, D1) and no send this run rejected or failed to render. A cursor
//   read failure plans the normal window and keeps the cursor. Welcome 1s claimed more than
//   1 + catchUpDays days after Member Since are late, and get no welcome 2; if those claims can't
//   be read, no welcome 2 goes that run.
// - No unsubscribe secret: nothing is sent (an email without a working opt-out must not go out).
// - Missing label: each run first reads the Stewardship Email column's labels. Monday's
//   change_multiple_column_values won't create one, so a stage whose configured label isn't on the
//   board would send and then fail its label write every day. Such a stage is held back
//   (`stewardship-label-missing`, `skippedLabelMissing`): its repairs wait, a lapsed email is
//   dropped for the day (it ignores the cursor, so it goes once the label exists), and any other
//   stage's sends are deferred, holding the cursor so they catch up then. A failed read runs as before.
// - Logs carry item ids, stages, counts and error names or codes only, never an address or name.
import { runDisposition, type WriteMode } from '../flags';
import type { BatchSkipContext } from '../writeSwitch';
import type { StewardshipConfig } from '../types';
import type { Environment } from '../environment';
import type { TimelineEntry } from '../journeyLog/monday';
import { todayIn } from '../renewalDue/plan';
import { classifySendError, sendErrorCode } from '../email/sendErrors';
import { sandboxEmailBinding } from '../email/sandboxBinding';
import { AmbiguousWriteError, MondayApiError } from '../monday/graphql';
import { claimSend, markFailed, markSent, markWritten, releaseClaim, stuckSends, unwrittenSends, welcomeClaims, type SendKey } from '../db/stewardshipSends';
import { advanceLastGoodDay, readLastGoodDay } from '../db/stewardshipState';
import { addDays, isDate, planStewardship, sendOrder, windowFrom, type StewardshipPerson, type StewardshipWrite } from './plan';
import { renderStewardshipEmail, STEWARDSHIP_STAGES, type EmailValues, type StageKey } from './emails';
import { formatGiftDollars, formatMemberUntil } from './format';
import { sendStewardshipEmail } from './send';
import { unsubscribeToken, unsubscribeUrl } from './unsubscribe';

const TIME_ZONE = 'America/Los_Angeles';

// The transport's request (src/monday/graphql.ts MondayGraphQL.request), passed in.
export type StewardshipRequest = <T>(query: string, variables: Record<string, unknown>, options?: { idempotent?: boolean }) => Promise<T>;

export interface StewardshipMonday {
  readPeople(settings: StewardshipConfig): Promise<StewardshipPerson[]>;
  writeLabel(settings: StewardshipConfig, write: Pick<StewardshipWrite, 'itemId' | 'label'>): Promise<void>;
  // The unsubscribe page's one write (unsubscribe.ts): ticks Member Emails Off.
  setMemberEmailsOff(settings: StewardshipConfig, itemId: string): Promise<void>;
}

export type StewardshipRunMonday = StewardshipMonday & {
  createTimelineItem(entry: TimelineEntry): Promise<string>;
  // The Stewardship Email column's status labels, by text.
  readLabels(settings: StewardshipConfig): Promise<string[]>;
};

export interface StewardshipDeps {
  settings: StewardshipConfig | null;
  monday: StewardshipRunMonday;
  db: D1Database;
  // The EMAIL binding; in the sandbox, wrapped by stewardshipEmailBinding.
  email: SendEmail;
  // STEWARDSHIP_UNSUBSCRIBE_SECRET; '' sends nothing.
  unsubscribeSecret: string;
  isOutage: (err: unknown) => boolean;
  now?: () => Date;
}

export interface StewardshipSummary {
  outcome: 'disabled' | 'sending-off' | 'skipped' | 'read-failed' | 'done';
  mode: WriteMode;
  people: number;
  planned: number;
  // Due an email but with no gift on record, so left out of `planned`.
  skippedNoGift: number;
  // Emails sent (or, under off, that would be) and labels cleared. `renewal` is the reminders
  // only; the lapsed email counts under `lapsed`.
  welcome: number;
  renewal: number;
  lapsed: number;
  cleared: number;
  // Sends held back because their stage's label isn't on the board. A lapsed one is only counted
  // here; any other is also in `deferred`, so it holds the cursor.
  skippedLabelMissing: number;
  // Due an email but with Member Emails Off ticked, so left out of `planned`.
  skippedOptOut: number;
  // Emails the provider accepted this run.
  sent: number;
  // Sends the provider refused (the row is `failed`, retried up to MAX_SEND_ATTEMPTS).
  rejected: number;
  // Claims left pending over an hour: may have gone, never resent; a person looks.
  stuck: number;
  // Earlier sends whose label and timeline entry this run wrote.
  repaired: number;
  // Earlier sends whose People item is gone: nothing left to write, so settled as written.
  gone: number;
  // Writes that failed: a clear, a missing merge value, a send of unknown outcome, a repair.
  failed: number;
  deferred: number;
  dryRun: boolean;
  // The window's first day, YYYY-MM-DD ('' when the run stopped before planning).
  windowFrom: string;
  // Sends (or, under off, would-sends) whose due date came before today less catchUpDays; never
  // the lapsed email, which ignores the window.
  late: number;
  // The cursor moved to today at the end of this run.
  cursorAdvanced: boolean;
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'UnknownError');

// Monday's answer for an item id that doesn't exist (deleted, or never there): the codes
// funraise-sync/src/errors.ts treats as terminal for an item. A write that may have committed
// (AmbiguousWriteError) is never read as gone.
const ITEM_GONE_CODES = new Set(['InvalidItemIdException', 'ResourceNotFoundException']);
export function isItemGone(err: unknown): boolean {
  return err instanceof MondayApiError && !(err instanceof AmbiguousWriteError) && ITEM_GONE_CODES.has(err.code ?? '');
}

// The EMAIL binding the run sends through: in the sandbox every send goes to the sink instead.
export function stewardshipEmailBinding(environment: Environment, binding: SendEmail, settings: StewardshipConfig): SendEmail {
  if (environment !== 'sandbox') return binding;
  const sink = settings.email.sandboxSink;
  if (sink === null) throw new Error('stewardship: the sandbox needs stewardship.email.sandboxSink');
  return sandboxEmailBinding(binding, sink);
}

// The email's merge values, formatted; null when one the email names is missing (a welcome with
// no gift, a renewal with no Member Until). A blank first name is fine ("Dear Friend,").
export function emailValues(write: StewardshipWrite): Omit<EmailValues, 'unsubscribeUrl'> | null {
  const values = {
    firstName: write.firstName.trim(),
    lastGiftAmount: formatGiftDollars(write.lastGiftAmount),
    memberUntil: formatMemberUntil(write.memberUntil),
  };
  if (write.kind === 'welcome' && values.lastGiftAmount === '') return null;
  if (write.kind === 'renewal' && values.memberUntil === '') return null;
  // The lapsed email names the last gift too (the plan leaves out anyone without one).
  if (write.stage === 'lapsed' && values.lastGiftAmount === '') return null;
  return values;
}

function stageInfo(stage: StageKey): { subject: string; sequence: string } {
  const info = STEWARDSHIP_STAGES.find((s) => s.key === stage);
  if (info === undefined) throw new Error(`stewardship: unknown stage ${stage}`);
  return info;
}

// The summary counter a send goes under.
const sendCounter = (write: StewardshipWrite): 'welcome' | 'renewal' | 'lapsed' =>
  write.stage === 'lapsed' ? 'lapsed' : write.kind === 'welcome' ? 'welcome' : 'renewal';

// A status column's label texts, from its settings_str: Monday's classic `{"labels":{"0":"…"}}`
// map, or an array of strings or `{label}`/`{name}` objects. Throws on unreadable settings.
export function statusLabels(settingsStr: string): string[] {
  const parsed = JSON.parse(settingsStr) as { labels?: unknown } | null;
  const labels = parsed?.labels ?? {};
  const list: unknown[] = Array.isArray(labels)
    ? labels.map((l: unknown) => (typeof l === 'string' ? l : (l as { label?: unknown; name?: unknown } | null)?.label ?? (l as { name?: unknown } | null)?.name))
    : typeof labels === 'object' && labels !== null ? Object.values(labels) : [];
  return list.filter((l): l is string => typeof l === 'string' && l.trim() !== '');
}

const writeSendLabel = (deps: StewardshipDeps, settings: StewardshipConfig, key: SendKey) =>
  deps.monday.writeLabel(settings, { itemId: key.itemId, label: settings.plan.labels[key.stage] });

// After the label: the timeline entry, then the row is written.
async function finishWriteBack(deps: StewardshipDeps, settings: StewardshipConfig, key: SendKey, sentAt: string, nowISO: string): Promise<void> {
  const { subject, sequence } = stageInfo(key.stage);
  await deps.monday.createTimelineItem({
    itemId: key.itemId, customActivityId: settings.timelineActivityId, title: subject, summary: sequence, content: '', timestamp: sentAt,
  });
  await markWritten(deps.db, key, nowISO);
}

// The Monday half of a send: the label, then the timeline entry, then the row is written.
async function writeBack(deps: StewardshipDeps, settings: StewardshipConfig, key: SendKey, sentAt: string, nowISO: string): Promise<void> {
  await writeSendLabel(deps, settings, key);
  await finishWriteBack(deps, settings, key, sentAt, nowISO);
}

export async function runStewardship(gate: BatchSkipContext, deps: StewardshipDeps): Promise<StewardshipSummary> {
  const { settings } = deps;
  const summary: StewardshipSummary = {
    outcome: 'done', mode: gate.mode, people: 0, planned: 0, skippedNoGift: 0, welcome: 0, renewal: 0, lapsed: 0, cleared: 0,
    skippedLabelMissing: 0, skippedOptOut: 0,
    sent: 0, rejected: 0, stuck: 0, repaired: 0, gone: 0, failed: 0, deferred: 0, dryRun: false,
    windowFrom: '', late: 0, cursorAdvanced: false,
  };
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));
  const logError = (event: string, extra: Record<string, unknown>) =>
    console.error(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));
  if (settings === null) return { ...summary, outcome: 'disabled' };
  if (!settings.send) {
    log('stewardship-sending-off');
    return { ...summary, outcome: 'sending-off' };
  }
  const disposition = runDisposition(gate.mode);
  if (disposition === 'skip') {
    console.warn(`mailchimp-sync stewardship (${gate.environment}): write mode is "${gate.mode}"; skipping today's run`);
    return { ...summary, outcome: 'skipped' };
  }
  if (deps.unsubscribeSecret === '') {
    logError('stewardship-no-secret', {});
    return { ...summary, outcome: 'skipped' };
  }
  summary.dryRun = disposition === 'dry-run';
  const clock = deps.now ?? (() => new Date());
  const isoNow = () => clock().toISOString();

  // Stages whose configured label isn't on the board: their label write would fail after the
  // email went, so they wait. A failed read holds nothing back (not worth stopping every email).
  const missingStages = new Set<StageKey>();
  try {
    const onBoard = new Set(await deps.monday.readLabels(settings));
    for (const [stage, label] of Object.entries(settings.plan.labels) as [StageKey, string][]) {
      if (onBoard.has(label)) continue;
      missingStages.add(stage);
      logError('stewardship-label-missing', { stage });
    }
  } catch (err) {
    logError('stewardship-labels-read-failed', { error: errName(err) });
  }

  // Repair first: sends whose label or timeline write failed on an earlier run. Each repair
  // attempted spends one of maxSendsPerRun (its subrequests are most of a send's). A stage whose
  // label is missing stays owed, unread, until it exists.
  let sendBudget = settings.maxSendsPerRun;
  if (!summary.dryRun) {
    let owed: Awaited<ReturnType<typeof unwrittenSends>> = [];
    try {
      owed = await unwrittenSends(deps.db, settings.maxSendsPerRun, [...missingStages]);
    } catch (err) {
      logError('stewardship-repair-failed', { error: errName(err) });
    }
    for (const row of owed) {
      sendBudget -= 1;
      try {
        try {
          await writeSendLabel(deps, settings, row);
        } catch (labelErr) {
          if (!isItemGone(labelErr)) throw labelErr;
          // The label write found no such item: deleted, nothing left to show, so settle the row.
          // Only the label write counts: a timeline write failing that way comes just after a
          // label write that found the item, so it stays owed.
          await markWritten(deps.db, row, isoNow());
          summary.gone += 1;
          log('stewardship-repair-gone', { itemId: row.itemId, stage: row.stage });
          continue;
        }
        await finishWriteBack(deps, settings, row, row.sentAt ?? row.createdAt, isoNow());
        summary.repaired += 1;
        log('stewardship-repaired', { itemId: row.itemId, stage: row.stage });
      } catch (err) {
        // Left `sent`: the next run tries again.
        logError('stewardship-repair-failed', { itemId: row.itemId, stage: row.stage, error: errName(err) });
        summary.failed += 1;
        if (deps.isOutage(err)) break;
      }
    }
  }

  let people: StewardshipPerson[];
  try {
    people = await deps.monday.readPeople(settings);
  } catch (err) {
    console.error(`mailchimp-sync stewardship (${gate.environment}): the People read failed; nothing sent today: ${errName(err)}`);
    return { ...summary, outcome: 'read-failed' };
  }
  const today = todayIn(TIME_ZONE, clock());
  const { catchUpDays } = settings.plan;
  const normalFrom = addDays(today, -catchUpDays);

  // The window: from the day after the last good run. Under off, and when the cursor can't be
  // read, the normal window (and a failed read keeps the cursor where it is).
  let from = normalFrom;
  let cursorReadFailed = false;
  if (!summary.dryRun) {
    try {
      from = windowFrom(await readLastGoodDay(deps.db), settings.plan.catchUpFrom, today, catchUpDays);
    } catch (err) {
      cursorReadFailed = true;
      logError('stewardship-cursor-read-failed', { error: errName(err) });
    }
  }
  summary.windowFrom = from;

  // Welcome 1s claimed late, by SVBC-time claim date: these people get no welcome 2. createdAt is
  // the latest claim (claimSend rewrites it on a retry), so a retried welcome counts from the
  // retry; that only errs towards calling it late. If the read fails, no welcome 2 goes this run
  // (deferred, so the cursor stays; welcome 2's catchUpDays window lets a later run send it).
  const lateWelcomes = new Set<string>();
  let welcomeReadFailed = false;
  if (!summary.dryRun) {
    try {
      for (const claim of await welcomeClaims(deps.db)) {
        const claimed = new Date(claim.createdAt);
        if (!isDate(claim.cycleKey) || Number.isNaN(claimed.getTime())) continue;
        if (todayIn(TIME_ZONE, claimed) > addDays(claim.cycleKey, 1 + catchUpDays)) lateWelcomes.add(`${claim.itemId}:${claim.cycleKey}`);
      }
    } catch (err) {
      welcomeReadFailed = true;
      logError('stewardship-welcome-read-failed', { error: errName(err) });
    }
  }

  const p = settings.plan;
  const { writes, skippedNoGift, skippedOptOut } = planStewardship(people, {
    today, labels: p.labels, activeStatusValue: p.activeStatusValue, lifetimeTierValue: p.lifetimeTierValue,
    newMemberTypeValue: p.newMemberTypeValue, catchUpDays, renewalMonthsEarly: p.renewalMonthsEarly,
    renewalMinGapDays: p.renewalMinGapDays,
    from, welcomeMaxDaysLate: p.welcomeMaxDaysLate, lateWelcomes,
    lapsedStatusValue: p.lapsedStatusValue, lapsedDaysAfter: p.lapsedDaysAfter, lapsedMaxDaysAfter: p.lapsedMaxDaysAfter,
    catchUpFrom: p.catchUpFrom,
  });
  summary.people = people.length;
  summary.planned = writes.length;
  summary.skippedNoGift = skippedNoGift;
  summary.skippedOptOut = skippedOptOut;

  // Clears always run (one label write each, bounded by the plan); sends get what the repairs
  // left of maxSendsPerRun, on-time first and then late by soonest limit (plan.ts sendOrder), and
  // the rest wait for tomorrow. A send whose label is missing waits too; a lapsed one is dropped
  // instead of deferred, since it ignores the cursor and holding the cursor would hold every stage.
  let sendsLeft = Math.max(sendBudget, 0);
  let droppedLapsed = 0;
  const work = sendOrder(writes, { today, catchUpDays, welcomeMaxDaysLate: p.welcomeMaxDaysLate, lapsedMaxDaysAfter: p.lapsedMaxDaysAfter }).filter((w) => {
    if (w.kind === 'clear' || w.stage === null) return true;
    if (missingStages.has(w.stage)) {
      summary.skippedLabelMissing += 1;
      if (w.stage === 'lapsed') droppedLapsed += 1;
      return false;
    }
    if (welcomeReadFailed && w.stage === 'welcome3Weeks') return false;
    if (sendsLeft === 0) return false;
    sendsLeft -= 1;
    return true;
  });
  summary.deferred = writes.length - work.length - droppedLapsed;
  // Sends this run that a later run will try again (rejected, or failed to render): they hold the
  // cursor. A missing merge value or a send of unknown outcome is never retried, so doesn't.
  let retryable = 0;
  // The lapsed email ignores the window by design (due up to lapsedMaxDaysAfter), so it is never late.
  const countLate = (write: StewardshipWrite) => { if (write.stage !== 'lapsed' && write.due < normalFrom) summary.late += 1; };
  for (let i = 0; i < work.length; i += 1) {
    const write = work[i]!;
    // Everything after this write waits for tomorrow.
    const stopAfter = () => { summary.deferred += work.length - i - 1; };

    if (write.kind === 'clear' || write.stage === null) {
      try {
        if (!summary.dryRun) await deps.monday.writeLabel(settings, write);
        summary.cleared += 1;
        log(summary.dryRun ? 'stewardship-would-set' : 'stewardship-set', { itemId: write.itemId, label: write.label });
      } catch (err) {
        if (deps.isOutage(err)) {
          summary.deferred += work.length - i;
          break;
        }
        summary.failed += 1;
        logError('stewardship-failed', { itemId: write.itemId, error: errName(err) });
      }
      continue;
    }

    const stage = write.stage;
    const values = emailValues(write);
    if (values === null) {
      summary.failed += 1;
      logError('stewardship-missing-value', { itemId: write.itemId, stage });
      continue;
    }
    if (summary.dryRun) {
      summary[sendCounter(write)] += 1;
      countLate(write);
      log('stewardship-would-send', { itemId: write.itemId, stage });
      continue;
    }

    const key: SendKey = { itemId: write.itemId, stage, cycleKey: write.cycleKey };
    let claim: 'claimed' | 'exists';
    try {
      claim = await claimSend(deps.db, key, isoNow());
    } catch (err) {
      // D1 is failing: nothing can be claimed, so nothing is sent.
      logError('stewardship-claim-failed', { itemId: write.itemId, stage, error: errName(err) });
      summary.deferred += work.length - i;
      break;
    }
    if (claim === 'exists') {
      log('stewardship-already-claimed', { itemId: write.itemId, stage });
      continue;
    }

    let rendered: ReturnType<typeof renderStewardshipEmail>;
    let url: string;
    try {
      url = unsubscribeUrl(settings.email.unsubscribeBaseUrl, await unsubscribeToken(deps.unsubscribeSecret, write.itemId));
      rendered = renderStewardshipEmail(stage, { ...values, unsubscribeUrl: url });
    } catch (err) {
      // Nothing went out: let a later run claim it again.
      summary.failed += 1;
      retryable += 1;
      logError('stewardship-render-failed', { itemId: write.itemId, stage, error: errName(err) });
      await releaseClaim(deps.db, key).catch(() => undefined);
      continue;
    }

    try {
      await sendStewardshipEmail(deps.email, settings.email, write.email, rendered, url);
    } catch (err) {
      const kind = classifySendError(err);
      const error = sendErrorCode(err) ?? errName(err);
      if (kind === 'rejected') {
        summary.rejected += 1;
        retryable += 1;
        logError('stewardship-send-rejected', { itemId: write.itemId, stage, error });
        await markFailed(deps.db, key, error).catch((e: unknown) => logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(e) }));
        continue;
      }
      if (kind === 'stop') {
        // Not this send's fault: no attempt spent, and nothing more goes today.
        logError('stewardship-send-stopped', { itemId: write.itemId, stage, error });
        await releaseClaim(deps.db, key).catch((e: unknown) => logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(e) }));
        summary.deferred += work.length - i;
        break;
      }
      // It may have gone: left pending, never resent, and nothing more goes today.
      summary.failed += 1;
      logError('stewardship-send-unknown', { itemId: write.itemId, stage, error });
      stopAfter();
      break;
    }

    const sentAt = isoNow();
    summary.sent += 1;
    summary[sendCounter(write)] += 1;
    countLate(write);
    log('stewardship-sent', { itemId: write.itemId, stage });
    try {
      await markSent(deps.db, key, sentAt);
    } catch (err) {
      // Sent but still pending: reported stuck later, never resent. D1 is failing, so stop.
      logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(err) });
      stopAfter();
      break;
    }
    try {
      await writeBack(deps, settings, key, sentAt, isoNow());
    } catch (err) {
      // Left `sent`: the next run's repair writes the label and timeline entry.
      logError('stewardship-write-failed', { itemId: write.itemId, stage, error: errName(err) });
      if (deps.isOutage(err)) {
        stopAfter();
        break;
      }
    }
  }

  if (!summary.dryRun) {
    try {
      for (const row of await stuckSends(deps.db)) {
        summary.stuck += 1;
        logError('stewardship-stuck', { itemId: row.itemId, stage: row.stage, cycleKey: row.cycleKey });
      }
    } catch (err) {
      logError('stewardship-stuck-read-failed', { error: errName(err) });
    }
  }

  // Settled: nothing left for a later run, so tomorrow's window can start after today. Under off
  // it always advances (off = drop): would-sends the cap deferred must not be caught up on `on`.
  if (summary.dryRun || (summary.deferred === 0 && retryable === 0 && !cursorReadFailed)) {
    try {
      await advanceLastGoodDay(deps.db, today, isoNow());
      summary.cursorAdvanced = true;
    } catch (err) {
      logError('stewardship-cursor-write-failed', { error: errName(err) });
    }
  }
  log('stewardship-run', { today, ...summary });
  return summary;
}

const PAGE = 500;
const ITEM_FIELDS = 'cursor items { id column_values(ids: $columnIds) { id text ... on EmailValue { email } } }';
interface ItemsPage { cursor: string | null; items: { id: string; column_values: { id: string; text: string | null; email?: string | null }[] }[] }

export function createStewardshipMonday(request: StewardshipRequest): StewardshipRunMonday {
  return {
    async readPeople(settings) {
      const c = settings.columns;
      const columnIds = [c.email, c.label, c.membershipStatus, c.membershipTier, c.memberType, c.memberSince, c.memberUntil, c.hasActiveRecurringGift, c.doNotSolicit, c.lastGiftAmount, c.firstName, c.memberEmailsOff];
      const first = await request<{ boards: { items_page: ItemsPage }[] }>(
        `query ($boardId: ID!, $columnIds: [String!]) { boards(ids: [$boardId]) { items_page(limit: ${PAGE}) { ${ITEM_FIELDS} } } }`,
        { boardId: settings.boardId, columnIds },
      );
      const firstPage = first.boards?.[0]?.items_page;
      if (firstPage === undefined) throw new Error(`stewardship: board ${settings.boardId} is not readable`);
      let page: ItemsPage = firstPage;
      const people: StewardshipPerson[] = [];
      for (;;) {
        for (const item of page.items) {
          const byId = new Map(item.column_values.map((cv) => [cv.id, cv]));
          // A mistyped config id comes back as no column value at all.
          for (const id of columnIds) if (!byId.has(id)) throw new Error(`stewardship: board ${settings.boardId} has no column "${id}"`);
          const text = (id: string) => (byId.get(id)!.text ?? '').trim();
          people.push({
            itemId: item.id,
            email: (byId.get(c.email)!.email || text(c.email)).trim(),
            firstName: text(c.firstName),
            memberEmailsOff: text(c.memberEmailsOff) !== '',
            label: text(c.label),
            membershipStatus: text(c.membershipStatus),
            membershipTier: text(c.membershipTier),
            memberType: text(c.memberType),
            memberSince: text(c.memberSince),
            memberUntil: text(c.memberUntil),
            hasActiveRecurringGift: text(c.hasActiveRecurringGift) !== '',
            doNotSolicit: text(c.doNotSolicit) !== '',
            lastGiftAmount: text(c.lastGiftAmount),
          });
        }
        if (page.cursor === null) break;
        const next: { next_items_page: ItemsPage } = await request<{ next_items_page: ItemsPage }>(
          `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: ${PAGE}, cursor: $cursor) { ${ITEM_FIELDS} } }`,
          { cursor: page.cursor, columnIds },
        );
        page = next.next_items_page;
      }
      return people;
    },
    async readLabels(settings) {
      const data = await request<{ boards: { columns: { settings_str: string }[] }[] }>(
        'query ($b: [ID!], $c: [String!]) { boards(ids: $b) { columns(ids: $c) { settings_str } } }',
        { b: [settings.boardId], c: [settings.columns.label] },
      );
      const column = data.boards?.[0]?.columns?.[0];
      if (column === undefined) throw new Error(`stewardship: board ${settings.boardId} has no column "${settings.columns.label}"`);
      return statusLabels(column.settings_str);
    },
    async writeLabel(settings, write) {
      // A label by its text; an empty string clears the column.
      const value = write.label === '' ? '' : { label: write.label };
      await request(
        'mutation ($b: ID!, $i: ID!, $v: JSON!) { change_multiple_column_values(board_id: $b, item_id: $i, column_values: $v) { id } }',
        { b: settings.boardId, i: write.itemId, v: JSON.stringify({ [settings.columns.label]: value }) },
      );
    },
    async setMemberEmailsOff(settings, itemId) {
      await request(
        'mutation ($b: ID!, $i: ID!, $v: JSON!) { change_multiple_column_values(board_id: $b, item_id: $i, column_values: $v) { id } }',
        { b: settings.boardId, i: itemId, v: JSON.stringify({ [settings.columns.memberEmailsOff]: { checked: 'true' } }) },
      );
    },
    async createTimelineItem(entry) {
      const data = await request<{ create_timeline_item: { id: string } }>(
        `mutation ($itemId: ID!, $customActivityId: String!, $title: String!, $summary: String, $content: String, $timestamp: ISO8601DateTime!) {
          create_timeline_item(item_id: $itemId, custom_activity_id: $customActivityId, title: $title, summary: $summary, content: $content, timestamp: $timestamp) { id }
        }`,
        { ...entry },
        // Not idempotent: a create that may have committed throws rather than retrying into a
        // duplicate entry. The row stays `sent`, and the next run's repair is the rare duplicate.
        { idempotent: false },
      );
      return data.create_timeline_item.id;
    },
  };
}
