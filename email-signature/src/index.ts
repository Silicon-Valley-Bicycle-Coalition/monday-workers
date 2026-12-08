import { Hono, type MiddlewareHandler } from 'hono';
import type { JWTVerifyGetKey } from 'jose';
import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { devBypassAllowed, remoteKeysFor, verifyAccess } from './access';
import { validateConfig, type SignatureConfig } from './config';
import { createConfigSelector } from './environment';
import { checkRequestRateLimit } from './rateLimit';
import { registerTemplateRoutes } from './routes/template';

export interface Env {
  DB: D1Database;
  IMAGES: R2Bucket;
  ASSETS: Fetcher;
  // The platform binding takes { key }; checkRequestRateLimit gets it through a small adapter.
  REQUEST_RATE_LIMITER: RateLimit;
  ENVIRONMENT?: string;
  // Set only in the git-ignored .dev.vars; honored only for localhost URLs.
  ACCESS_DEV_BYPASS?: string;
}

export interface AppDeps {
  keys?: JWTVerifyGetKey;
  // Tests: replaces config.access (the shipped configs have empty auds until the Access apps exist).
  accessOverride?: SignatureConfig['access'];
  now?: () => Date;
  // Registers routes after the guards and before the static-asset fallback (Tasks 3 and 4 add the
  // API here; tests add probes). Admin routes sit behind requireAdmin, matched by Hono's own router.
  routes?: (app: Hono<{ Bindings: Env; Variables: Variables }>) => void;
}

export type Variables = { identity: { email: string; admin: boolean } };

// The page's scripts, styles and fonts are its own; images come from the production image host
// (the sandbox serves its own at /images/). style-src allows inline style attributes because the
// signature previews are the email HTML, which is all inline styles; script-src stays 'self'.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https://images.bikesiliconvalley.org",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });

// /admin, /admin/*, /api/admin/*: the admin Access app's paths.
export function isAdminPath(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/') || pathname.startsWith('/api/admin/');
}

// The files the admin page shares with the staff page. /admin/<file> is the same asset as
// /<file>, mapped here rather than copied, so the admin page never requests a staff path.
const SHARED_FILE = /^\/admin\/(signature\.mjs|page\.mjs|style\.css|fonts\/.+)$/;

function assetPath(pathname: string): string {
  const shared = SHARED_FILE.exec(pathname);
  return shared ? '/' + shared[1] : pathname;
}

const forbidden = () => new Response('Forbidden', { status: 403 });

export function createApp(deps: AppDeps = {}): Hono<{ Bindings: Env; Variables: Variables }> {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();

  // Outermost, so refusals carry the headers too. Rebuilt as a new Response because a Fetcher's
  // response has immutable headers.
  app.use('*', async (c, next) => {
    await next();
    const res = new Response(c.res.body, c.res);
    res.headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res = res;
  });

  // Rate limit first, then the Access gate in front of every route, assets included.
  app.use('*', async (c, next) => {
    const limited = await checkRequestRateLimit(c.req.raw, { limit: (key) => c.env.REQUEST_RATE_LIMITER.limit({ key }) });
    if (limited) return limited;
    await next();
  });

  // Hono routes on the percent-decoded path; the gate must classify that same path. Refuse any
  // path whose decoding differs from what was sent (/api/%61dmin/...), so the two can't disagree.
  app.use('*', async (c, next) => {
    if (c.req.path !== new URL(c.req.url).pathname) return new Response('Bad Request', { status: 400 });
    await next();
  });

  app.use('*', async (c, next) => {
    if (devBypassAllowed(c.req.raw, c.env)) {
      c.set('identity', { email: 'dev@localhost', admin: true });
    } else {
      const access = deps.accessOverride ?? configFor(c.env).access;
      const admin = isAdminPath(c.req.path);
      const aud = admin ? access.adminAud : access.staffAud;
      // Access not set up yet: refuse before building a JWKS URL from an empty teamDomain.
      if (!access.teamDomain || !aud) return forbidden();
      const keys = deps.keys ?? remoteKeysFor(access.teamDomain);
      const who = await verifyAccess(c.req.raw, { teamDomain: access.teamDomain, aud, allowedEmailDomain: access.allowedEmailDomain }, keys);
      if (!who) return forbidden();
      c.set('identity', { email: who.email, admin });
    }
    await next();
  });

  // A cross-site form can ride the Access cookie, so every write must come from this origin. Runs
  // whether or not a route matches, and the dev bypass doesn't skip it.
  app.use('*', async (c, next) => {
    const method = c.req.method;
    if (method !== 'GET' && method !== 'HEAD' && c.req.header('Origin') !== new URL(c.req.url).origin) return forbidden();
    await next();
  });

  // Defence in depth: the router's own view of the path. Admin routes are unreachable without an
  // admin identity even if the gate's classification were ever wrong.
  const requireAdmin: MiddlewareHandler<{ Bindings: Env; Variables: Variables }> = async (c, next) => {
    if (c.get('identity')?.admin !== true) return forbidden();
    await next();
  };
  for (const pattern of ['/admin', '/admin/*', '/api/admin/*']) app.use(pattern, requireAdmin);

  registerTemplateRoutes(app, deps, (env) => configFor(env));
  deps.routes?.(app);

  // Static assets, GET only (Hono answers HEAD from it). API paths with no route are a 404, not an asset lookup.
  app.get('*', async (c) => {
    const url = new URL(c.req.url);
    if (url.pathname.startsWith('/api/')) return c.json({ error: 'not found' }, 404, { 'Cache-Control': 'private, no-store' });
    url.pathname = assetPath(c.req.path);
    return await c.env.ASSETS.fetch(new Request(url, c.req.raw));
  });

  app.all('*', () => new Response('Method Not Allowed', { status: 405 }));

  return app;
}

const app = createApp();

export default { fetch: app.fetch };
