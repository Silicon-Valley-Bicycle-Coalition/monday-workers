import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { emailRows, eventRows, givingRows, monthWindow, toCsv } from './aggregate';
import { validateConfig, type FeedConfig } from './config';
import { createConfigSelector } from './environment';
import { HttpMondayClient, type FeedMondayClient } from './monday/client';
import { tokenProviderFor, type MondayTokenSource } from './monday/graphql';
import { checkRequestRateLimit } from './rateLimit';
import { secretsMatch } from './secretsMatch';

export interface Env {
  // monday-auth's ReadOnlyToken entrypoint (cloudflare.config.ts MONDAY_AUTH binding). This Worker never writes to Monday.
  MONDAY_AUTH: MondayTokenSource;
  // The latest feed, written whole by the daily cron and read by GET /v1/monthly.csv.
  FEED: KVNamespace;
  REQUEST_RATE_LIMITER: RateLimit;
  // Bearer secret the Google Sheet's Apps Script sends (cf workers secrets update FEED_TOKEN).
  FEED_TOKEN?: string;
  ENVIRONMENT?: string;
}

export const FEED_KEY = 'monthly.csv';
export interface FeedMetadata { generatedAt: string; rows: number }

const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });

// Reads every board first and writes the feed once at the end, so a failed run (a Monday outage,
// a missing board) leaves yesterday's feed in place rather than a partial one.
export async function buildFeed(monday: FeedMondayClient, config: FeedConfig, now: Date): Promise<{ csv: string; rows: number }> {
  const d = config.donations;
  const r = config.registrations;
  const e = config.emailResults;
  const [donations, events, registrations, emails] = await Promise.all([
    monday.readBoard(d.boardId, Object.values(d.columns)),
    monday.readBoard(config.events.boardId, Object.values(config.events.columns)),
    monday.readBoard(r.boardId, Object.values(r.columns)),
    monday.readBoard(e.boardId, Object.values(e.columns)),
  ]);
  const months = monthWindow(now, config.months);
  const rows = [...givingRows(donations, config, months), ...eventRows(events, registrations, config, months), ...emailRows(emails, config, months)];
  return { csv: toCsv(rows), rows: rows.length };
}

export async function refreshFeed(env: Env, now = new Date(), monday?: FeedMondayClient): Promise<FeedMetadata> {
  const config = configFor(env);
  const client = monday ?? new HttpMondayClient(config.monday.apiUrl, tokenProviderFor(env));
  const { csv, rows } = await buildFeed(client, config, now);
  const metadata: FeedMetadata = { generatedAt: now.toISOString(), rows };
  await env.FEED.put(FEED_KEY, csv, { metadata });
  console.log(`dashboard-feed: wrote ${rows} rows`);
  return metadata;
}

const errorName = (err: unknown) => (err instanceof Error ? err.name : 'unknown');

// The presented bearer token against the secret, in constant time. An unset or empty secret
// refuses everyone rather than accepting an empty token.
async function authorized(request: Request, secret: string | undefined): Promise<boolean> {
  const match = /^Bearer (.+)$/.exec(request.headers.get('Authorization') ?? '');
  return secretsMatch(match?.[1], secret);
}

const NO_STORE = 'private, no-store';
const text = (body: string, status: number) => new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': NO_STORE } });

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const limited = await checkRequestRateLimit(request, { limit: (key) => env.REQUEST_RATE_LIMITER.limit({ key }) });
  if (limited) return limited;
  const url = new URL(request.url);
  if (request.method !== 'GET') return text('method not allowed', 405);

  // When the feed was last built, for a watchdog or a quick check. No data, so no token.
  if (url.pathname === '/health') {
    const { metadata } = await env.FEED.getWithMetadata<FeedMetadata>(FEED_KEY);
    return Response.json({ ok: true, generatedAt: metadata?.generatedAt ?? null }, { headers: { 'Cache-Control': NO_STORE } });
  }

  if (url.pathname === '/v1/monthly.csv') {
    if (!(await authorized(request, env.FEED_TOKEN))) return text('unauthorized', 401);
    const { value, metadata } = await env.FEED.getWithMetadata<FeedMetadata>(FEED_KEY);
    if (value === null) return text('no feed yet: the daily run has not completed', 503);
    return new Response(value, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Cache-Control': NO_STORE,
        'X-Generated-At': metadata?.generatedAt ?? '',
      },
    });
  }

  return text('not found', 404);
}

export default {
  fetch: handleFetch,
  async scheduled(_controller: ScheduledController, env: Env): Promise<void> {
    try {
      await refreshFeed(env);
    } catch (err) {
      // Error name only, never a message (which could echo a Monday response).
      console.error(`dashboard-feed: refresh failed: ${errorName(err)}`);
      throw new Error(`dashboard-feed: refresh failed: ${errorName(err)}`);
    }
  },
} satisfies ExportedHandler<Env>;
