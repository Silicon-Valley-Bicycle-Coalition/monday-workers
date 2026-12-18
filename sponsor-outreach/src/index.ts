import { buildList } from './build';
import { configFor } from './config';
import { environmentOf } from './environment';
import { messageDisposition, readWriteMode, retryDelaySeconds, stampFor } from './flags';
import { HttpOutreachClient } from './monday/client';
import { tokenProviderFor } from './monday/graphql';
import { checkRequestRateLimit } from './rateLimit';
import { secretsMatch } from './secret';
import type { BuildMessage, Env } from './types';
import { InvalidWebhookPayloadError, parseBuildWebhookPayload, payloadShape } from './webhook';

const WORKER = 'sponsor-outreach';
export const BUILD_ROUTE = '/webhooks/monday/build-list';

const log = (line: Record<string, unknown>): void => console.log(JSON.stringify({ worker: WORKER, ...line }));

// Monday's "send a webhook" action has no header field, so the secret rides in the URL
// (?secret=...) as well as X-Webhook-Secret. That puts it in this Worker's request logs: treat
// them as holding a live secret, and rotate BUILD_WEBHOOK_SECRET if access to them widens.
async function authorized(request: Request, url: URL, env: Env): Promise<boolean> {
  const presented = request.headers.get('X-Webhook-Secret') ?? url.searchParams.get('secret') ?? undefined;
  return secretsMatch(presented, env.BUILD_WEBHOOK_SECRET);
}

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const limited = await checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) });
  if (limited) return limited;

  const url = new URL(request.url);
  if (url.pathname !== BUILD_ROUTE) return new Response('Not found', { status: 404 });
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
  if (!(await authorized(request, url, env))) return new Response('unauthorized', { status: 401 });

  const body: unknown = await request.json().catch(() => null);
  // Monday checks a new webhook URL by posting {"challenge": "..."} and expecting it back.
  if (typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).challenge === 'string') {
    return Response.json({ challenge: (body as { challenge: string }).challenge });
  }

  let payload;
  try {
    payload = parseBuildWebhookPayload(body);
  } catch (error) {
    if (!(error instanceof InvalidWebhookPayloadError)) throw error;
    log({ event: 'build-bad-payload', reason: error.message, ...payloadShape(body) });
    return new Response(`bad request: ${error.message}`, { status: 400 });
  }

  const config = configFor(env);
  if (payload.boardId !== null && String(payload.boardId) !== config.outreach.boardId) {
    log({ event: 'build-refused', itemId: String(payload.itemId), reason: 'wrong-board' });
    return new Response('not the Sponsor Outreach board', { status: 404 });
  }

  // A press while writes are off is stamped, so it stays a dry run even if the switch flips first.
  const mode = await readWriteMode(env, WORKER);
  await env.BUILD_QUEUE.send({ itemId: String(payload.itemId), ...stampFor(mode) });
  log({ event: 'build-queued', itemId: String(payload.itemId), mode, environment: environmentOf(env) });
  return Response.json({ queued: true }, { status: 202 });
}

export async function handleQueue(batch: MessageBatch<BuildMessage>, env: Env): Promise<void> {
  const mode = await readWriteMode(env, WORKER);
  const cfg = configFor(env);
  for (const msg of batch.messages) {
    const disposition = messageDisposition(mode, msg.body);
    if (disposition === 'retry') {
      log({ event: 'build-held', itemId: msg.body.itemId, mode });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
      continue;
    }
    try {
      const client = new HttpOutreachClient(cfg, tokenProviderFor(env));
      await buildList(msg.body.itemId, { cfg, client, write: disposition === 'write', log });
      msg.ack();
    } catch (error) {
      // Messages from Monday can carry names; log the error class only.
      log({ event: 'build-failed', itemId: msg.body.itemId, attempts: msg.attempts, error: error instanceof Error ? error.name : 'unknown' });
      msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
    }
  }
}

export default {
  fetch: (request, env) => handleFetch(request, env),
  queue: (batch, env) => handleQueue(batch, env),
} satisfies ExportedHandler<Env, BuildMessage>;
