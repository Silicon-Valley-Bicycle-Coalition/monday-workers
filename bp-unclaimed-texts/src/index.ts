import { Hono } from 'hono';
import { configFor, environmentOf, type EnvironmentBindings, type WorkerConfig } from './environment';
import { InvalidWebhookPayloadError, parseEventWebhookPayload, payloadShape } from './webhook';
import { timingSafeEqual } from './timingSafeEqual';
import { checkRequestRateLimit } from './rateLimit';
import { readCheckIns, readEventItem, type CheckInBoardConfig, type EventBoardConfig } from './boards';
import { claimText, releaseText } from './textGuard';
import { markTexted, writeEventStatus } from './statusWrites';
import { senderFor, type TextSender } from './textSender';
import { unclaimedText } from './message';
import { redactPhones } from './phone';
import { tokenProviderFor, type MondayTokenSource, type TokenProvider } from './mondayApi';
import { DEFAULT_PII_KEYS, logSkip, readLogLevel, readWriteMode, redactPayload } from './flags';
import production from '../config/production.json';
import sandbox from '../config/sandbox.json';

export interface Env extends EnvironmentBindings {
  WEBHOOK_SECRET: string;
  // Monday access: the monday-auth broker's SyncToken entrypoint (wrangler.jsonc services).
  // MONDAY_API_TOKEN is read only when the binding is missing, as under local `wrangler dev`.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  REQUEST_RATE_LIMITER: RateLimit;
  // Write-switch flags KV (src/flags.ts); a missing binding reads as mode `unknown`.
  FLAGS?: KVNamespace;
  // Per-guest send guard (src/textGuard.ts, migrations/). Missing, nothing is sent (503).
  DB?: D1Database;
}

const WORKER = 'bp-unclaimed-texts';

const app = new Hono<{ Bindings: Env }>();

// Checked before any routing or Monday reads; registered first so it gates every route below.
app.use('*', async (c, next) => {
  const limited = await checkRequestRateLimit(c.req.raw, { limit: (key) => c.env.REQUEST_RATE_LIMITER.limit({ key }) });
  if (limited) return limited;
  await next();
});

// Monday's "Send a webhook" action has no custom-header field, so the shared secret rides in the
// URL (?secret=…) as well as the X-Webhook-Secret header. It lands in Cloudflare access logs; treat
// those logs as holding a live secret. Same as bp-feedback-notify.
function isAuthorized(c: { req: { header: (name: string) => string | undefined; query: (name: string) => string | undefined } }, env: Env): boolean {
  if (!env.WEBHOOK_SECRET) return false;
  const provided = c.req.header('X-Webhook-Secret') ?? c.req.query('secret') ?? '';
  return timingSafeEqual(provided, env.WEBHOOK_SECRET);
}

app.post('/webhook/bp-unclaimed-texts', async (c) => {
  if (!isAuthorized(c, c.env)) return c.text('unauthorized', 401);

  const body = await c.req.json().catch(() => null);

  // Monday verifies a newly connected webhook URL by POSTing `{"challenge": "..."}` and expecting
  // it echoed back. Handled before payload validation and before the write switch.
  if (body !== null && typeof body === 'object' && typeof (body as Record<string, unknown>).challenge === 'string') {
    return c.json({ challenge: (body as { challenge: string }).challenge });
  }

  let payload;
  try {
    payload = parseEventWebhookPayload(body);
  } catch (error) {
    if (error instanceof InvalidWebhookPayloadError) {
      console.warn(JSON.stringify({ event: 'bp-unclaimed-bad-payload', worker: WORKER, reason: error.message, ...payloadShape(body) }));
      return c.text(`bad request: ${error.message}`, 400);
    }
    throw error;
  }
  const { itemId } = payload;

  const mode = await readWriteMode(c.env, WORKER);
  if (mode === 'hold' || mode === 'unknown') {
    // Nothing is queued here, so a 503 is the only way to keep the request alive: Monday retries.
    console.log(JSON.stringify({ event: 'bp-unclaimed-held', worker: WORKER, mode, itemId }));
    return c.text('writes are held', 503);
  }
  if (mode === 'off') {
    const logLevel = await readLogLevel(c.env, WORKER);
    logSkip(
      { worker: WORKER, environment: environmentOf(c.env), mode, logLevel, deliveryId: String(itemId), piiKeys: DEFAULT_PII_KEYS },
      'Unclaimed bike texts',
      'sendUnclaimedTexts',
      redactPayload(payload, DEFAULT_PII_KEYS),
    );
    return c.json({ accepted: false, skipped: true, itemId });
  }

  const environment = environmentOf(c.env);
  const config = configFor(c.env, production as WorkerConfig, sandbox as WorkerConfig);
  if (config.event === null || config.checkIns === null) {
    console.error(JSON.stringify({ event: 'bp-unclaimed-misconfigured', environment, itemId, reason: 'no boards configured for this environment' }));
    return c.json({ accepted: false, itemId }, 500);
  }

  let token: TokenProvider;
  let sender: TextSender;
  try {
    token = tokenProviderFor({ MONDAY_AUTH: c.env.MONDAY_AUTH, MONDAY_API_TOKEN: c.env.MONDAY_API_TOKEN || undefined });
    sender = senderFor(config.sender, environment);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'bp-unclaimed-misconfigured', environment, itemId, reason }));
    return c.json({ accepted: false, itemId }, 500);
  }

  let eventItem;
  try {
    eventItem = await readEventItem(config.event, token, itemId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'bp-unclaimed-event-read-failed', environment, itemId, error: message }));
    return c.json({ accepted: false, itemId }, 502);
  }
  if (eventItem.kind === 'not-found' || eventItem.kind === 'wrong-board') {
    console.error(JSON.stringify({ event: 'bp-unclaimed-event-refused', environment, itemId, reason: eventItem.kind }));
    return c.json({ accepted: false, itemId }, 404);
  }
  if (eventItem.kind === 'not-requested') {
    // A replayed webhook, or staff changed the column away from Send Now. 200 so Monday doesn't retry.
    console.log(JSON.stringify({ event: 'bp-unclaimed-not-requested', environment, itemId }));
    return c.json({ accepted: false, notRequested: true, itemId });
  }

  const db = c.env.DB;
  if (!db) {
    console.error(JSON.stringify({ event: 'bp-unclaimed-guard-failed', environment, itemId, error: 'DB binding is not set' }));
    return c.json({ accepted: false, itemId }, 503);
  }

  // Answer Monday now and text in the background, so a slow run never trips Monday's webhook
  // timeout into a retry. The D1 guard stops a retry from texting anyone twice anyway.
  c.executionCtx.waitUntil(
    sendUnclaimedTexts({
      environment,
      eventItemId: itemId,
      eventName: eventItem.eventName,
      eventConfig: config.event,
      checkInConfig: config.checkIns,
      maxTexts: config.maxTextsPerEvent,
      token,
      sender,
      db,
    }),
  );
  return c.json({ accepted: true, itemId }, 202);
});

export interface RunInput {
  environment: string;
  eventItemId: number;
  eventName: string;
  eventConfig: EventBoardConfig;
  checkInConfig: CheckInBoardConfig;
  maxTexts: number;
  token: TokenProvider;
  sender: TextSender;
  db: D1Database;
  now?: () => Date;
}

export interface RunResult {
  sent: number;
  failed: number;
  alreadyTexted: number;
  outcome: 'sent' | 'failed';
}

/** Texts every eligible guest of one event, once each, then writes Sent or Send Failed on the event. */
export async function sendUnclaimedTexts(input: RunInput): Promise<RunResult> {
  const { environment, eventItemId, token, sender, db } = input;
  const now = input.now ?? (() => new Date());
  const result: RunResult = { sent: 0, failed: 0, alreadyTexted: 0, outcome: 'sent' };

  let summary;
  try {
    summary = await readCheckIns(input.checkInConfig, token, eventItemId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ event: 'bp-unclaimed-checkins-read-failed', environment, itemId: eventItemId, error: message }));
    result.outcome = 'failed';
    await writeEventStatus(input.eventConfig, token, eventItemId, 'failed');
    return result;
  }

  if (summary.recipients.length > input.maxTexts) {
    console.error(
      JSON.stringify({ event: 'bp-unclaimed-too-many', environment, itemId: eventItemId, eligible: summary.recipients.length, max: input.maxTexts }),
    );
    result.outcome = 'failed';
    await writeEventStatus(input.eventConfig, token, eventItemId, 'failed');
    return result;
  }

  for (const guest of summary.recipients) {
    const claimedAt = now().getTime();
    let claimed: boolean;
    try {
      claimed = await claimText(db, guest.checkInId, eventItemId, claimedAt);
    } catch (error) {
      // Fail closed: a guard we can't check sends nothing.
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'bp-unclaimed-guard-failed', environment, itemId: eventItemId, checkInId: guest.checkInId, error: message }));
      result.failed++;
      continue;
    }
    if (!claimed) {
      result.alreadyTexted++;
      continue;
    }
    try {
      await sender.send({ checkInId: guest.checkInId, to: guest.phone, body: unclaimedText({ tag: guest.tag, eventName: input.eventName }) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ event: 'bp-unclaimed-send-failed', environment, itemId: eventItemId, checkInId: guest.checkInId, error: redactPhones(message) }));
      result.failed++;
      await releaseText(db, guest.checkInId, claimedAt).catch(() => {
        console.error(JSON.stringify({ event: 'bp-unclaimed-guard-release-failed', environment, checkInId: guest.checkInId }));
      });
      continue;
    }
    result.sent++;
    await markTexted(input.checkInConfig, token, guest.checkInId, now());
  }

  result.outcome = result.failed > 0 ? 'failed' : 'sent';
  console.log(
    JSON.stringify({
      event: 'bp-unclaimed-run',
      environment,
      itemId: eventItemId,
      sender: sender.kind,
      checkIns: summary.total,
      sent: result.sent,
      failed: result.failed,
      alreadyTexted: result.alreadyTexted,
      skipped: summary.skipped,
    }),
  );
  await writeEventStatus(input.eventConfig, token, eventItemId, result.outcome);
  return result;
}

export default app;
