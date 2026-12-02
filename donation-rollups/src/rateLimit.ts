import { secretsMatch } from './secret';
import { checkMondayWebhookJwt, type MondayJwtPolicy } from './mondayJwt';

export interface RequestRateLimiter {
  limit(key: string): Promise<{ success: boolean }>;
}

export const MONDAY_WEBHOOK_PATH = '/webhooks/monday/donations';

// Issue GL#27: Monday delivers every webhook from a small pool of IPs, so a bulk edit of more than
// 60 gifts blew through the per-IP limit and Monday's own deliveries got 429s. A delivery that
// passes the webhook's own check (right method, exact path, matching ?secret=) skips the
// limiter; anything else — a guessed secret, the right secret on another route — is limited as
// before, so the exemption can't be reached without the secret. No I/O.
// With a signing secret configured, the delivery must also carry a valid Monday JWT (2026-11-30
// audit): the URL secret alone is a credential that sits in Monday's webhook settings and in logs,
// so it no longer buys the exemption by itself. The JWT check reads only the Authorization header
// and the URL (one HMAC, no body), so it stays cheap enough to run before the limiter. Without a
// signing secret (a fork that hasn't set one), the URL check alone decides, as before.
export async function isVerifiedMondayWebhook(
  request: Request,
  webhookSecret: string | undefined,
  jwtPolicy: MondayJwtPolicy = {},
  nowSeconds?: number,
): Promise<boolean> {
  if (request.method !== 'POST') return false;
  const url = new URL(request.url);
  if (url.pathname !== MONDAY_WEBHOOK_PATH) return false;
  if (!(await secretsMatch(url.searchParams.get('secret') ?? undefined, webhookSecret))) return false;
  if (!jwtPolicy.signingSecret) return true;
  const jwt = await checkMondayWebhookJwt(request.headers.get('Authorization') ?? undefined, request.url, jwtPolicy, nowSeconds);
  return jwt.accept && jwt.verified;
}

// A blanket per-IP guard checked before any routing, D1, or Monday work — see README
// "Reliability: traffic and cost limits". Covers the /custodian/* routes and every webhook call
// that fails verification (isVerifiedMondayWebhook above); a flood of such requests costs at most
// REQUEST_RATE_LIMITER's configured rate instead of one full request per delivery.
// Keyed on CF-Connecting-IP, the header Cloudflare's edge sets to the real client IP on every
// Internet request; local dev and tests never see it, so they fall back to a fixed key (the
// binding's own local simulation doesn't share state with production either way).
export async function checkRequestRateLimit(request: Request, limiter: RequestRateLimiter): Promise<Response | null> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'local';
  const { success } = await limiter.limit(ip);
  return success ? null : new Response('rate limit exceeded', { status: 429 });
}
