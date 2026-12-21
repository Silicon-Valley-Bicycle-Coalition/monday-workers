// dtd-sync entrypoint: cron jobs, one webhook and one queue, gated by the fleet write switch (src/flags.ts).
//
//   POST /webhooks/monday/dtd-export  a file dropped in a DTD Sync item's From DTD column is
//               recorded and enqueued (webhook/route.ts); the queue consumer reads and applies it
//               (consumer/ingestExport.ts) and sets the item's status.
//
//   15 * * * *  pairing (Matching Donation <-> gift). With config.outreach in email mode: pairing,
//               then prompt (the post-gift email). DTD records arrive as an uploaded export file,
//               applied by applyRecords (jobs/applyRecords.ts); no cron calls the DTD API.
//   0 10 * * *  summary (Matching Gift Program board)
//   0 15 * * 2  weekly (Mondays, as Cloudflare counts 1 = Sunday: the "DTD sync <date>" item staff drop the DTD export on; jobs/weekly.ts)
//
// Write mode `on` runs live, `off` is a dry run (reads everything, logs each write it would make),
// `hold`/unknown skips the run. Each job has its own try/catch: one failing job is logged by name
// and the run goes on.
import { configFor, type DtdSyncConfig } from './config';
import { environmentOf } from './environment';
import { DEFAULT_PII_KEYS, readLogLevel, readWriteMode, runDisposition, type SkipContext } from './flags';
import { HttpDtdMondayClient, type DtdMondayClient } from './monday/client';
import { redactText } from './logSafe';
import { tokenProviderFor, type MondayTokenSource } from './monday/graphql';
import { runPairing, type PairingDeps } from './jobs/pairing';
import { runPrompt, type PromptDeps } from './jobs/prompt';
import { runSummary, type SummaryDeps } from './jobs/summary';
import { runWeekly, type WeeklyDeps } from './jobs/weekly';
import { HttpSyncBoardClient, type SyncBoardClient } from './monday/syncBoard';
import { sandboxEmailBinding } from './email/sandboxBinding';
import { applyRecords } from './jobs/applyRecords';
import { consumeExportBatch, fetchExportCsv, type ExportMessage } from './consumer/ingestExport';
import { logDeadLetters } from './consumer/deadLetters';
import { createApp } from './webhook/route';
import { checkRequestRateLimit } from './rateLimit';
import { jwtRequired } from './mondayJwt';
import { dryRunDb, dryRunEmail, dryRunMonday } from './writeSwitch';

const WORKER = 'dtd-sync';
const MONDAY_API_URL = 'https://api.monday.com/v2';

export const HOURLY_CRON = '15 * * * *';
export const NIGHTLY_CRON = '0 10 * * *';
export const WEEKLY_CRON = '0 15 * * 2'; // Cloudflare weekdays: 1 = Sunday, so 2 = Monday

// The export queue and its dead-letter queue, per mode (cloudflare.config.ts). Anything else is
// refused rather than guessed at.
const EXPORT_QUEUES: readonly string[] = ['dtd-sync-exports', 'dtd-sync-exports-sandbox'];
const DEAD_LETTER_QUEUES: readonly string[] = ['dtd-sync-exports-dlq', 'dtd-sync-exports-sandbox-dlq'];

// The generated Env types MONDAY_AUTH as a bare Service; at runtime it is the broker's SyncToken
// entrypoint.
type DtdEnv = Omit<Env, 'MONDAY_AUTH'> & { MONDAY_AUTH?: MondayTokenSource; MONDAY_API_TOKEN?: string };

// The app's Signing Secret (cf workers secrets update MONDAY_SIGNING_SECRET); a secret, so not in the generated Env.
type WebhookEnv = Env & { MONDAY_SIGNING_SECRET?: string };

export interface Clients {
  monday: DtdMondayClient;
  /** The DTD Sync board. Its writes are the point of the weekly run, so a dry run uses it as is. */
  board: SyncBoardClient;
  db: D1Database;
  /** Null unless config.outreach is in email mode and EMAIL is bound (emailFor). */
  email: SendEmail | null;
}

export interface Jobs {
  pairing: (deps: PairingDeps, now: Date) => Promise<unknown>;
  prompt: (deps: PromptDeps, now: Date) => Promise<unknown>;
  summary: (deps: SummaryDeps, now: Date) => Promise<unknown>;
  weekly: (deps: WeeklyDeps, now: Date) => Promise<unknown>;
}

const LIVE_JOBS: Jobs = { pairing: runPairing, prompt: runPrompt, summary: runSummary, weekly: runWeekly };

// Log the message only (a stack could carry more), scrubbed: Monday errors can echo submitted values.
function logFailure(job: string, err: unknown): void {
  console.log(`dtd-sync: ${job} failed ${err instanceof Error ? redactText(err.message) : 'unknown error'}`);
}

/**
 * The binding prompt sends through: null unless the post-gift email is on, so nothing else can send.
 * In the sandbox every recipient is rewritten to the sink, and a missing sink throws.
 */
export function emailFor(env: { EMAIL?: SendEmail; ENVIRONMENT?: string; SANDBOX_EMAIL_SINK?: string }, config: DtdSyncConfig): SendEmail | null {
  if (config.outreach?.mode !== 'email' || !env.EMAIL) return null;
  if (environmentOf(env) !== 'sandbox') return env.EMAIL;
  if (!env.SANDBOX_EMAIL_SINK) throw new Error('SANDBOX_EMAIL_SINK must be set when ENVIRONMENT=sandbox');
  return sandboxEmailBinding(env.EMAIL, env.SANDBOX_EMAIL_SINK);
}

/** Runs the jobs one cron owes. `mode` 'dry-run' swaps every write for a skip line. */
export async function runCron(
  cron: string,
  clients: Clients,
  config: DtdSyncConfig,
  mode: 'run' | 'dry-run',
  skip: SkipContext,
  now: Date,
  jobs: Jobs = LIVE_JOBS,
): Promise<void> {
  if (cron !== HOURLY_CRON && cron !== NIGHTLY_CRON && cron !== WEEKLY_CRON) {
    console.log(`dtd-sync: no jobs for cron ${cron}`);
    return;
  }
  const dry = mode === 'dry-run';
  const monday = dry ? dryRunMonday(clients.monday, skip) : clients.monday;
  const db = dry ? dryRunDb(clients.db, skip) : clients.db;

  if (cron === WEEKLY_CRON) {
    // Dry run: the item is still made, for staff to use; only the old-file cleanup is skipped.
    try {
      await jobs.weekly({ board: clients.board, config, dryRun: dry }, now);
    } catch (err) {
      logFailure('weekly', err);
    }
    return;
  }

  if (cron === NIGHTLY_CRON) {
    try {
      await jobs.summary({ monday, db, config }, now);
    } catch (err) {
      logFailure('summary', err);
    }
    return;
  }

  if (config.outreach?.mode === 'email') {
    await runEmailMode({ ...clients, monday, db }, config, skip, dry, now, jobs);
    return;
  }

  try {
    await jobs.pairing({ monday, db, config }, now);
  } catch (err) {
    logFailure('pairing', err);
  }
}

/** The hourly cron while outreach is in email mode: pairing, then prompt if pairing finished. */
async function runEmailMode(clients: Clients, config: DtdSyncConfig, skip: SkipContext, dry: boolean, now: Date, jobs: Jobs): Promise<void> {
  const { monday, db } = clients;
  try {
    await jobs.pairing({ monday, db, config }, now);
  } catch (err) {
    logFailure('pairing', err);
    console.log('dtd-sync: prompt skipped, pairing failed'); // a gift may already be matched
    return;
  }
  if (clients.email === null) {
    console.log('dtd-sync: no EMAIL binding, prompt skipped');
    return;
  }
  try {
    await jobs.prompt({ monday, db, config, email: dry ? dryRunEmail(skip) : clients.email, dryRun: dry }, now);
  } catch (err) {
    logFailure('prompt', err);
  }
}

async function skipContext(env: Env, mode: SkipContext['mode']): Promise<SkipContext> {
  return {
    worker: WORKER,
    environment: environmentOf(env),
    mode,
    logLevel: await readLogLevel(env, WORKER),
    deliveryId: crypto.randomUUID(),
    piiKeys: DEFAULT_PII_KEYS,
  };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const config = configFor(env);
    // Before any routing, D1 or Monday work: a flood costs the configured rate, not a request each.
    const limited = await checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) });
    if (limited) return limited;
    const app = createApp({
      db: env.DB,
      config,
      queue: env.EXPORT_QUEUE as Queue<ExportMessage>,
      gate: async () => skipContext(env, await readWriteMode(env, WORKER)),
      jwtPolicy: { signingSecret: (env as WebhookEnv).MONDAY_SIGNING_SECRET, required: jwtRequired(env.MONDAY_WEBHOOK_JWT_REQUIRED), accountId: String(config.monday.accountId) },
      now: () => new Date().toISOString(),
    });
    return app.fetch(request, env, ctx);
  },

  async queue(batch: MessageBatch<ExportMessage>, env: Env): Promise<void> {
    if (DEAD_LETTER_QUEUES.includes(batch.queue)) {
      logDeadLetters(batch.messages);
      return;
    }
    if (!EXPORT_QUEUES.includes(batch.queue)) throw new Error(`dtd-sync: no consumer for queue "${batch.queue}"`);

    const config = configFor(env);
    const tokenFor = tokenProviderFor(env as unknown as DtdEnv);
    const gate = await skipContext(env, await readWriteMode(env, WORKER));
    await consumeExportBatch([...batch.messages], {
      board: new HttpSyncBoardClient(MONDAY_API_URL, tokenFor, config.dtdSyncBoard),
      monday: new HttpDtdMondayClient(MONDAY_API_URL, tokenFor, config),
      db: env.DB,
      config,
      flags: env.FLAGS,
      fetchCsv: (url) => fetchExportCsv(url),
      apply: applyRecords,
      now: () => new Date(),
    }, gate);
  },

  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const mode = await readWriteMode(env, WORKER);
    const disposition = runDisposition(mode);
    if (disposition === 'skip') return;

    const config = configFor(env);
    const bindings = env as unknown as DtdEnv;
    const tokenFor = tokenProviderFor(bindings);
    const clients: Clients = {
      monday: new HttpDtdMondayClient(MONDAY_API_URL, tokenFor, config),
      board: new HttpSyncBoardClient(MONDAY_API_URL, tokenFor, config.dtdSyncBoard),
      db: env.DB,
      email: emailFor(env as unknown as Parameters<typeof emailFor>[0], config),
    };
    await runCron(controller.cron, clients, config, disposition, await skipContext(env, mode), new Date(controller.scheduledTime));
  },
} satisfies ExportedHandler<Env, ExportMessage>;
