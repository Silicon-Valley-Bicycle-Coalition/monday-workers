// The request consumer: builds the member list for the date on a Member List Requests item and
// puts it back on the item as two CSV files (members with an email, in Election Runner's voter
// format, and members without one), with the counts. Never logs a name or an email: People's
// item ids and counts only.
import type { MemberListConfig } from '../config';
import { messageDisposition, retryDelaySeconds, type SkipContext } from '../flags';
import { byLastName, electionRunnerCsv, listProblems, membersOn, noEmailCsv, type Member, type Period } from '../list/members';
import { redactText } from '../logSafe';
import type { MemberListMondayClient } from '../monday/client';
import { OutageBreaker } from '../monday/outage';
import { dryRunMonday } from '../writeSwitch';

/** What the webhook enqueues. `dropped` stamps a message enqueued while writes were `off`. */
export interface RequestMessage {
  itemId: string;
  dropped?: true;
}

export interface BuildDeps {
  monday: MemberListMondayClient;
  config: MemberListConfig;
  /** membership_runs, grouped by People item id (src/db/periods.ts). */
  periods: () => Promise<Map<string, Period[]>>;
  now: () => Date;
}

const count = (n: number): string => n.toLocaleString('en-US');
const plural = (n: number, one: string, many: string): string => `${count(n)} ${n === 1 ? one : many}`;

/** Today in SVBC's time zone, as YYYY-MM-DD. */
export function pacificDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** The note staff read on a finished request: counts and dates only. */
export function readyNote(asOf: string, members: Member[], today: string): string {
  const withEmail = members.filter((m) => m.email !== '').length;
  const withoutEmail = members.length - withEmail;
  const byBoard = members.filter((m) => m.source === 'board').length;
  const lines = [
    `${plural(members.length, 'member', 'members')} on ${asOf}. ${plural(withEmail, 'has an email and is', 'have an email and are')} in the Election Runner file; ${plural(withoutEmail, 'has', 'have')} no email and ${withoutEmail === 1 ? 'is' : 'are'} in the no-email file.`,
  ];
  if (byBoard > 0) lines.push(`${plural(byBoard, 'member was', 'members were')} counted from People's Member Since and Member Until, because they have no gift, term or check-in on record.`);
  if (asOf > today) lines.push(`${asOf} is after today, so this is who will still be a member then if nobody renews or joins.`);
  lines.push('In Election Runner, import into an empty voter list: importing the file again adds every voter a second time.');
  return lines.join(' ');
}

/**
 * Builds one request. A throw leaves the message to the queue's backoff (the item reads Building
 * meanwhile); anything a retry can't fix is reported on the item as Failed and returns.
 */
export async function buildList(message: RequestMessage, deps: BuildDeps): Promise<void> {
  const { monday, config } = deps;
  const board = config.requestsBoard;
  if (board === null) {
    console.log(`member-list: request item ${message.itemId} ignored: no requests board is configured`);
    return;
  }
  // The webhook's JWT does not sign its body, so the item is checked against Monday.
  const request = await monday.getRequest(message.itemId);
  if (request === null || request.boardId !== String(board.boardId)) {
    console.error(`member-list: request item ${message.itemId} refused: not an item on the Member List Requests board`);
    return;
  }
  const labels = board.statusLabels;
  // Building: a retry of a build that threw part way. Anything else (Ready, Failed, blank) is a
  // redelivery of a request already answered, or a status nobody asked a list for.
  if (request.status !== labels.build && request.status !== labels.building) return;
  if (request.asOf === '') {
    await monday.setFailed(message.itemId, 'Pick a date in As of, then set Status to Build list again.');
    return;
  }
  if (request.status !== labels.building) await monday.setStatus(message.itemId, labels.building);

  const periods = await deps.periods();
  if (periods.size === 0) {
    await monday.setFailed(message.itemId, 'Membership periods are not loaded yet, so a list for a past date would be wrong. Ask the IT volunteer to run the membership backfill, then set Status to Build list again.');
    return;
  }
  const people = [];
  for (const peopleBoard of config.peopleBoards) people.push(...(await monday.readPeople(peopleBoard)));

  const members = membersOn(people, periods, request.asOf, config.lifetimeTierLabel).sort(byLastName);
  const problems = listProblems(members);
  if (problems.length > 0) {
    await monday.setFailed(message.itemId, `${problems.join(' ')} No files were made. Fix these on People, then set Status to Build list again.`);
    return;
  }

  const voters = members.filter((m) => m.email !== '').length;
  await monday.clearFiles(message.itemId);
  await monday.uploadFile(message.itemId, `members-${request.asOf}-election-runner.csv`, electionRunnerCsv(members));
  await monday.uploadFile(message.itemId, `members-${request.asOf}-no-email.csv`, noEmailCsv(members));
  const today = pacificDate(deps.now());
  await monday.setReady(message.itemId, {
    members: members.length, withEmail: voters, withoutEmail: members.length - voters, builtAt: today,
    note: readyNote(request.asOf, members, today),
  });
  console.log(`member-list: request item ${message.itemId} ready: ${members.length} members, ${voters} voters, from ${people.length} People items`);
}

export interface QueueMessageLike<T> {
  body: T;
  /** Cloudflare's Message.attempts (1 on first delivery). */
  attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/**
 * The queue() entry point: the write switch's decision per message in front of buildList. `hold`
 * or `unknown` retries without reading anything; `off` or a dropped stamp builds the list with
 * every write logged instead of made, and acks.
 */
export async function consumeRequests(
  messages: QueueMessageLike<RequestMessage>[],
  deps: BuildDeps,
  gate: Omit<SkipContext, 'deliveryId'>,
): Promise<void> {
  const breaker = new OutageBreaker();
  for (const message of messages) {
    const ctx: SkipContext = { ...gate, deliveryId: `item:${message.body.itemId}` };
    const disposition = messageDisposition(gate.mode, message.body.dropped ? { writeStamp: 'dropped' } : {});
    if (disposition === 'retry') {
      message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
      continue;
    }
    if (breaker.open) {
      breaker.defer(message);
      continue;
    }
    try {
      await buildList(message.body, disposition === 'write' ? deps : { ...deps, monday: dryRunMonday(deps.monday, ctx) });
      message.ack();
    } catch (err) {
      const outage = breaker.trip(err);
      console.error(`member-list: request item ${message.body.itemId} failed ${err instanceof Error ? redactText(err.message) : 'unknown error'}${outage ? '; Monday unavailable, deferring the rest of the batch' : ''}`);
      if (outage) breaker.defer(message);
      else message.retry({ delaySeconds: retryDelaySeconds(message.attempts) });
    }
  }
}

/** The dead-letter queue's consumer: logs and acks, in every write mode. */
export function logDeadLetters(messages: readonly QueueMessageLike<RequestMessage>[]): void {
  for (const message of messages) {
    const itemId = (message.body ?? {}).itemId;
    console.error(`member-list dlq: request item ${typeof itemId === 'string' ? itemId : '(unknown)'} failed on every retry; it still reads Building. Set its Status to Build list again once the cause is fixed`);
    message.ack();
  }
}

