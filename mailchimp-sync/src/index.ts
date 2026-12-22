import { Hono } from 'hono';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { setEmailPreference, type EmailPreferenceResult } from './preferences/emailPreference';
import { readUsage, type MailchimpUsage } from './usage/usage';
import { dryRunMailchimp } from './writeSwitch';
import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { createConfigSelector, queueBaseName } from './environment';
import { validateConfig } from './config';
import { HttpMondayClient } from './monday/client';
import { MondayGraphQL, tokenProviderFor } from './monday/graphql';
import { HttpMailchimpClient } from './mailchimp/client';
import { D1PendingOutboundStore } from './db/pendingOutbound';
import { D1PendingInboundStore } from './db/pendingInbound';
import { D1CampaignItemsStore } from './db/campaignItems';
import { D1DnsUnsubscribeLog } from './db/dnsUnsubscribes';
import { createOutboundApp } from './webhook/outboundRoute';
import { createInboundApp } from './webhook/inboundRoute';
import { consumeOutboundBatch } from './consumer/outbound';
import { consumeInboundBatch } from './consumer/inbound';
import { processInboundDeadLetters, processOutboundDeadLetters } from './consumer/deadLetters';
import { reconcileCampaigns } from './campaigns/reconcile';
import { runScheduledReconcile } from './campaigns/scheduled';
import { CONSENT_CRON, runConsentSync } from './consent/run';
import { runRenewalDue } from './renewalDue/run';
import { createEmailResultsMonday } from './stewardship/results/monday';
import { runEmailResults } from './stewardship/results/run';
import { createStewardshipMonday, runStewardship, stewardshipEmailBinding } from './stewardship/run';
import { createUnsubscribeApp, stageFromSlug, verifyUnsubscribeToken } from './stewardship/unsubscribe';
import { state as memberEmailsState, turnOff as turnMemberEmailsOff, turnOn as turnMemberEmailsOn, type MemberEmailsDeps } from './stewardship/memberEmails';
import { memberEmailsDeps } from './stewardship/memberEmailsDeps';
import { markUnsubscribeApplied, recordUnsubscribe, type UnsubscribeSource } from './db/stewardshipUnsubscribes';
import { createStaffPageApp } from './stewardship/staffPage';
import { consumeEmailEvents } from './stewardship/bounces';
import { JOURNEY_LOG_CRON, runJourneyLog } from './journeyLog/run';
import { createJourneyLogMonday } from './journeyLog/monday';
import { listJourneyEmails, readAddress, readSendTime, readSentTo } from './journeyLog/mailchimp';
import { D1JourneySendStore } from './db/journeySends';
import { claimCronEvent } from './db/cronRuns';
import { adminBaseUrl, createProfileLinksMonday, runProfileLinks } from './profileLinks/run';
import { createConsentMonday, readMailchimpStatuses } from './consent/sources';
import { createEmployerPeople, runEmployerAnswers } from './employerAnswers/run';
import { D1EmployerAnswerStore } from './employerAnswers/store';
import { isMondayOutage } from './monday/outage';
import { DEFAULT_PII_KEYS, readLogLevel, readWriteMode } from './flags';
import { environmentOf } from './environment';
import type { BatchSkipContext } from './writeSwitch';
import { checkRequestRateLimit, isVerifiedMondayWebhook } from './rateLimit';
import { sendAlert } from './alert';
import { redactEmails } from './logSafe';
import type { Config, Env, OutboundSyncMessage, InboundSyncMessage } from './types';
import { jwtRequired } from './mondayJwt';

// One config per environment, chosen at request time from env.ENVIRONMENT and validated once
// per isolate — see src/environment.ts and config/split.test.ts. In the sandbox, mailchimp.audienceId
// names the sandbox audience; the split test is what keeps that id off the production file.
const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });

const DLQ_SUFFIX = '-dlq';
const EMAIL_EVENTS_QUEUE = 'mailchimp-sync-email-events';
const WORKER = 'mailchimp-sync';

// The write switch's mode and log level, read once per queue batch or cron run (never cached per
// isolate, so a flip reaches the next one within the KV edge cache's 30 s). Email is already in
// the default PII keys.
async function skipContext(env: Env): Promise<BatchSkipContext> {
  const [mode, logLevel] = await Promise.all([readWriteMode(env, WORKER), readLogLevel(env, WORKER)]);
  return { worker: WORKER, environment: environmentOf(env), mode, logLevel, piiKeys: DEFAULT_PII_KEYS };
}

// False for a repeat delivery of a cron event this Worker already started (src/db/cronRuns.ts).
// Fails open: if the claim can't be recorded (D1 down, migration 0009 not applied yet), the run
// goes ahead, since every cron job here tolerates running twice and skipping one costs a run.
// An event without a scheduledTime (a hand-made test event) always runs.
async function firstDelivery(event: ScheduledEvent, env: Env): Promise<boolean> {
  if (!Number.isFinite(event.scheduledTime)) return true;
  try {
    if (await claimCronEvent(env.DB, event.cron, event.scheduledTime)) return true;
  } catch (err) {
    console.error(`mailchimp-sync: could not record the cron claim; running anyway: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
    return true;
  }
  console.warn(JSON.stringify({ worker: WORKER, event: 'cron-duplicate-skipped', environment: environmentOf(env), cron: event.cron, scheduledTime: new Date(event.scheduledTime).toISOString() }));
  return false;
}

// The member-emails unsubscribe page the stewardship emails link to. Mounted whenever
// config.stewardship is non-null, send: false included, so links in emails already delivered
// keep working after sending stops; null (404) only before any email has gone out.
export function stewardshipUnsubscribeApp(config: Config, env: Env): Hono | null {
  const stewardship = config.stewardship;
  if (stewardship === null) return null;
  return createUnsubscribeApp({
    secret: env.STEWARDSHIP_UNSUBSCRIBE_SECRET,
    environment: environmentOf(env),
    writeMode: () => readWriteMode(env, WORKER),
    recordUnsubscribe: (itemId, stage, source) => recordUnsubscribe(env.DB, itemId, stage, new Date().toISOString(), source),
    markApplied: (itemId) => markUnsubscribeApplied(env.DB, itemId, new Date().toISOString()),
    setMemberEmailsOff: (itemId) => {
      // A person is waiting on the page: two quick attempts, then the page says try again.
      const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 2, requestTimeoutMs: 10_000 });
      return createStewardshipMonday((query, variables) => transport.request(query, variables)).setMemberEmailsOff(stewardship, itemId);
    },
  });
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // configFor validates synchronously and must keep throwing synchronously (before any
    // routing or rate-limit check) on a misconfigured ENVIRONMENT — see index.test.ts.
    const config = configFor(env);

    // Checked before any routing, D1, or Monday/Mailchimp work — see README "Reliability:
    // traffic and cost limits". REQUEST_RATE_LIMITER is provisioned in cloudflare.config.ts.
    // A Monday webhook delivery that already passed verification skips it: Monday's own bulk-edit
    // traffic must not be throttled.
    return isVerifiedMondayWebhook(request, env.MONDAY_WEBHOOK_SECRET).then((verified) => verified
      ? null
      : checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) }),
    ).then((limited) => {
      if (limited) return limited;

      const app = new Hono();
      app.get('/health', (c) => c.json({ ok: true }));
      app.route('/', createOutboundApp({
        pendingStore: new D1PendingOutboundStore(env.DB),
        queue: { send: (message: OutboundSyncMessage) => env.OUTBOUND_QUEUE.send(message).then(() => undefined) },
        webhookSecret: env.MONDAY_WEBHOOK_SECRET,
        jwtPolicy: {
          signingSecret: env.MONDAY_SIGNING_SECRET, required: jwtRequired(env.MONDAY_WEBHOOK_JWT_REQUIRED),
          ...(config.monday.accountId !== undefined ? { accountId: String(config.monday.accountId) } : {}),
        },
        config,
        writeMode: () => readWriteMode(env, WORKER),
      }));
      app.route('/', createInboundApp({
        pendingStore: new D1PendingInboundStore(env.DB),
        queue: { send: (message: InboundSyncMessage) => env.INBOUND_QUEUE.send(message).then(() => undefined) },
        webhookSecret: env.MAILCHIMP_WEBHOOK_SECRET,
        writeMode: () => readWriteMode(env, WORKER),
      }));
      // Rate-limited above like every other route.
      const unsubscribe = stewardshipUnsubscribeApp(config, env);
      if (unsubscribe !== null) app.route('/', unsubscribe);
      // The staff page: what each email says and who gets it (no personal data).
      if (config.stewardship !== null) app.route('/', createStaffPageApp(config.stewardship));
      return app.fetch(request, env, ctx);
    });
  },

  async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
    const config = configFor(env);

    // Dead-letter queues are "<main queue>-dlq" in both environments
    // (mailchimp-sync-outbound-dlq, mailchimp-sync-outbound-sandbox-dlq). Their consumer only
    // marks D1 rows (GL#37) — it never calls Monday or Mailchimp.
    const isDeadLetterQueue = batch.queue.endsWith(DLQ_SUFFIX);
    const queueName = queueBaseName(isDeadLetterQueue ? batch.queue.slice(0, -DLQ_SUFFIX.length) : batch.queue);

    const alert = (text: string) => sendAlert(env.SLACK_WEBHOOK_URL, text);

    if (isDeadLetterQueue && queueName === 'mailchimp-sync-outbound') {
      await processOutboundDeadLetters(batch.messages as readonly Message<OutboundSyncMessage>[], { store: new D1PendingOutboundStore(env.DB), alert });
      return;
    }

    if (isDeadLetterQueue && queueName === 'mailchimp-sync-inbound') {
      await processInboundDeadLetters(batch.messages as readonly Message<InboundSyncMessage>[], { store: new D1PendingInboundStore(env.DB), alert });
      return;
    }

    // Email Sending's bounce and complaint events for the stewardship emails (stewardship/bounces.ts).
    // A dead one is only logged: the daily run then never learns of that bounce, and the next
    // email to the address bounces again and is recorded then.
    if (queueName === EMAIL_EVENTS_QUEUE) {
      if (isDeadLetterQueue) {
        for (const message of batch.messages) {
          const payload = (message.body as { payload?: { eventId?: unknown } } | null)?.payload;
          console.error(JSON.stringify({ worker: WORKER, event: 'stewardship-bounce-dead-letter', environment: environmentOf(env), eventId: typeof payload?.eventId === 'string' ? payload.eventId : null }));
          message.ack();
        }
        return;
      }
      // Same tuning as the daily run's: a few in-process tries, then the queue's backoff.
      const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 3, requestTimeoutMs: 20_000 });
      await consumeEmailEvents(batch.messages, {
        settings: config.stewardship,
        db: env.DB,
        monday: createStewardshipMonday((query, variables, options) => transport.request(query, variables, options)),
        secret: env.STEWARDSHIP_UNSUBSCRIBE_SECRET ?? '',
        isOutage: isMondayOutage,
      }, await skipContext(env));
      return;
    }

    const gate = await skipContext(env);
    const mondayClient = new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env));
    const mailchimpClient = new HttpMailchimpClient(config.mailchimp.apiBaseUrl, env.MAILCHIMP_API_KEY, config.mailchimp.audienceId);

    if (!isDeadLetterQueue && queueName === 'mailchimp-sync-outbound') {
      await consumeOutboundBatch(batch.messages as readonly Message<OutboundSyncMessage>[], {
        pendingStore: new D1PendingOutboundStore(env.DB),
        mondayClient,
        mailchimpClient,
        config,
        dnsLog: new D1DnsUnsubscribeLog(env.DB),
      }, gate);
      return;
    }

    if (!isDeadLetterQueue && queueName === 'mailchimp-sync-inbound') {
      await consumeInboundBatch(batch.messages as readonly Message<InboundSyncMessage>[], {
        pendingStore: new D1PendingInboundStore(env.DB),
        mondayClient,
        mailchimpClient,
        campaignItemsStore: new D1CampaignItemsStore(env.DB),
        config,
      }, gate);
      return;
    }

    // A typo'd or renamed queue name should fail loudly rather than silently falling
    // through to the inbound consumer, which would misprocess messages it can't parse.
    throw new Error(`unknown queue: ${batch.queue}`);
  },

  // Awaited, not handed to ctx.waitUntil: the runtime gives an awaited scheduled() handler the
  // full 15 minutes, while waitUntil work is only promised 30 seconds after the handler returns.
  // A failed run is logged, not thrown, so Workers Issues shows the error line.
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    if (!(await firstDelivery(event, env))) return;
    const config = configFor(env);
    // Three crons (cloudflare.config.ts): the six-hourly consent sync (with the Mailchimp Profile links and
    // the employer-answer hand-over),
    // the hourly Journey send log, and the daily one that keeps the renewal-due tag and runs the
    // Campaigns reconcile. Any other cron string, or none, runs the daily work, as the one cron
    // did before.
    if (event.cron === CONSENT_CRON) {
      const started = Date.now();
      // Same tuning as HttpMondayClient's: a few in-process retries; the next run does the rest.
      const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 3, requestTimeoutMs: 20_000 });
      const request = <T>(query: string, variables: Record<string, unknown>) => transport.request<T>(query, variables);
      // One member read for every step: consent statuses, each member's web_id and unique_email_id
      // for the Mailchimp Profile and Email Preferences links, and the Employer field when the
      // hand-over is configured. A failed read fails them all, so none plans on a partial audience.
      const webIds = new Map<string, number>();
      const uniqueEmailIds = new Map<string, string>();
      const employers = new Map<string, string>();
      const employerSettings = config.employerAnswers;
      let memberRead: Promise<Map<string, string>> | undefined;
      const readStatuses = () => (memberRead ??= readMailchimpStatuses({
        fetchFn: fetch.bind(globalThis),
        apiBaseUrl: config.mailchimp.apiBaseUrl,
        apiKey: env.MAILCHIMP_API_KEY,
        audienceId: config.mailchimp.audienceId,
        webIds,
        uniqueEmailIds,
        ...(employerSettings === null ? {} : { employers: { field: employerSettings.mergeField, into: employers } }),
      }));
      try {
        const gate = await skipContext(env);
        await runConsentSync(gate, {
          config,
          monday: createConsentMonday(request, { isOutage: isMondayOutage }),
          readStatuses,
          alert: (text) => sendAlert(env.SLACK_WEBHOOK_URL, text),
        });
      } catch (err) {
        console.error(`mailchimp-sync consent: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
      }
      // After consent, with what is left of the cron's 15 minutes.
      try {
        await runProfileLinks(await skipContext(env), {
          settings: config.profileLinks,
          monday: createProfileLinksMonday(request),
          readMembers: () => readStatuses().then(() => ({ webIds, uniqueEmailIds })),
          adminBaseUrl: adminBaseUrl(config.mailchimp.apiBaseUrl),
          isOutage: isMondayOutage,
          deadline: started + 13.5 * 60_000,
        });
      } catch (err) {
        console.error(`mailchimp-sync profile-links: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
      }
      // Last, with what is left; answers it doesn't reach wait for the next run.
      try {
        await runEmployerAnswers(await skipContext(env), {
          settings: employerSettings,
          sink: env.EMPLOYER_ANSWERS ?? null,
          readAnswers: () => readStatuses().then(() => employers),
          people: createEmployerPeople(request),
          store: new D1EmployerAnswerStore(env.DB),
          isOutage: isMondayOutage,
          deadline: started + 14 * 60_000,
        });
      } catch (err) {
        console.error(`mailchimp-sync employer-answers: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
      }
      return;
    }
    if (event.cron === JOURNEY_LOG_CRON) {
      try {
        const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 3, requestTimeoutMs: 20_000 });
        const read = { fetchFn: fetch.bind(globalThis), apiBaseUrl: config.mailchimp.apiBaseUrl, apiKey: env.MAILCHIMP_API_KEY, audienceId: config.mailchimp.audienceId };
        await runJourneyLog(await skipContext(env), {
          config,
          mailchimp: {
            listJourneyEmails: (ids) => listJourneyEmails(read, ids),
            readSentTo: (id) => readSentTo(read, id),
            readSendTime: (emailId, campaignId) => readSendTime(read, emailId, campaignId),
            readAddress: (emailId) => readAddress(read, emailId),
          },
          monday: createJourneyLogMonday((query, variables, options) => transport.request(query, variables, options)),
          store: new D1JourneySendStore(env.DB),
          isOutage: isMondayOutage,
          alert: (text) => sendAlert(env.SLACK_WEBHOOK_URL, text),
        });
      } catch (err) {
        console.error(`mailchimp-sync journey-log: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
      }
      return;
    }
    // The daily cron also keeps the renewal-due tag, first and on its own: a reconcile failure
    // must not cost a day of renewal reminders, or the other way round.
    try {
      await runRenewalDue(await skipContext(env), { config, fetchFn: fetch.bind(globalThis), apiKey: env.MAILCHIMP_API_KEY });
    } catch (err) {
      console.error(`mailchimp-sync renewal-due: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
    }
    // Then the stewardship emails, also on their own. In the sandbox every send goes to the sink
    // (sandboxEmailBinding), behind cloudflare.config.ts's allowedDestinationAddresses.
    try {
      const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 3, requestTimeoutMs: 20_000 });
      const settings = config.stewardship;
      await runStewardship(await skipContext(env), {
        settings,
        monday: createStewardshipMonday((query, variables, options) => transport.request(query, variables, options)),
        db: env.DB,
        email: settings === null ? env.EMAIL : stewardshipEmailBinding(environmentOf(env), env.EMAIL, settings),
        unsubscribeSecret: env.STEWARDSHIP_UNSUBSCRIBE_SECRET ?? '',
        isOutage: isMondayOutage,
      });
    } catch (err) {
      console.error(`mailchimp-sync stewardship: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
    }
    try {
      const gate = await skipContext(env);
      await runScheduledReconcile(gate, {
        mailchimpClient: new HttpMailchimpClient(config.mailchimp.apiBaseUrl, env.MAILCHIMP_API_KEY, config.mailchimp.audienceId),
        mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        campaignItemsStore: new D1CampaignItemsStore(env.DB),
        config,
      }, reconcileCampaigns);
    } catch (err) {
      console.error(`mailchimp-sync reconcile: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
    }
    // Last, the member email results board, from the same ledgers (after the reconcile, which the
    // board's reads and writes must not starve).
    try {
      const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), { maxAttempts: 3, requestTimeoutMs: 20_000 });
      await runEmailResults(await skipContext(env), {
        settings: config.stewardship,
        monday: createEmailResultsMonday((query, variables, options) => transport.request(query, variables, options)),
        db: env.DB,
      });
    } catch (err) {
      console.error(`mailchimp-sync email-results: run failed: ${(err as Error).name}: ${redactEmails((err as Error).message)}`);
    }
  },
};

// The member portal's writer sets a member's email preference here (service binding, entrypoint
// "PreferenceSync"), so the Mailchimp key and its error handling stay in this Worker. Gated by
// this Worker's own write switch: `off` dry-runs, `hold`/`unknown` throw and the writer's queue
// retries. See src/preferences/emailPreference.ts and the README's "Member portal preferences".
export class PreferenceSync extends WorkerEntrypoint<Env> {
  async setEmailPreference(email: string, optedOut: boolean, requestId: string): Promise<EmailPreferenceResult> {
    const config = configFor(this.env);
    const ctx = await skipContext(this.env);
    const live = new HttpMailchimpClient(config.mailchimp.apiBaseUrl, this.env.MAILCHIMP_API_KEY, config.mailchimp.audienceId);
    const mailchimp = ctx.mode === 'on' ? live : dryRunMailchimp(live, { ...ctx, deliveryId: `portal-preference:${requestId}` });
    const result = await setEmailPreference(email, optedOut, { mode: ctx.mode, mailchimp });
    console.log(`mailchimp-sync portal preference ${requestId}: ${optedOut ? 'opt-out' : 'opt-in'} -> ${result}${ctx.mode === 'on' ? '' : ` (${ctx.mode})`}`);
    return result;
  }
}

const MONDAY_ITEM_ID = /^[0-9]{1,20}$/;

// The MemberEmails entrypoint's methods, apart from the class so tests can call them with a config
// and env of their own.
export function memberEmailsApi(config: Config, env: Env) {
  const stewardship = config.stewardship;
  // A person is waiting on the portal page. A write gets two quick attempts, then the page says
  // try again. A read gets one short one: the page shows without the setting rather than hang
  // (and an opt-out never waits on a read: turnOff saves to D1 before it touches Monday).
  const deps = (use: 'write' | 'read' = 'write'): MemberEmailsDeps => {
    if (stewardship === null) throw new Error('member emails: stewardship is not configured');
    const transport = new MondayGraphQL(config.monday.apiUrl, tokenProviderFor(env), use === 'read' ? { maxAttempts: 1, requestTimeoutMs: 4_000 } : { maxAttempts: 2, requestTimeoutMs: 10_000 });
    return memberEmailsDeps({
      db: env.DB,
      settings: stewardship,
      monday: createStewardshipMonday((query, variables, options) => transport.request(query, variables, options)),
      writeMode: () => readWriteMode(env, WORKER),
      now: () => new Date(),
      log: (level, outcome, extra = {}) =>
        console[level](JSON.stringify({ worker: WORKER, event: 'member-emails', environment: environmentOf(env), outcome, ...extra })),
    });
  };
  const checked = (itemId: string): string => {
    if (typeof itemId !== 'string' || !MONDAY_ITEM_ID.test(itemId)) throw new Error('member emails: not a Monday item id');
    return itemId;
  };
  return {
    async verify(token: string): Promise<string | null> {
      if (stewardship === null || typeof token !== 'string') return null;
      return verifyUnsubscribeToken(env.STEWARDSHIP_UNSUBSCRIBE_SECRET ?? '', token);
    },
    async state(itemId: string): Promise<{ off: boolean }> {
      return memberEmailsState(deps('read'), checked(itemId));
    },
    async turnOff(itemId: string, stageSlug: string | null, source: UnsubscribeSource): Promise<'saved'> {
      const id = checked(itemId);
      return turnMemberEmailsOff(deps(), id, stageFromSlug(stageSlug ?? undefined), source === 'portal' ? 'portal' : 'link');
    },
    async turnOn(itemId: string): Promise<'on' | 'held'> {
      return turnMemberEmailsOn(deps(), checked(itemId));
    },
  };
}

// member-portal reaches the Member Emails Off setting here (service binding MEMBER_EMAILS,
// entrypoint "MemberEmails"), so the unsubscribe links' signing secret and the opt-out's
// saved-first write stay in this Worker. `verify` turns an email link's token into the person's
// item id; the portal then holds that id in a session that can change email settings only. This
// Worker's write switch governs the writes (stewardship/memberEmails.ts), not the portal's.
export class MemberEmails extends WorkerEntrypoint<Env> {
  private api() {
    return memberEmailsApi(configFor(this.env), this.env);
  }
  verify(token: string): Promise<string | null> {
    return this.api().verify(token);
  }
  state(itemId: string): Promise<{ off: boolean }> {
    return this.api().state(itemId);
  }
  turnOff(itemId: string, stageSlug: string | null, source: UnsubscribeSource): Promise<'saved'> {
    return this.api().turnOff(itemId, stageSlug, source);
  }
  turnOn(itemId: string): Promise<'on' | 'held'> {
    return this.api().turnOn(itemId);
  }
}

// sync-watchdog reads the account's billable usage here (service binding, entrypoint
// "UsageReport") to warn staff before a plan limit, so the Mailchimp key stays in this Worker.
// Read-only, so not gated by the write switch. See src/usage/usage.ts and the README's "Usage report".
export class UsageReport extends WorkerEntrypoint<Env> {
  async usage(): Promise<MailchimpUsage> {
    return readUsage(configFor(this.env).mailchimp.apiBaseUrl, this.env.MAILCHIMP_API_KEY, new Date());
  }
}
