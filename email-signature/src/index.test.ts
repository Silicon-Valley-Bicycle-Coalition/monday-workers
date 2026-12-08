import { beforeAll, describe, expect, it } from 'vitest';
import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from 'jose';
import { createApp, isAdminPath, type Env } from './index';

const ISS = 'https://svbc.cloudflareaccess.com';
const access = { teamDomain: ISS, staffAud: 'staff-aud', adminAud: 'admin-aud', allowedEmailDomain: 'bikesiliconvalley.org' };
const ORIGIN = 'https://signature.bikesiliconvalley.org';

let privateKey: CryptoKey;
let keys: JWTVerifyGetKey;
beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  privateKey = pair.privateKey;
  keys = async () => pair.publicKey;
});

const token = (aud: string, email = 'pat@bikesiliconvalley.org') =>
  new SignJWT({ email }).setProtectedHeader({ alg: 'RS256' }).setIssuer(ISS).setAudience(aud).setIssuedAt().setExpirationTime('5m').sign(privateKey);

// ASSETS answers with the path it was asked for, so a test can see how the Worker mapped it.
function makeEnv(over: Partial<Env> & { rateOk?: boolean } = {}): Env {
  const { rateOk = true, ...rest } = over;
  return {
    ASSETS: { fetch: async (input: Request | string) => new Response('asset:' + new URL(typeof input === 'string' ? input : input.url, ORIGIN).pathname) },
    REQUEST_RATE_LIMITER: { limit: async () => ({ success: rateOk }) },
    DB: {} as D1Database,
    IMAGES: {} as R2Bucket,
    ...rest,
  } as unknown as Env;
}

async function call(path: string, opts: { tok?: string; method?: string; origin?: string | null; env?: Env; access?: typeof access; base?: string } = {}) {
  const app = createApp({ keys, accessOverride: opts.access ?? access });
  const headers: Record<string, string> = {};
  if (opts.tok) headers['Cf-Access-Jwt-Assertion'] = opts.tok;
  if (opts.origin) headers['Origin'] = opts.origin;
  return app.request((opts.base ?? ORIGIN) + path, { method: opts.method ?? 'GET', headers }, opts.env ?? makeEnv());
}

describe('isAdminPath', () => {
  it('matches /admin, /admin/*, /api/admin/* and nothing else', () => {
    for (const p of ['/admin', '/admin/', '/admin/signature.mjs', '/api/admin/state', '/api/admin/images']) expect(isAdminPath(p), p).toBe(true);
    for (const p of ['/', '/administrator', '/api/template', '/api/administrator', '/images/x.png', '/signature.mjs']) expect(isAdminPath(p), p).toBe(false);
  });
});

describe('Access gate', () => {
  it('403s every route without a token', async () => {
    for (const [path, method] of [['/', 'GET'], ['/admin/', 'GET'], ['/api/admin/state', 'GET'], ['/api/admin/images', 'POST']] as const) {
      expect((await call(path, { method, origin: ORIGIN })).status, `${method} ${path}`).toBe(403);
    }
  });

  it('lets a staff token reach staff paths and not admin ones', async () => {
    const tok = await token('staff-aud');
    const home = await call('/', { tok });
    expect(home.status).toBe(200);
    expect(await home.text()).toBe('asset:/');
    expect((await call('/signature.mjs', { tok })).status).toBe(200);
    for (const [path, method] of [['/admin/', 'GET'], ['/api/admin/state', 'GET'], ['/api/admin/images', 'POST']] as const) {
      expect((await call(path, { tok, method, origin: ORIGIN })).status, `${method} ${path}`).toBe(403);
    }
  });

  it('lets an admin token reach admin paths, mapping shared files, and not staff paths', async () => {
    const tok = await token('admin-aud');
    const page = await call('/admin/', { tok });
    expect(page.status).toBe(200);
    expect(await page.text()).toBe('asset:/admin/');
    const shared = await call('/admin/signature.mjs', { tok });
    expect(shared.status).toBe(200);
    expect(await shared.text()).toBe('asset:/signature.mjs');
    expect(await (await call('/admin/page.mjs', { tok })).text()).toBe('asset:/page.mjs');
    expect(await (await call('/admin/style.css', { tok })).text()).toBe('asset:/style.css');
    expect(await (await call('/admin/fonts/nunito.woff2', { tok })).text()).toBe('asset:/fonts/nunito.woff2');
    expect(await (await call('/admin/admin.mjs', { tok })).text()).toBe('asset:/admin/admin.mjs');
    expect((await call('/', { tok })).status).toBe(403);
    expect((await call('/signature.mjs', { tok })).status).toBe(403);
  });

  it('matches nothing while both auds are empty', async () => {
    const empty = { ...access, staffAud: '', adminAud: '' };
    for (const aud of ['staff-aud', 'admin-aud', '']) {
      const tok = await token(aud);
      expect((await call('/', { tok, access: empty })).status, aud).toBe(403);
      expect((await call('/admin/', { tok, access: empty })).status, aud).toBe(403);
    }
  });

  it('refuses a token for another email domain, even with the admin aud', async () => {
    const tok = await token('admin-aud', 'pat@example.com');
    expect((await call('/admin/', { tok })).status).toBe(403);
  });

  it('never puts an email address in a response body', async () => {
    const res = await call('/admin/', { tok: await token('staff-aud', 'pat@bikesiliconvalley.org') });
    expect(await res.text()).not.toContain('@');
  });
});

describe('percent-encoded paths', () => {
  it('are refused, so the gate and the router cannot disagree', async () => {
    const tok = await token('staff-aud');
    expect((await call('/api/%61dmin/state', { tok })).status).toBe(400);
    expect((await call('/%61dmin/', { tok })).status).toBe(400);
    expect((await call('/api/%61dmin/draft', { tok, method: 'PUT', origin: ORIGIN })).status).toBe(400);
  });

  it('never let a staff token reach an admin route, under any spelling', async () => {
    let hits = 0;
    const app = createApp({
      keys,
      accessOverride: access,
      routes: (a) => {
        a.get('/api/admin/ping', (c) => {
          hits++;
          return c.text('pong');
        });
      },
    });
    const get = (path: string, tok: string) => app.request(ORIGIN + path, { headers: { 'Cf-Access-Jwt-Assertion': tok } }, makeEnv());
    const staff = await token('staff-aud');
    for (const path of ['/api/admin/ping', '/api/%61dmin/ping', '/api/admin%2Fping']) {
      expect((await get(path, staff)).status, path).not.toBe(200);
    }
    expect(hits).toBe(0);
    expect(await (await get('/api/admin/ping', await token('admin-aud'))).text()).toBe('pong');
  });
});

describe('Origin check on writes', () => {
  it('403s a PUT with no Origin or a foreign one, even for an admin', async () => {
    const tok = await token('admin-aud');
    expect((await call('/api/admin/draft', { tok, method: 'PUT' })).status).toBe(403);
    expect((await call('/api/admin/draft', { tok, method: 'PUT', origin: 'https://evil.example' })).status).toBe(403);
  });

  it('403s an unmatched write on a staff path too', async () => {
    expect((await call('/', { tok: await token('staff-aud'), method: 'POST' })).status).toBe(403);
  });

  it('lets a same-origin write past the check', async () => {
    const res = await call('/api/admin/draft', { tok: await token('admin-aud'), method: 'PUT', origin: ORIGIN });
    expect(res.status).not.toBe(403);
  });

  it('does not require an Origin on GET', async () => {
    expect((await call('/', { tok: await token('staff-aud') })).status).toBe(200);
  });
});

describe('rate limit', () => {
  it('429s before any Access work', async () => {
    const res = await call('/', { env: makeEnv({ rateOk: false }) });
    expect(res.status).toBe(429);
  });
});

describe('dev bypass', () => {
  const dev = 'http://localhost:8787';
  it('is honoured only on localhost with ACCESS_DEV_BYPASS=1, and acts as an admin', async () => {
    const env = makeEnv({ ACCESS_DEV_BYPASS: '1' });
    expect((await call('/admin/', { env, base: dev })).status).toBe(200);
    expect((await call('/', { env, base: dev })).status).toBe(200);
    expect((await call('/admin/', { env: makeEnv(), base: dev })).status).toBe(403);
    expect((await call('/admin/', { env })).status).toBe(403); // the var on a deployed host does nothing
  });

  it('still enforces the Origin check', async () => {
    const env = makeEnv({ ACCESS_DEV_BYPASS: '1' });
    expect((await call('/api/admin/draft', { env, base: dev, method: 'PUT' })).status).toBe(403);
    expect((await call('/api/admin/draft', { env, base: dev, method: 'PUT', origin: dev })).status).not.toBe(403);
  });
});

describe('security headers', () => {
  it('are on every response, refusals included', async () => {
    for (const res of [await call('/'), await call('/', { tok: await token('staff-aud') }), await call('/', { env: makeEnv({ rateOk: false }) })]) {
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('Content-Security-Policy')).toContain('https://images.bikesiliconvalley.org');
    }
  });
});
