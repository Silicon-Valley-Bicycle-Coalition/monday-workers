import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { createConfigSelector, environmentOf } from './environment';
import { validateConfig } from './config';
import { createApp } from './webhook/route';
import { D1OrderStore } from './db/orders';
import { D1EventStore } from './db/events';
import { D1AttendeeStore } from './db/attendees';
import { D1TrackerStore } from './db/tracker';
import { D1ClassEmailStore } from './db/classEmails';
import { HttpEventbriteClient } from './eventbrite/client';
import { HttpMondayClient } from './monday/client';
import { tokenProviderFor } from './monday/graphql';
import { consumeWriteBatch, type WriteQueueMessage } from './consumer/processBatch';
import { checkMissedOrders, isCheckHour, logMissedOrders } from './missedOrders/check';
import { sweepEndedEvents, type EndedEventSweepResult } from './endedEvents/sweep';
import { checkPledgeCounts, logPledgeCounts } from './pledgeCounts/check';
import { logSendLinkSummary, sweepSendLinks } from './sendLinks/sweep';
import { logTrackerSummary, sweepTracker } from './tracker/sweep';
import { errorMessage } from './util/errorMessage';
import { sweepFormQuestions } from './consumer/questionList';
import { processDeadLetters } from './consumer/processDeadLetters';
import { checkRequestRateLimit, isVerifiedWebhook } from './rateLimit';
import { readLogLevel, readWriteMode, runDisposition } from './flags';
import { dryRunEndedEventDeps, piiKeysFor, type BatchSkipContext } from './writeSwitch';
import type { Env } from './types';

// This Worker's name in the FLAGS KV keys (`eventbrite-sync:writes`, `eventbrite-sync:log`) — the
// directory name, as scripts/flags.mjs expects.
const WORKER = 'eventbrite-sync';

// One config per environment, chosen at request time from env.ENVIRONMENT and validated once
// per isolate — see src/environment.ts and config/split.test.ts.
const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });

// Must match the deadLetterQueue names in cloudflare.config.ts: the production name in production
// and the same name with "-sandbox" before "-dlq" in sandbox mode. Exported for tests.
const DEAD_LETTER_QUEUE = 'eventbrite-sync-writes-dlq';
const SANDBOX_DEAD_LETTER_QUEUE = 'eventbrite-sync-writes-sandbox-dlq';

export function isDeadLetterBatch(queueName: string): boolean {
  return queueName === DEAD_LETTER_QUEUE || queueName === SANDBOX_DEAD_LETTER_QUEUE;
}

// The mode and log level, read once per queue batch (never cached per isolate, so a flip reaches
// the next batch within the KV edge cache's 30 seconds).
async function skipContext(env: Env): Promise<BatchSkipContext> {
  const [mode, logLevel] = await Promise.all([readWriteMode(env, WORKER), readLogLevel(env, WORKER)]);
  return { worker: WORKER, environment: environmentOf(env), mode, logLevel, piiKeys: piiKeysFor(configFor(env)) };
}

// Quiet when there is nothing to re-drive, which is most hours.
function logEndedEventSummary(result: EndedEventSweepResult): void {
  if (result.failed.length > 0) console.error(`eventbrite-sync ended events: queued ${result.queued.length}, failed ${result.failed.length} (${result.failed.join(', ')})`);
  else if (result.queued.length > 0) console.log(`eventbrite-sync ended events: queued ${result.queued.length}`);
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // configFor validates synchronously and must keep throwing synchronously (before any
    // routing or rate-limit check) on a misconfigured ENVIRONMENT — see index.test.ts.
    const config = configFor(env);

    // Checked before any routing, D1, or Monday work — see the root README "Reliability: traffic
    // and cost limits". REQUEST_RATE_LIMITER is provisioned in cloudflare.config.ts.
    // A webhook delivery that already passed verification skips it (GL#101): a burst of genuine
    // deliveries must not be throttled.
    return isVerifiedWebhook(request, env.EVENTBRITE_WEBHOOK_SECRET).then((verified) => verified
      ? null
      : checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) }),
    ).then((limited) => {
      if (limited) return limited;

      const app = createApp({
        orderStore: new D1OrderStore(env.DB),
        eventStore: new D1EventStore(env.DB),
        attendeeStore: new D1AttendeeStore(env.DB),
        config,
        queue: {
          send: (message: WriteQueueMessage) => env.WRITE_QUEUE.send(message).then(() => undefined),
        },
        webhookSecret: env.EVENTBRITE_WEBHOOK_SECRET,
        writeMode: () => readWriteMode(env, WORKER),
        classEmails: {
          store: new D1ClassEmailStore(env.DB),
          // A plain client, never the write switch's dry-run wrapper: the routes make no Monday
          // write unless the mode is `on`. Built only after the secret passes.
          mondayClient: () => new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
          secret: env.CLASS_EMAIL_SECRET,
          queue: { sendBatch: (messages: WriteQueueMessage[]) => env.WRITE_QUEUE.sendBatch(messages.map((body) => ({ body }))).then(() => undefined) },
        },
      });
      return app.fetch(request, env, ctx);
    });
  },

  // Both the write queue and its dead-letter queue are consumed here; cloudflare.config.ts names them.
  async queue(batch: MessageBatch<WriteQueueMessage>, env: Env): Promise<void> {
    const config = configFor(env);
    const orderStore = new D1OrderStore(env.DB);
    const eventStore = new D1EventStore(env.DB);
    const attendeeStore = new D1AttendeeStore(env.DB);
    if (isDeadLetterBatch(batch.queue)) {
      await processDeadLetters([...batch.messages], { orderStore, eventStore, attendeeStore });
      return;
    }
    // An unset token fails every message (retry, then DLQ) rather than being skipped silently:
    // these are gifts and registrations, and the dead-letter line names the cause.
    const token = env.EVENTBRITE_PRIVATE_TOKEN;
    if (token === undefined || token === '') {
      throw new Error('EVENTBRITE_PRIVATE_TOKEN is not set (cf workers secrets update EVENTBRITE_PRIVATE_TOKEN); cannot fetch from Eventbrite');
    }
    const gate = await skipContext(env);
    const eventbriteClient = new HttpEventbriteClient(config.eventbrite.apiUrl, token);
    let ownOrganizations: Promise<string[]> | undefined;
    await consumeWriteBatch([...batch.messages], {
      orderStore,
      eventStore,
      attendeeStore,
      queue: {
        send: (message: WriteQueueMessage) => env.WRITE_QUEUE.send(message).then(() => undefined),
        sendBatch: (messages: WriteQueueMessage[]) => env.WRITE_QUEUE.sendBatch(messages.map((body) => ({ body }))).then(() => undefined),
      },
      eventbriteClient,
      // Asked at most once per batch, and only when an event is processed.
      ownOrganizationIds: () => (ownOrganizations ??= config.eventbrite.organizationId !== null
        ? Promise.resolve([config.eventbrite.organizationId])
        : eventbriteClient.listMyOrganizationIds()),
      mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
      config,
      employerAnswers: env.EMPLOYER_ANSWERS ?? null,
      newsletter: env.NEWSLETTER ?? null,
    }, gate);
  },

  // Hourly (cloudflare.config.ts triggers): the ended-event status sweep (src/endedEvents/sweep.ts), cheap
  // when idle at one D1 read, the Education Tracker's totals and Grant (src/tracker/sweep.ts), and once a day the missed-order check (src/missedOrders/check.ts),
  // the send-link sweep (src/sendLinks/sweep.ts) and the look at upcoming events' forms (src/consumer/questionList.ts).
  scheduled(controller: ScheduledController, env: Env): Promise<void> {
    return runScheduled(controller, env);
  },
};

// `check` and `sweep` are parameters so a test can observe the calls without module mocking.
export async function runScheduled(
  controller: ScheduledController,
  env: Env,
  check: typeof checkMissedOrders = checkMissedOrders,
  sweep: typeof sweepEndedEvents = sweepEndedEvents,
  pledgeCounts: typeof checkPledgeCounts = checkPledgeCounts,
  sendLinks: typeof sweepSendLinks = sweepSendLinks,
  tracker: typeof sweepTracker = sweepTracker,
  formQuestions: typeof sweepFormQuestions = sweepFormQuestions
): Promise<void> {
  const config = configFor(env);
  const now = new Date(controller.scheduledTime);
  // The write switch, read once for this cron run. The jobs follow runDisposition: `on` runs them;
  // `off` dry-runs the sweeps (each queue send logged, none made; stale send links and tracker
  // changes counted, none written) and runs the checks, which only read Eventbrite and the ledgers and log, so their dry
  // run is the live run; `hold` or an unreadable switch skips them with one line.
  const gate = await skipContext(env);
  const disposition = runDisposition(gate.mode);
  const isCheck = isCheckHour(now);
  if (disposition === 'skip') {
    console.warn(`eventbrite-sync scheduled: write mode is "${gate.mode}"; skipping the ended-event and tracker sweeps${isCheck ? ' and the daily checks' : ''}`);
    return;
  }

  const sweepCtx = { ...gate, deliveryId: `ended-events:${now.toISOString()}` };
  const sweepDeps = {
    eventStore: new D1EventStore(env.DB),
    queue: { send: (message: WriteQueueMessage) => env.WRITE_QUEUE.send(message).then(() => undefined) },
  };
  // Awaited, not handed to ctx.waitUntil: the runtime gives an awaited scheduled() handler the
  // full 15 minutes, while waitUntil work is only promised 30 seconds after the handler returns.
  // Each job logs its own failure and resolves, so one failing never stops the others and
  // Workers Issues still sees the error line.
  const jobs: Promise<void>[] = [
    sweep(now, disposition === 'run' ? sweepDeps : dryRunEndedEventDeps(sweepDeps, sweepCtx))
      .then(logEndedEventSummary)
      .catch((err) => console.error(`eventbrite-sync ended events: sweep failed: ${errorMessage(err)}`)),
  ];

  if (config.attendeeSync.tracker !== null) {
    jobs.push(
      tracker(now, {
        monday: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        store: new D1TrackerStore(env.DB),
        attendees: new D1AttendeeStore(env.DB),
        config,
        dryRun: disposition !== 'run',
      })
        .then((result) => logTrackerSummary(result, isCheck))
        .catch((err) => console.error(`eventbrite-sync tracker: sweep failed: ${errorMessage(err)}`))
    );
  }

  const pageUrl = config.attendeeSync.classEmails.pageUrl;
  const eventsBoard = config.monday.boards.events;
  if (isCheck && pageUrl !== null && eventsBoard !== null) {
    jobs.push(
      sendLinks({
        monday: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        boardId: eventsBoard,
        eventbriteIdColumn: config.attendeeSync.events.eventbriteIdColumn,
        sendLinkColumn: config.attendeeSync.events.sendLinkColumn,
        pageUrl,
        dryRun: disposition !== 'run',
      })
        .then(logSendLinkSummary)
        .catch((err) => console.error(`eventbrite-sync send links: sweep failed: ${errorMessage(err)}`))
    );
  }

  const eventbriteToken = env.EVENTBRITE_PRIVATE_TOKEN;
  if (!isCheck) {
    // Only the sweeps run outside the check hour.
  } else if (eventbriteToken === undefined || eventbriteToken === '') {
    // Logged, not thrown, so Workers Issues shows it once a day until it's fixed.
    console.error('eventbrite-sync missed orders: EVENTBRITE_PRIVATE_TOKEN is not set (cf workers secrets update EVENTBRITE_PRIVATE_TOKEN); check skipped');
  } else {
    jobs.push(
      check(now, {
        lister: new HttpEventbriteClient(config.eventbrite.apiUrl, eventbriteToken),
        ledger: new D1OrderStore(env.DB),
        organizationId: config.eventbrite.organizationId,
      })
        .then(logMissedOrders)
        .catch((err) => console.error(`eventbrite-sync missed orders: check failed: ${errorMessage(err)}`))
    );

    // Under `off` the list is off too (writeSwitch.ts dryRunConsumerDeps).
    if (config.attendeeSync.questionList !== null && disposition === 'run') {
      jobs.push(
        formQuestions(now, {
          config,
          eventStore: new D1EventStore(env.DB),
          eventbriteClient: new HttpEventbriteClient(config.eventbrite.apiUrl, eventbriteToken),
          mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        })
          .then(({ events, added, failed }) => console.log(`eventbrite-sync question list: read ${events} form(s), listed ${added} new question(s), failed ${failed.length}`))
          .catch((err) => console.error(`eventbrite-sync question list: daily look failed: ${errorMessage(err)}`))
      );
    }

    const pledgeEventIds = Object.keys(config.pledge?.events ?? {});
    if (pledgeEventIds.length > 0) {
      jobs.push(
        pledgeCounts(now, {
          counter: new HttpEventbriteClient(config.eventbrite.apiUrl, eventbriteToken),
          ledger: new D1AttendeeStore(env.DB),
          events: new D1EventStore(env.DB),
          eventIds: pledgeEventIds,
        })
          .then(logPledgeCounts)
          .catch((err) => console.error(`eventbrite-sync pledge counts: check failed: ${errorMessage(err)}`))
      );
    }
  }

  await Promise.all(jobs);
}
