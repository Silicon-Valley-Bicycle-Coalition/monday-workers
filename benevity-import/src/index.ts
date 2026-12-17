import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { validateConfig } from './config';
import { createConfigSelector, environmentOf, queueBaseName } from './environment';
import { DEFAULT_PII_KEYS, readLogLevel, readWriteMode } from './flags';
import type { BatchSkipContext } from './writeSwitch';
import { createApp } from './webhook/route';
import { D1UploadStore } from './db/uploads';
import { D1DisbursementStore } from './db/disbursements';
import { D1RowStore } from './db/rows';
import { D1DropoffStore } from './db/boxDropoffs';
import { D1AliasStore } from './db/aliases';
import { HttpBoxClient } from './box/client';
import { HttpMondayClient } from './monday/client';
import { tokenProviderFor } from './monday/graphql';
import { consumeBenevityBatch, type BenevityQueueMessage } from './consumer/processBatch';
import { fetchReportCsv } from './consumer/ingestUpload';
import { processDeadLetters, sweepDeadLetteredRows } from './consumer/deadLetters';
import { checkRequestRateLimit } from './rateLimit';
import type { Env, BenevityImportConfig } from './types';
import { jwtRequired } from './mondayJwt';

// One config per environment, chosen at request time from env.ENVIRONMENT and validated once
// per isolate — see src/environment.ts and config/split.test.ts.
const configFor = createConfigSelector<BenevityImportConfig>({
  production: productionConfig,
  sandbox: sandboxConfig,
  validate: validateConfig,
});

const WORKER = 'benevity-import';
const WRITE_QUEUE = 'benevity-import-writes';
const DLQ_SUFFIX = '-dlq';
const BOX_WEBHOOK_PATH = '/webhooks/box/benevity-dropoff';

// The mode and log level, read once per request / queue batch (never cached per isolate, so a
// flip reaches the next one within the KV edge cache's 30 seconds).
async function skipContext(env: Env): Promise<BatchSkipContext> {
  const [mode, logLevel] = await Promise.all([readWriteMode(env, WORKER), readLogLevel(env, WORKER)]);
  return { worker: WORKER, environment: environmentOf(env), mode, logLevel, piiKeys: DEFAULT_PII_KEYS };
}

// Capped in size and time (src/consumer/ingestUpload.ts); a failure throws and the message retries.
const fetchCsv = (url: string) => fetchReportCsv(url);

// The Box client, or undefined while this environment has no Box folder or is missing a Box
// credential (the drop-off is then off: the route ignores the webhook, and a drop-off message
// waits on the queue's backoff, see processDropoffMessage). Built once per request / queue batch,
// so the token it fetches is cached for that batch.
function boxClientFor(env: Env, config: BenevityImportConfig): HttpBoxClient | undefined {
  const { BOX_CLIENT_ID: clientId, BOX_CLIENT_SECRET: clientSecret, BOX_ENTERPRISE_ID: enterpriseId } = env;
  if (config.box === null || !clientId || !clientSecret || !enterpriseId) return undefined;
  return new HttpBoxClient(config.box, { clientId, clientSecret, enterpriseId });
}

function writeQueue(env: Env) {
  return {
    sendBatch: (messages: BenevityQueueMessage[]) =>
      env.WRITE_QUEUE.sendBatch(messages.map((body) => ({ body }))).then(() => undefined),
  };
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // configFor validates synchronously and must keep throwing synchronously (before any
    // routing or rate-limit check) on a misconfigured ENVIRONMENT — see index.test.ts.
    const config = configFor(env);

    // Checked before any routing, D1, or Monday work — see README "Reliability: traffic and
    // cost limits". REQUEST_RATE_LIMITER is provisioned in cloudflare.config.ts.
    return checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) }).then((limited) => {
      if (limited) return limited;

      // The route is told there is no Box folder when it can't be used, so it answers 200 without
      // enqueuing a drop-off no consumer could run. Names no secret.
      const boxDisabled = config.box !== null && boxClientFor(env, config) === undefined;
      if (boxDisabled && new URL(request.url).pathname === BOX_WEBHOOK_PATH) {
        console.error('benevity-import: box drop-off not configured (missing Box credentials)');
      }
      const app = createApp({
        mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        uploadStore: new D1UploadStore(env.DB),
        disbursementStore: new D1DisbursementStore(env.DB),
        rowStore: new D1RowStore(env.DB),
        dropoffStore: new D1DropoffStore(env.DB),
        boxWebhookKeys: { primary: env.BOX_WEBHOOK_PRIMARY_KEY, secondary: env.BOX_WEBHOOK_SECONDARY_KEY },
        config: boxDisabled ? { ...config, box: null } : config,
        gate: () => skipContext(env),
        queue: writeQueue(env),
        webhookSecret: env.BENEVITY_WEBHOOK_SECRET,
        jwtPolicy: {
          signingSecret: env.MONDAY_SIGNING_SECRET, required: jwtRequired(env.MONDAY_WEBHOOK_JWT_REQUIRED),
          ...(config.monday.accountId !== undefined ? { accountId: String(config.monday.accountId) } : {}),
        },
        now: () => new Date().toISOString(),
      });
      return app.fetch(request, env, ctx);
    });
  },

  async queue(batch: MessageBatch<BenevityQueueMessage>, env: Env): Promise<void> {
    const config = configFor(env);

    // The dead-letter queue is "<write queue>-dlq" in both environments
    // (benevity-import-writes-dlq, benevity-import-writes-sandbox-dlq) — see
    // src/consumer/deadLetters.ts (GL#60). Anything else is refused rather than guessed at.
    const isDeadLetterQueue = batch.queue.endsWith(DLQ_SUFFIX);
    const queueName = queueBaseName(isDeadLetterQueue ? batch.queue.slice(0, -DLQ_SUFFIX.length) : batch.queue);
    if (queueName !== WRITE_QUEUE) {
      throw new Error(`benevity-import: no consumer for queue "${batch.queue}"`);
    }
    const boxClient = boxClientFor(env, config);
    if (isDeadLetterQueue) {
      await processDeadLetters([...batch.messages], {
        ...(boxClient ? { boxClient } : {}),
        dropoffStore: new D1DropoffStore(env.DB),
        rowStore: new D1RowStore(env.DB),
        uploadStore: new D1UploadStore(env.DB),
        mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
        config,
        writesOn: (await readWriteMode(env, WORKER)) === 'on',
      });
      return;
    }

    const gate = await skipContext(env);
    await consumeBenevityBatch([...batch.messages], {
      uploadStore: new D1UploadStore(env.DB),
      rowStore: new D1RowStore(env.DB),
      disbursementStore: new D1DisbursementStore(env.DB),
      aliasStore: new D1AliasStore(env.DB),
      ...(boxClient ? { boxClient } : {}),
      dropoffStore: new D1DropoffStore(env.DB),
      mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
      config,
      queue: writeQueue(env),
      fetchCsv,
      now: () => new Date().toISOString(),
    }, gate);
  },

  // Daily PII retention pass (D1 only, no Monday write, so the write switch does not gate it): raw Benevity rows are kept only for replay/debugging, so they're
  // emptied once the write has been in Monday long enough (or, for rows that never resolved,
  // after the longer unresolved-row window). Same shape as funraise-sync's scheduled handler.
  // Then, while writes are `on`, the dead-letter sweep (GL#60) — which is a Monday write.
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    const config = configFor(env);
    const dayMs = 24 * 60 * 60 * 1000;
    const store = new D1RowStore(env.DB);
    const writtenCutoff = new Date(Date.now() - config.benevityImport.rawRowRetentionDays * dayMs).toISOString();
    const unresolvedCutoff = new Date(
      Date.now() - config.benevityImport.unresolvedRowRetentionDays * dayMs
    ).toISOString();
    const purgedWritten = await store.purgeWrittenRawRows(writtenCutoff);
    const purgedUnresolved = await store.purgeUnresolvedRawRows(unresolvedCutoff);
    if (purgedWritten > 0 || purgedUnresolved > 0) {
      console.log(
        `benevity-import scheduled: purged raw_row from ${purgedWritten} written (older than ${writtenCutoff}) and ${purgedUnresolved} unresolved (older than ${unresolvedCutoff}) rows`
      );
    }

    if ((await readWriteMode(env, WORKER)) !== 'on') return;
    const swept = await sweepDeadLetteredRows({
      rowStore: store,
      mondayClient: new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env)),
      config,
    });
    if (swept.posted.length > 0 || swept.failed.length > 0) {
      console.log(
        `benevity-import scheduled: posted worklist items for ${swept.posted.length} dead-lettered row(s)` +
          (swept.failed.length > 0 ? `; ${swept.failed.length} failed and wait for tomorrow (${swept.failed.join(', ')})` : '')
      );
    }
  },
};
