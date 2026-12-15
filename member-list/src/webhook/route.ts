// POST /webhooks/monday/member-list: Monday's "column changed" webhook on the Member List Requests
// board's Status column. Registered through monday-auth's Staff sync app, so every delivery carries
// a JWT (src/mondayJwt.ts; MONDAY_WEBHOOK_JWT_REQUIRED is "true"). The route only enqueues the
// item when Status became Build list; the consumer (consumer/buildList.ts) checks the item against
// Monday again before it reads anything, because the JWT does not sign the body.
import { Hono } from 'hono';
import type { MemberListConfig } from '../config';
import type { RequestMessage } from '../consumer/buildList';
import { stampFor, type SkipContext } from '../flags';
import { redactText } from '../logSafe';
import { checkMondayWebhookJwt, type MondayJwtPolicy } from '../mondayJwt';

export interface AppDeps {
  config: MemberListConfig;
  queue: { send(message: RequestMessage): Promise<unknown> };
  /** The write switch's mode and log level, read once per accepted request, after the JWT check. */
  gate: () => Promise<SkipContext>;
  jwtPolicy: MondayJwtPolicy;
}

function isChallenge(body: unknown): body is { challenge: string } {
  return typeof body === 'object' && body !== null && typeof (body as Record<string, unknown>).challenge === 'string';
}

interface StatusEvent { itemId: string; boardId: string; columnId: string; label: string }

// A change on a status column: { event: { pulseId, boardId, columnId, value: { label: { text } } } }.
export function statusEvent(body: unknown): StatusEvent | null {
  const e = (body as { event?: Record<string, unknown> } | null)?.event;
  if (typeof e !== 'object' || e === null) return null;
  const { pulseId, boardId, columnId, value } = e;
  if ((typeof pulseId !== 'number' && typeof pulseId !== 'string') || (typeof boardId !== 'number' && typeof boardId !== 'string') || typeof columnId !== 'string') return null;
  if (!/^\d+$/.test(String(pulseId))) return null;
  const label = typeof value === 'object' && value !== null ? (value as { label?: { text?: unknown } }).label?.text : undefined;
  return { itemId: String(pulseId), boardId: String(boardId), columnId, label: typeof label === 'string' ? label : '' };
}

export function createApp(deps: AppDeps) {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true }));

  app.post('/webhooks/monday/member-list', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ ok: false, error: 'invalid JSON body' }, 400);
    }
    // The subscribe handshake: an echo with no side effect, answered before anything else.
    if (isChallenge(body)) return c.json(body, 200);

    const jwt = await checkMondayWebhookJwt(c.req.header('Authorization'), c.req.url, deps.jwtPolicy);
    if (!jwt.accept) {
      console.error(`member-list webhook: rejected delivery: JWT ${jwt.reason}`);
      return c.json({ ok: false }, 401);
    }
    if (!jwt.verified && jwt.note === 'missing') {
      console.warn('member-list webhook: delivery carried no Authorization JWT; accepted because MONDAY_WEBHOOK_JWT_REQUIRED is not true');
    }

    const board = deps.config.requestsBoard;
    const event = statusEvent(body);
    if (board === null || event === null || event.boardId !== String(board.boardId) || event.columnId !== board.columns.status || event.label !== board.statusLabels.build) {
      return c.json({ ok: true, ignored: true }, 200);
    }

    // Under `hold` or `unknown` the message is enqueued as under `on`: the consumer holds it and
    // retries with backoff. Under `off` it is stamped, so it stays a dry run.
    const gate = await deps.gate();
    const stamp = stampFor(gate.mode);
    try {
      await deps.queue.send({ itemId: event.itemId, ...(stamp.writeStamp ? { dropped: true as const } : {}) });
    } catch (err) {
      console.error(`member-list webhook: failed to enqueue item ${event.itemId}: ${err instanceof Error ? redactText(err.message) : 'unknown error'}`);
      return c.json({ ok: false }, 500);
    }
    return c.json({ ok: true, enqueued: 1 }, 200);
  });

  return app;
}
