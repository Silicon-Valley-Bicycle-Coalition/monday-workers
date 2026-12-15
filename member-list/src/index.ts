// member-list entrypoint: one webhook and one queue, gated by the fleet write switch (src/flags.ts).
//
//   POST /webhooks/monday/member-list  Status set to Build list on a Member List Requests item:
//               the item is enqueued (webhook/route.ts). The queue consumer (consumer/buildList.ts)
//               reads both People boards and donation-rollups' membership_runs, and puts the
//               member list for the item's As of date back on the item as two CSV files.
//
// Write mode `on` runs live, `off` is a dry run (reads everything, logs each write it would make),
// `hold`/unknown holds the queue. No crons: a list is built only when staff ask for one.
import { configFor } from './config';
import { consumeRequests, logDeadLetters, type RequestMessage } from './consumer/buildList';
import { readPeriods } from './db/periods';
import { environmentOf } from './environment';
import { DEFAULT_PII_KEYS, readLogLevel, readWriteMode, type SkipContext } from './flags';
import { HttpMemberListMondayClient } from './monday/client';
import { tokenProviderFor, type MondayTokenSource } from './monday/graphql';
import { jwtRequired } from './mondayJwt';
import { checkRequestRateLimit } from './rateLimit';
import { createApp } from './webhook/route';

const WORKER = 'member-list';
const MONDAY_API_URL = 'https://api.monday.com/v2';

// The request queue and its dead-letter queue, per environment (wrangler.jsonc). Anything else is
// refused rather than guessed at.
const REQUEST_QUEUES: readonly string[] = ['member-list-requests', 'member-list-requests-sandbox'];
const DEAD_LETTER_QUEUES: readonly string[] = ['member-list-requests-dlq', 'member-list-requests-sandbox-dlq'];

// The generated Env types MONDAY_AUTH as a bare Service; at runtime it is the broker's SyncToken
// entrypoint.
type TokenEnv = { MONDAY_AUTH?: MondayTokenSource; MONDAY_API_TOKEN?: string };

// The app's Signing Secret (wrangler secret put MONDAY_SIGNING_SECRET); a secret, so not in the generated Env.
type WebhookEnv = Env & { MONDAY_SIGNING_SECRET?: string };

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
    // Before any routing or Monday work: a flood costs the configured rate, not a request each.
    const limited = await checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) });
    if (limited) return limited;
    const app = createApp({
      config,
      queue: env.REQUEST_QUEUE as Queue<RequestMessage>,
      gate: async () => skipContext(env, await readWriteMode(env, WORKER)),
      jwtPolicy: { signingSecret: (env as WebhookEnv).MONDAY_SIGNING_SECRET, required: jwtRequired(env.MONDAY_WEBHOOK_JWT_REQUIRED), accountId: String(config.monday.accountId) },
    });
    return app.fetch(request, env, ctx);
  },

  async queue(batch: MessageBatch<RequestMessage>, env: Env): Promise<void> {
    if (DEAD_LETTER_QUEUES.includes(batch.queue)) {
      logDeadLetters(batch.messages);
      return;
    }
    if (!REQUEST_QUEUES.includes(batch.queue)) throw new Error(`member-list: no consumer for queue "${batch.queue}"`);

    const config = configFor(env);
    const gate = await skipContext(env, await readWriteMode(env, WORKER));
    if (config.requestsBoard === null) {
      // Production has no requests board yet: nothing to answer, so drain.
      for (const message of batch.messages) message.ack();
      console.log('member-list: no requests board configured; messages dropped');
      return;
    }
    await consumeRequests([...batch.messages], {
      monday: new HttpMemberListMondayClient(MONDAY_API_URL, tokenProviderFor(env as unknown as TokenEnv), config),
      config,
      periods: () => readPeriods(env.DB),
      now: () => new Date(),
    }, gate);
  },
} satisfies ExportedHandler<Env, RequestMessage>;
