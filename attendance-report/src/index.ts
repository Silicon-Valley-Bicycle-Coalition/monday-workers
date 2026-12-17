import { Hono } from 'hono';
import type { JWTVerifyGetKey } from 'jose';
import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { devBypassAllowed, remoteKeysFor, verifyAccess } from './access';
import { validateConfig, type ReportConfig } from './config';
import { createConfigSelector } from './environment';
import { HttpMondayClient, type ReportMondayClient } from './monday/client';
import { tokenProviderFor, type MondayTokenSource } from './monday/graphql';
import { checkRequestRateLimit } from './rateLimit';
import { parseCountRequest, runCount } from './report';

export interface Env {
  ASSETS: Fetcher;
  // monday-auth's ReadOnlyToken entrypoint (a worker binding in cloudflare.config.ts).
  MONDAY_AUTH: MondayTokenSource;
  REQUEST_RATE_LIMITER: RateLimit;
  ENVIRONMENT?: string;
  // Set only in the git-ignored .dev.vars; honored only for localhost URLs.
  ACCESS_DEV_BYPASS?: string;
}

export interface AppDeps {
  keys?: JWTVerifyGetKey;
  // Tests: a fake Monday, and Access values (the shipped aud is empty until the application exists).
  monday?: (config: ReportConfig, env: Env) => ReportMondayClient;
  accessOverride?: ReportConfig['access'];
}

const NO_STORE = 'private, no-store';
// The page loads only its own script and stylesheet and fetches only this origin.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:",
  "font-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ');

const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });
const errorName = (err: unknown) => (err instanceof Error ? err.name : 'unknown');

export function createApp(deps: AppDeps = {}): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const mondayFor = deps.monday ?? ((config: ReportConfig, env: Env) => new HttpMondayClient(config, tokenProviderFor(env)));

  // Rate limit first, then the Access gate in front of every route, assets included.
  app.use('*', async (c, next) => {
    const limited = await checkRequestRateLimit(c.req.raw, { limit: (key) => c.env.REQUEST_RATE_LIMITER.limit({ key }) });
    if (limited) return limited;
    if (!devBypassAllowed(c.req.raw, c.env)) {
      const access = deps.accessOverride ?? configFor(c.env).access;
      if (!access.teamDomain || !access.aud) return new Response('Forbidden', { status: 403 });
      const keys = deps.keys ?? remoteKeysFor(access.teamDomain);
      if (!(await verifyAccess(c.req.raw, access, keys))) return new Response('Forbidden', { status: 403 });
    }
    await next();
  });

  // CSRF guard (member-map's): the Access cookie rides along cross-site, so a POST must be JSON
  // (a plain form can't send it without a preflight this Worker never answers) and same-origin.
  app.use('/api/*', async (c, next) => {
    if (c.req.method === 'POST') {
      const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (type !== 'application/json') return c.json({ error: 'requests must be sent as application/json' }, 415, { 'Cache-Control': NO_STORE });
      const site = c.req.header('sec-fetch-site');
      if (site !== undefined && site !== 'same-origin') return c.json({ error: 'cross-site requests are not allowed' }, 403, { 'Cache-Control': NO_STORE });
    }
    await next();
  });

  app.get('/api/options', (c) => {
    const config = configFor(c.env);
    return c.json({ funders: config.funders, programs: config.programs }, 200, { 'Cache-Control': NO_STORE });
  });

  app.post('/api/count', async (c) => {
    const config = configFor(c.env);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'expected a JSON object' }, 400, { 'Cache-Control': NO_STORE });
    }
    const request = parseCountRequest(body, config);
    if (typeof request === 'string') return c.json({ error: request }, 400, { 'Cache-Control': NO_STORE });
    try {
      const result = await runCount(request, config, mondayFor(config, c.env));
      // Counts only: the page never receives a name or an email.
      const range = `${request.from}..${request.to}`;
      console.log(`attendance-report: ${request.mode} ${range}: ${result.events.length} events, ${result.attendees.unique} attendees, ${result.registrants.unique} registrants`);
      return c.json(result, 200, { 'Cache-Control': NO_STORE });
    } catch (err) {
      // Error name only: a message could echo a Monday response.
      console.error(`attendance-report: count failed: ${errorName(err)}`);
      return c.json({ error: 'Monday could not be read just now. Try again in a minute.' }, 502, { 'Cache-Control': NO_STORE });
    }
  });

  app.all('/api/*', (c) => c.json({ error: 'not found' }, 404, { 'Cache-Control': NO_STORE }));

  app.all('*', async (c) => {
    const asset = await c.env.ASSETS.fetch(c.req.raw);
    const res = new Response(asset.body, asset);
    res.headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    return res;
  });

  return app;
}

export default createApp();
