// Daily run of the stewardship emails (plan.ts), on the daily cron after the renewal-due tag.
// Reads People and plans (Member Emails Off and Do Not Solicit leave people out). For each email
// due: claim it in the D1 ledger (db/stewardshipSends.ts), render it (emails.ts), send it through
// the EMAIL binding, record it sent, set the 🔒 Stewardship Email label, add a timeline entry, and
// record it written. The label is still the plan's state; the ledger is what keeps an email from
// going twice, whatever the label reads. A renewal label is cleared after a renewal (label only).
//
// - Never twice: a claim that exists is never sent again. A send whose outcome is unknown stays
//   `pending`, stops the run, and is reported `stewardship-stuck` on later runs, never resent.
// - Opt-outs first: the unsubscribe page saves each one in D1 before touching Monday; the run ticks
//   Member Emails Off and adds a timeline entry for any still open (db/stewardshipUnsubscribes.ts),
//   under `on` and `off` alike and even with send: false, and treats them as opted out meanwhile.
// - Repair: each run then finishes sends whose label or timeline write failed (state `sent`).
//   Opt-outs, repairs and sends share maxSendsPerRun (in that order); label clears are not counted.
// - Renewals: clearing a renewal or lapsed label after the person renews credits the reminders
//   and lapsed email they got (ledger `renewed_at`) and adds a "Renewed after a reminder" timeline
//   entry.
// - send: false: the run logs `stewardship-sending-off` and does nothing else after the opt-outs
//   (the cursor stays put). The unsubscribe page (mounted while the block is non-null) keeps
//   working for emails already delivered.
// - Write switch: `hold`/`unknown` skip the day; `off` finishes the opt-outs, plans the normal
//   window, logs `stewardship-would-send` and advances the cursor, touching neither the send
//   ledger, the binding nor any other Monday write, so what `off` skipped stays skipped.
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
import { errorText } from '../logSafe';
import { sandboxEmailBinding } from '../email/sandboxBinding';
import { AmbiguousWriteError, MondayApiError } from '../monday/graphql';
import { addressHash } from './addressHash';
import { readPauses } from '../db/stewardshipBounces';
import { claimSend, MAX_SEND_ATTEMPTS, markFailed, markRenewed, markUndeliverable, markSent, markWritten, releaseClaim, stuckSends, unwrittenSends, welcomeClaims, type SendKey } from '../db/stewardshipSends';
import { advanceLastGoodDay, readLastGoodDay } from '../db/stewardshipState';
import { markUnsubscribeApplied, markUnsubscribeLogged, openUnsubscribes, unappliedUnsubscribeItems, type UnsubscribeRow } from '../db/stewardshipUnsubscribes';
import { addDays, isDate, planStewardship, sendOrder, spreadOptOutsByAddress, windowFrom, type StewardshipPerson, type StewardshipWrite } from './plan';
import { preheaderText, type EmailValues, type StageKey } from './emails';
import { renderStewardshipEmail, stewardshipCopy } from './copy';
import { previewUrl } from './staffPage';
import { formatGiftDollars, formatMemberUntil } from './format';
import { sendStewardshipEmail } from './send';
import { emailSettingsUrl, unsubscribeToken, unsubscribeUrl } from './unsubscribe';

const TIME_ZONE = 'America/Los_Angeles';

// The transport's request (src/monday/graphql.ts MondayGraphQL.request), passed in.
export type StewardshipRequest = <T>(query: string, variables: Record<string, unknown>, options?: { idempotent?: boolean }) => Promise<T>;

export interface StewardshipMonday {
  readPeople(settings: StewardshipConfig): Promise<StewardshipPerson[]>;
  writeLabel(settings: StewardshipConfig, write: Pick<StewardshipWrite, 'itemId' | 'label'>): Promise<void>;
  // The unsubscribe page's one write (unsubscribe.ts): ticks Member Emails Off.
  setMemberEmailsOff(settings: StewardshipConfig, itemId: string): Promise<void>;
}

// The one person's Member Emails Off setting, read and cleared for the member portal
// (memberEmails.ts); the daily run needs neither.
export interface MemberEmailsMonday {
  setMemberEmailsOn(settings: StewardshipConfig, itemId: string): Promise<void>;
  readMemberEmailsOff(settings: StewardshipConfig, itemId: string): Promise<boolean>;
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
  // Due an email but with Member Emails Off ticked (or an open opt-out), so left out of `planned`.
  skippedOptOut: number;
  // Due an email but the address bounces (consent Cleaned), so left out of `planned`.
  skippedUndeliverable: number;
  // Due an email but the Personal Email is not one usable address, so left out of `planned`.
  skippedBadAddress: number;
  // Due an email, but their address hard-bounced or they reported an email as spam (bounces.ts).
  skippedBounced: number;
  // Opt-outs from the unsubscribe page finished this run (box ticked, timeline entry written).
  unsubscribesApplied: number;
  // Renewal or lapsed labels cleared after a renewal that followed at least one reminder or the
  // lapsed email.
  renewedAfterReminder: number;
  // Emails the provider accepted this run.
  sent: number;
  // Sends the provider refused (the row is `failed`, retried up to MAX_SEND_ATTEMPTS).
  rejected: number;
  // Of those, sends to an address on Cloudflare's suppression list (bounced or complained): never
  // retried, and noted on the person's timeline.
  suppressed: number;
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

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Monday's limit on a timeline title or summary.
const MAX_TIMELINE_TEXT = 255;

// What a send's timeline entry says (content is HTML, as journeyLog's): the preview line, the
// values the email was filled with, and a link to the copy as it reads now with the version sent,
// so staff can tell whether the words have changed since.
export function sendEntryContent(settings: StewardshipConfig, stage: StageKey, copyVersion: string | null, values: Omit<EmailValues, 'unsubscribeUrl' | 'firstName'> | null): string {
  const copy = stewardshipCopy(stage);
  const lines = [`<p>${escapeHtml(preheaderText(copy, values))}</p>`];
  const filled: string[] = [];
  if (values !== null && copy.placeholders.includes('lastGiftAmount')) filled.push(`Gift thanked for: ${values.lastGiftAmount}`);
  if (values !== null && copy.placeholders.includes('memberUntil')) filled.push(`${stage === 'lapsed' ? 'Membership ended' : 'Support active through'}: ${values.memberUntil}`);
  if (filled.length > 0) lines.push(`<p>${filled.map(escapeHtml).join('<br>')}</p>`);
  const version = copyVersion ?? 'not recorded';
  const changed = copyVersion !== null && copyVersion !== copy.version ? ' (the copy has changed since)' : '';
  lines.push(`<p>Copy version ${escapeHtml(version)}${changed}. <a href="${escapeHtml(previewUrl(settings.email.unsubscribeBaseUrl, copy.slug))}">See this email</a></p>`);
  return lines.join('');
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
// `values` is null on a repair: the row keeps no merge values, so the entry leaves them out.
interface WriteBackInfo { sentAt: string; copyVersion: string | null; values: Omit<EmailValues, 'unsubscribeUrl' | 'firstName'> | null }
async function finishWriteBack(deps: StewardshipDeps, settings: StewardshipConfig, key: SendKey, info: WriteBackInfo, nowISO: string): Promise<void> {
  const { subject, sequence } = stewardshipCopy(key.stage);
  await deps.monday.createTimelineItem({
    itemId: key.itemId, customActivityId: settings.timelineActivityId, title: subject.slice(0, MAX_TIMELINE_TEXT), summary: sequence,
    content: sendEntryContent(settings, key.stage, info.copyVersion, info.values), timestamp: info.sentAt,
  });
  await markWritten(deps.db, key, nowISO);
}

// The Monday half of a send: the label, then the timeline entry, then the row is written.
async function writeBack(deps: StewardshipDeps, settings: StewardshipConfig, key: SendKey, info: WriteBackInfo, nowISO: string): Promise<void> {
  await writeSendLabel(deps, settings, key);
  await finishWriteBack(deps, settings, key, info, nowISO);
}

// Cloudflare's answer for an address on the account's suppression list (a hard bounce or a spam
// complaint): it will never accept a send to it until the entry is removed.
const SUPPRESSED = 'E_RECIPIENT_SUPPRESSED';
// How much of a send error's message is logged and kept in stewardship_sends.error, after the code.
const MAX_ERROR_MESSAGE = 400;

function suppressedEntry(settings: StewardshipConfig, itemId: string, stage: StageKey, at: string): TimelineEntry {
  const { subject, sequence } = stewardshipCopy(stage);
  return {
    itemId, customActivityId: settings.timelineActivityId, title: `Not delivered: ${subject}`.slice(0, MAX_TIMELINE_TEXT), summary: sequence,
    content: `<p>${escapeHtml("Not sent: the Personal Email address bounced or reported an earlier email as spam, so the email service refuses it. Check the address with the person; if it's wrong, correct it on People.")}</p>`,
    timestamp: at,
  };
}

// An opt-out's timeline entry names the email whose link it came from, when known; one made by a
// signed-in member on the portal's Profile tab says so. `undoHint: false` drops the "To undo" line,
// for an entry written when the person has already turned the emails back on (memberEmails.ts).
export function unsubscribeEntry(settings: StewardshipConfig, row: UnsubscribeRow, options: { undoHint: boolean } = { undoHint: true }): TimelineEntry {
  const from = row.stage === null ? 'an unsubscribe link' : `the “${stewardshipCopy(row.stage).sequence}” email`;
  const portal = row.source === 'portal';
  const how = portal ? 'turned member emails off in the member portal' : `used ${from}`;
  const undo = options.undoHint ? ' To undo, untick Member Emails Off.' : '';
  return {
    itemId: row.itemId, customActivityId: settings.timelineActivityId, title: 'Unsubscribed from member emails',
    summary: (portal ? 'Turned member emails off in the member portal' : `From ${from}`).slice(0, MAX_TIMELINE_TEXT),
    content: `<p>${escapeHtml(`The person ${how} to stop SVBC's welcome and renewal emails, so Member Emails Off was ticked. The newsletter isn't affected.${undo}`)}</p>`,
    timestamp: row.requestedAt,
  };
}

// Finishes open opt-outs: tick (idempotent), then the timeline entry, then the row is logged.
// Returns how many of `budget` it spent; stops at an outage. Only a row that was finished spends
// budget: one whose Monday write keeps failing is tried again each day, and must not use up the
// day's sends while it does.
async function applyUnsubscribes(deps: StewardshipDeps, settings: StewardshipConfig, budget: number, summary: StewardshipSummary, log: (e: string, x?: Record<string, unknown>) => void, logError: (e: string, x: Record<string, unknown>) => void, isoNow: () => string): Promise<number> {
  let rows: UnsubscribeRow[];
  try {
    rows = await openUnsubscribes(deps.db, budget);
  } catch (err) {
    logError('stewardship-unsubscribe-read-failed', { error: errName(err) });
    return 0;
  }
  let spent = 0;
  for (const row of rows) {
    try {
      if (row.appliedAt === null) {
        try {
          await deps.monday.setMemberEmailsOff(settings, row.itemId);
        } catch (err) {
          if (!isItemGone(err)) throw err;
          // The person's item is gone: nothing to tick or log against.
          await markUnsubscribeLogged(deps.db, row, isoNow());
          spent += 1;
          log('stewardship-unsubscribe-gone', { itemId: row.itemId });
          continue;
        }
        await markUnsubscribeApplied(deps.db, row.itemId, isoNow());
      }
      await deps.monday.createTimelineItem(unsubscribeEntry(settings, row));
      await markUnsubscribeLogged(deps.db, row, isoNow());
      spent += 1;
      summary.unsubscribesApplied += 1;
      log('stewardship-unsubscribe-applied', { itemId: row.itemId, stage: row.stage });
    } catch (err) {
      summary.failed += 1;
      logError('stewardship-unsubscribe-apply-failed', { itemId: row.itemId, error: errName(err) });
      if (deps.isOutage(err)) break;
    }
  }
  return spent;
}

// After a renewal clears the label: credit the reminders and say so on the timeline. Best effort:
// the label is already cleared, so a failure here only costs the record, and is logged.
async function creditRenewal(deps: StewardshipDeps, settings: StewardshipConfig, write: StewardshipWrite, isoNow: () => string): Promise<boolean> {
  if (write.renewedAfter === undefined) return false;
  const now = isoNow();
  const credited = await markRenewed(deps.db, write.itemId, now);
  if (credited === 0) return false;
  const last = stewardshipCopy(write.renewedAfter).sequence;
  await deps.monday.createTimelineItem({
    itemId: write.itemId, customActivityId: settings.timelineActivityId, title: 'Renewed after a reminder',
    summary: `Last reminder: ${last}`,
    content: `<p>${escapeHtml(`Member Until moved past the reminder window after ${credited === 1 ? 'one reminder' : `${credited} reminders`}; the last was “${last}”. The reminder label was cleared for next year.`)}</p>`,
    timestamp: now,
  });
  return true;
}

export async function runStewardship(gate: BatchSkipContext, deps: StewardshipDeps): Promise<StewardshipSummary> {
  const { settings } = deps;
  const summary: StewardshipSummary = {
    outcome: 'done', mode: gate.mode, people: 0, planned: 0, skippedNoGift: 0, welcome: 0, renewal: 0, lapsed: 0, cleared: 0,
    skippedLabelMissing: 0, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 0, skippedBounced: 0, unsubscribesApplied: 0, renewedAfterReminder: 0, suppressed: 0,
    sent: 0, rejected: 0, stuck: 0, repaired: 0, gone: 0, failed: 0, deferred: 0, dryRun: false,
    windowFrom: '', late: 0, cursorAdvanced: false,
  };
  const log = (event: string, extra: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));
  const logError = (event: string, extra: Record<string, unknown>) =>
    console.error(JSON.stringify({ worker: 'mailchimp-sync', event, environment: gate.environment, ...extra }));
  if (settings === null) return { ...summary, outcome: 'disabled' };
  const disposition = runDisposition(gate.mode);
  if (disposition === 'skip') {
    console.warn(`mailchimp-sync stewardship (${gate.environment}): write mode is "${gate.mode}"; skipping today's run`);
    return { ...summary, outcome: 'skipped' };
  }
  const clock = deps.now ?? (() => new Date());
  const isoNow = () => clock().toISOString();
  // Opt-outs are honoured under `off` too, and with sending off: they only ever stop mail.
  let sendBudget = settings.maxSendsPerRun - await applyUnsubscribes(deps, settings, settings.maxSendsPerRun, summary, log, logError, isoNow);
  if (!settings.send) {
    log('stewardship-sending-off', { unsubscribesApplied: summary.unsubscribesApplied });
    return { ...summary, outcome: 'sending-off' };
  }
  if (deps.unsubscribeSecret === '') {
    logError('stewardship-no-secret', {});
    return { ...summary, outcome: 'skipped' };
  }
  summary.dryRun = disposition === 'dry-run';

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

  // Repair next: sends whose label or timeline write failed on an earlier run. Each repair
  // attempted spends one of maxSendsPerRun (its subrequests are most of a send's). A stage whose
  // label is missing stays owed, unread, until it exists.
  if (!summary.dryRun && sendBudget > 0) {
    let owed: Awaited<ReturnType<typeof unwrittenSends>> = [];
    try {
      owed = await unwrittenSends(deps.db, sendBudget, [...missingStages]);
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
        await finishWriteBack(deps, settings, row, { sentAt: row.sentAt ?? row.createdAt, copyVersion: row.copyVersion, values: null }, isoNow());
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
  // An opt-out saved but not yet ticked on People (Monday was down, or a hold) still stops mail.
  let pendingOptOuts = new Set<string>();
  try {
    pendingOptOuts = await unappliedUnsubscribeItems(deps.db);
  } catch (err) {
    // Unknown who opted out: send nothing today.
    logError('stewardship-unsubscribe-read-failed', { error: errName(err) });
    return { ...summary, outcome: 'read-failed' };
  }
  if (pendingOptOuts.size > 0) people = people.map((p) => (pendingOptOuts.has(p.itemId) ? { ...p, memberEmailsOff: true } : p));
  // Then per address: an opt-out on one People item stops mail to every item sharing its address.
  people = spreadOptOutsByAddress(people);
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
  const { writes: plannedWrites, skippedNoGift, skippedOptOut, skippedUndeliverable, skippedBadAddress } = planStewardship(people, {
    today, labels: p.labels, activeStatusValue: p.activeStatusValue, lifetimeTierValue: p.lifetimeTierValue,
    newMemberTypeValue: p.newMemberTypeValue, catchUpDays, renewalMonthsEarly: p.renewalMonthsEarly, termChange: p.termChange ?? null,
    renewalMinGapDays: p.renewalMinGapDays,
    from, welcomeMaxDaysLate: p.welcomeMaxDaysLate, lateWelcomes, undeliverableConsentValue: p.undeliverableConsentValue,
    lapsedStatusValue: p.lapsedStatusValue, lapsedDaysAfter: p.lapsedDaysAfter, lapsedMaxDaysAfter: p.lapsedMaxDaysAfter,
    catchUpFrom: p.catchUpFrom,
  });
  // Bounced addresses (db/stewardshipBounces.ts, filled by bounces.ts): a send is dropped when the
  // person's address as it is now hard-bounced or complained, or the person complained from any
  // address. Dropped, not deferred: it holds no cursor and claims nothing, and it comes back by
  // itself when Personal Email changes. If the pauses can't be read nothing is sent this run
  // (deferred, so the cursor holds): a paused address must not be emailed because D1 hiccuped.
  let writes = plannedWrites;
  let pausesReadFailed = false;
  if (!summary.dryRun && writes.some((w) => w.kind !== 'clear' && w.stage !== null)) {
    try {
      const pauses = await readPauses(deps.db);
      if (pauses.addressHashes.size > 0 || pauses.itemIds.size > 0) {
        const kept: StewardshipWrite[] = [];
        for (const write of writes) {
          const isSend = write.kind !== 'clear' && write.stage !== null;
          if (isSend && (pauses.itemIds.has(write.itemId) || pauses.addressHashes.has(await addressHash(deps.unsubscribeSecret, write.email)))) {
            summary.skippedBounced += 1;
            log('stewardship-skipped-bounced', { itemId: write.itemId, stage: write.stage });
          } else {
            kept.push(write);
          }
        }
        writes = kept;
      }
    } catch (err) {
      pausesReadFailed = true;
      logError('stewardship-pauses-read-failed', { error: errName(err) });
    }
  }
  summary.people = people.length;
  summary.planned = writes.length;
  summary.skippedNoGift = skippedNoGift;
  summary.skippedOptOut = skippedOptOut;
  summary.skippedUndeliverable = skippedUndeliverable;
  summary.skippedBadAddress = skippedBadAddress;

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
    if (pausesReadFailed) return false;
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
        if (!summary.dryRun) {
          try {
            if (await creditRenewal(deps, settings, write, isoNow)) summary.renewedAfterReminder += 1;
          } catch (err) {
            logError('stewardship-renewal-credit-failed', { itemId: write.itemId, error: errName(err) });
          }
        }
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

    const copyVersion = stewardshipCopy(stage).version;
    let rendered: ReturnType<typeof renderStewardshipEmail>;
    let url: string;
    // What a later bounce is matched to this send by (bounces.ts): the address is never kept.
    let sentToHash: string;
    try {
      sentToHash = await addressHash(deps.unsubscribeSecret, write.email);
      // `url` is the List-Unsubscribe header's: always the unsubscribe page, which takes a mail
      // app's one-click POST. The footer link goes to the portal's email settings once configured.
      const token = await unsubscribeToken(deps.unsubscribeSecret, write.itemId);
      url = unsubscribeUrl(settings.email.unsubscribeBaseUrl, token, stage);
      const portal = settings.email.preferencesBaseUrl ?? null;
      rendered = renderStewardshipEmail(stage, { ...values, unsubscribeUrl: portal === null ? url : emailSettingsUrl(portal, token, stage) });
    } catch (err) {
      // Nothing went out: let a later run claim it again.
      summary.failed += 1;
      retryable += 1;
      logError('stewardship-render-failed', { itemId: write.itemId, stage, error: errName(err) });
      await releaseClaim(deps.db, key).catch(() => undefined);
      continue;
    }

    let messageId: string | null;
    try {
      messageId = await sendStewardshipEmail(deps.email, settings.email, write.email, rendered, url);
    } catch (err) {
      const kind = classifySendError(err);
      const error = sendErrorCode(err) ?? errName(err);
      // The provider's own words, addresses scrubbed: the code alone rarely says what was wrong.
      const message = errorText(err).slice(0, MAX_ERROR_MESSAGE);
      const recorded = message === '' ? error : `${error}: ${message}`;
      if (kind === 'rejected') {
        summary.rejected += 1;
        logError('stewardship-send-rejected', { itemId: write.itemId, stage, error, message });
        if (error === SUPPRESSED) {
          summary.suppressed += 1;
          await markUndeliverable(deps.db, key, recorded).catch((e: unknown) => logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(e) }));
          // Best effort: staff see why nothing went, and can fix the address.
          await deps.monday.createTimelineItem(suppressedEntry(settings, write.itemId, stage, isoNow())).catch((e: unknown) =>
            logError('stewardship-write-failed', { itemId: write.itemId, stage, error: errName(e) }));
          continue;
        }
        const attempts = await markFailed(deps.db, key, recorded).catch((e: unknown) => {
          logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(e) });
          return null;
        });
        // A rejection on the last allowed attempt is never retried, so it doesn't hold the cursor.
        if (attempts === null || attempts < MAX_SEND_ATTEMPTS) retryable += 1;
        continue;
      }
      if (kind === 'stop') {
        // Not this send's fault: no attempt spent, and nothing more goes today.
        logError('stewardship-send-stopped', { itemId: write.itemId, stage, error, message });
        await releaseClaim(deps.db, key).catch((e: unknown) => logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(e) }));
        summary.deferred += work.length - i;
        break;
      }
      // It may have gone: left pending, never resent, and nothing more goes today.
      summary.failed += 1;
      logError('stewardship-send-unknown', { itemId: write.itemId, stage, error, message });
      stopAfter();
      break;
    }

    const sentAt = isoNow();
    summary.sent += 1;
    summary[sendCounter(write)] += 1;
    countLate(write);
    log('stewardship-sent', { itemId: write.itemId, stage });
    try {
      await markSent(deps.db, key, sentAt, copyVersion, { messageId, addressHash: sentToHash });
    } catch (err) {
      // Sent but still pending: reported stuck later, never resent. D1 is failing, so stop.
      logError('stewardship-record-failed', { itemId: write.itemId, stage, error: errName(err) });
      stopAfter();
      break;
    }
    try {
      await writeBack(deps, settings, key, { sentAt, copyVersion, values }, isoNow());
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

export function createStewardshipMonday(request: StewardshipRequest): StewardshipRunMonday & MemberEmailsMonday {
  return {
    async readPeople(settings) {
      const c = settings.columns;
      const columnIds = [c.email, c.label, c.membershipStatus, c.membershipTier, c.memberType, c.memberSince, c.memberUntil, c.hasActiveRecurringGift, c.doNotSolicit, c.lastGiftAmount, c.firstName, c.memberEmailsOff, c.emailConsent, ...(c.lastGiftDate ? [c.lastGiftDate] : [])];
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
            lastGiftDate: c.lastGiftDate ? text(c.lastGiftDate) : '',
            emailConsent: text(c.emailConsent),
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
    async setMemberEmailsOn(settings, itemId) {
      // null clears a checkbox; { checked: 'false' } is not a value Monday accepts.
      await request(
        'mutation ($b: ID!, $i: ID!, $v: JSON!) { change_multiple_column_values(board_id: $b, item_id: $i, column_values: $v) { id } }',
        { b: settings.boardId, i: itemId, v: JSON.stringify({ [settings.columns.memberEmailsOff]: null }) },
      );
    },
    async readMemberEmailsOff(settings, itemId) {
      const data = await request<{ items: { column_values: { id: string; text: string | null }[] }[] }>(
        'query ($i: [ID!], $c: [String!]) { items(ids: $i) { column_values(ids: $c) { id text } } }',
        { i: [itemId], c: [settings.columns.memberEmailsOff] },
      );
      const item = data.items?.[0];
      if (item === undefined) throw new Error(`stewardship: person ${itemId} is not readable`);
      return (item.column_values[0]?.text ?? '').trim() !== '';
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
