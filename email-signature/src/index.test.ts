import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from 'jose';
import { createApp, isAdminPath, type Env } from './index';
import { createD1 } from '../test/d1';
import { createR2 } from '../test/r2';
import { jpeg, png } from '../test/imageBytes';
import defaultTemplate from '../config/template.default.json';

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
      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("style-src 'self' 'unsafe-inline'");
      expect(csp).toContain("default-src 'self'");
      expect(csp).not.toMatch(/script-src/);
    }
  });
});

describe('template routes', () => {
  const NOW = new Date('2026-12-09T20:00:00Z'); // 2026-12-09 in Pacific
  const tpl = (over: Record<string, unknown> = {}) => ({ ...structuredClone(defaultTemplate), ...over });

  // One database and clock per test; the app is rebuilt per request's env, like an isolate.
  function setup(now: () => Date = () => NOW, over: Partial<Env> = {}) {
    const r2 = createR2();
    const env = makeEnv({ DB: createD1(), IMAGES: r2.bucket, ...over });
    const app = createApp({ keys, accessOverride: access, now });
    const send = async (method: string, path: string, body?: unknown, opts: { as?: 'admin' | 'staff'; contentType?: string | null; raw?: string; bytes?: Uint8Array; headers?: Record<string, string> } = {}) => {
      const tok = await (opts.as === 'staff' ? token('staff-aud') : token('admin-aud', 'pat@bikesiliconvalley.org'));
      const headers: Record<string, string> = { 'Cf-Access-Jwt-Assertion': tok };
      if (method !== 'GET') headers['Origin'] = ORIGIN;
      if (opts.contentType !== null && method !== 'GET') headers['Content-Type'] = opts.contentType ?? 'application/json';
      Object.assign(headers, opts.headers);
      const init: RequestInit = { method, headers };
      if (opts.bytes) init.body = opts.bytes as Uint8Array<ArrayBuffer>;
      else if (opts.raw !== undefined) init.body = opts.raw;
      else if (body !== undefined && method !== 'GET') init.body = JSON.stringify(body);
      const res = await app.request(ORIGIN + path, init, env);
      const bytes = new Uint8Array(await res.arrayBuffer());
      const text = new TextDecoder().decode(bytes);
      return { res, bytes, status: res.status, json: (() => { try { return JSON.parse(text) as any; } catch { return null; } })(), text };
    };
    return { send, env, r2 };
  }

  describe('GET /api/template', () => {
    it('serves the published template with revision and changedOn, no-store, and no publishedBy', async () => {
      const { send } = setup();
      const r = await send('GET', '/api/template', undefined, { as: 'staff' });
      expect(r.status).toBe(200);
      expect(r.res.headers.get('Cache-Control')).toBe('no-store');
      expect(r.json).toEqual({ version: 1, publishedAt: '2026-12-08T00:00:00Z', template: defaultTemplate, revision: '1', changedOn: '2026-12-07' });
      expect(r.text).not.toContain('publishedBy');
      expect(r.text).not.toContain('seed');
    });

    it('turns revision to <n>-ended once the campaign has ended, by the pinned clock', async () => {
      let now = NOW;
      const { send } = setup(() => now);
      await send('PUT', '/api/admin/draft', { template: tpl({ campaign: { ...defaultTemplate.campaign, endsOn: '2026-12-31' } }), baseVersion: 1, revision: 0 });
      expect((await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 })).status).toBe(200);
      expect((await send('GET', '/api/template', undefined, { as: 'staff' })).json).toMatchObject({ version: 2, revision: '2', changedOn: '2026-12-09' });
      now = new Date('2027-01-05T20:00:00Z');
      expect((await send('GET', '/api/template', undefined, { as: 'staff' })).json).toMatchObject({ revision: '2-ended', changedOn: '2027-01-01' });
    });
  });

  describe('admin routes need an admin', () => {
    it('403s a staff token on each', async () => {
      const { send } = setup();
      for (const [m, p] of [['GET', '/api/admin/state'], ['GET', '/api/admin/versions/1'], ['PUT', '/api/admin/draft'], ['POST', '/api/admin/publish'], ['POST', '/api/admin/restore']] as const) {
        expect((await send(m, p, {}, { as: 'staff' })).status, `${m} ${p}`).toBe(403);
      }
    });
  });

  describe('GET /api/admin/state', () => {
    it('is the published template and history when there is no draft', async () => {
      const { send } = setup();
      const r = await send('GET', '/api/admin/state');
      expect(r.status).toBe(200);
      expect(r.json).toMatchObject({
        template: defaultTemplate,
        baseVersion: 1,
        revision: 0,
        hasDraft: false,
        current: { version: 1, publishedAt: '2026-12-08T00:00:00Z' },
        history: [{ version: 1, publishedAt: '2026-12-08T00:00:00Z', publishedBy: 'seed', restoredFrom: null }],
      });
      expect(r.res.headers.get('Cache-Control')).toContain('no-store');
    });

    it('is the draft once one is saved', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Drafted' }), baseVersion: 1, revision: 0 });
      const r = await send('GET', '/api/admin/state');
      expect(r.json).toMatchObject({ hasDraft: true, revision: 1, baseVersion: 1, template: { orgName: 'Drafted' }, current: { version: 1 } });
    });
  });

  describe('PUT /api/admin/draft', () => {
    it('saves a valid template with no problems', async () => {
      const { send } = setup();
      const r = await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Fine' }), baseVersion: 1, revision: 0 });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ revision: 1, problems: [] });
    });

    it('returns the problems for an invalid template but still saves it', async () => {
      const { send } = setup();
      const r = await send('PUT', '/api/admin/draft', { template: tpl({ orgName: '' }), baseVersion: 1, revision: 0 });
      expect(r.status).toBe(200);
      expect(r.json.revision).toBe(1);
      expect(r.json.problems).toEqual(['"template.orgName" is required']);
      expect((await send('GET', '/api/admin/state')).json.template.orgName).toBe('');
    });

    it('409s a stale revision with the copy and the time, and keeps the first save', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'First' }), baseVersion: 1, revision: 0 });
      const r = await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Second' }), baseVersion: 1, revision: 0 });
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/^Another admin saved the draft at .+\. Reload to see it\.$/);
      expect(r.json.updatedAt).toBe('2026-12-09T20:00:00.000Z');
      expect((await send('GET', '/api/admin/state')).json.template.orgName).toBe('First');
    });

    it('saves a template that points at an unknown image, listing the problem; publish refuses it', async () => {
      const { send } = setup();
      const bad = tpl({ campaign: { ...defaultTemplate.campaign, bannerUrl: 'https://images.bikesiliconvalley.org/email/nope.png' } });
      const r = await send('PUT', '/api/admin/draft', { template: bad, baseVersion: 1, revision: 0 });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ revision: 1, problems: ['"template.campaign.bannerUrl" must be an uploaded image'] });
      expect((await send('GET', '/api/admin/state')).json.template.campaign.bannerUrl).toContain('nope.png');
      const p = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(p.status).toBe(422);
      expect(p.json.problems).toEqual(['"template.campaign.bannerUrl" must be an uploaded image']);
      expect((await send('GET', '/api/admin/state')).json.current.version).toBe(1);
    });

    it('409s a save made from before a publish, with the version copy, and writes nothing', async () => {
      const { send } = setup();
      // A loaded at v1 with no draft; B saves and publishes v2; A then saves.
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'B' }), baseVersion: 1, revision: 0 });
      await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      const r = await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'A' }), baseVersion: 1, revision: 0 });
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/^Version 2 was published at .+\. Reload to see it\.$/);
      expect((await send('GET', '/api/admin/state')).json.hasDraft).toBe(false);
      expect((await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'A' }), baseVersion: 2, revision: 0 })).status).toBe(200);
    });

    it('drops keys the template does not define', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ extra: 'x', logo: { ...defaultTemplate.logo, onclick: 'y' } }), baseVersion: 1, revision: 0 });
      expect((await send('GET', '/api/admin/state')).json.template).toEqual(defaultTemplate);
    });

    it('415s a body that is not JSON', async () => {
      const { send } = setup();
      expect((await send('PUT', '/api/admin/draft', undefined, { contentType: 'text/plain', raw: '{}' })).status).toBe(415);
      expect((await send('PUT', '/api/admin/draft', undefined, { contentType: null, raw: '{}' })).status).toBe(415);
    });

    it('400s malformed JSON and missing fields', async () => {
      const { send } = setup();
      expect((await send('PUT', '/api/admin/draft', undefined, { raw: '{nope' })).status).toBe(400);
      expect((await send('PUT', '/api/admin/draft', {})).status).toBe(400);
      expect((await send('PUT', '/api/admin/draft', { template: 'x', baseVersion: 1, revision: 0 })).status).toBe(400);
      expect((await send('PUT', '/api/admin/draft', { template: tpl(), baseVersion: 'one', revision: 0 })).status).toBe(400);
      expect((await send('PUT', '/api/admin/draft', { template: tpl(), baseVersion: 1 })).status).toBe(400);
      expect((await send('PUT', '/api/admin/draft', undefined, { raw: '[1]' })).status).toBe(400);
    });
  });

  describe('POST /api/admin/publish', () => {
    it('publishes the draft as the next version, clears the draft, and records the token email', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Two' }), baseVersion: 1, revision: 0 });
      // A body that names a publisher is ignored: the token decides.
      const r = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1, publishedBy: 'someone@else.org' });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ version: 2 });
      const state = (await send('GET', '/api/admin/state')).json;
      expect(state.hasDraft).toBe(false);
      expect(state.current.version).toBe(2);
      expect(state.history[0]).toEqual({ version: 2, publishedAt: '2026-12-09T20:00:00.000Z', publishedBy: 'pat@bikesiliconvalley.org', restoredFrom: null });
      expect(JSON.stringify(state)).not.toContain('someone@else.org');
    });

    it('422s with the problems when the draft is invalid', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: '' }), baseVersion: 1, revision: 0 });
      const r = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(r.status).toBe(422);
      expect(r.json.problems).toEqual(['"template.orgName" is required']);
      expect((await send('GET', '/api/admin/state')).json.current.version).toBe(1);
    });

    it('422s a template whose campaign makes a signature too long for Gmail', async () => {
      const { send } = setup();
      const longCta = 'Donate to help us reach our end-of-year goals! '.repeat(200).trim();
      await send('PUT', '/api/admin/draft', { template: tpl({ campaign: { ...defaultTemplate.campaign, cta: longCta } }), baseVersion: 1, revision: 0 });
      const r = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(r.status).toBe(422);
      expect(r.json.problems.length).toBeGreaterThan(0);
      expect((await send('GET', '/api/admin/state')).json.current.version).toBe(1);
    });

    it('409s when another version was published since baseVersion', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Two' }), baseVersion: 1, revision: 0 });
      await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect((await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Three' }), baseVersion: 1, revision: 0 })).status).toBe(409);
      const r = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(r.status).toBe(409);
      expect(r.json).toMatchObject({ version: 2 });
      expect((await send('GET', '/api/admin/state')).json.current.version).toBe(2);
    });

    it('409s a publish of a draft another admin saved after this one loaded, keeping their draft and publishing nothing', async () => {
      const { send } = setup();
      // A loads at revision 1; B then saves revision 2; A publishes what A previewed.
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'A' }), baseVersion: 1, revision: 0 });
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'B' }), baseVersion: 1, revision: 1 });
      const r = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/^Another admin saved the draft at .+\. Reload to see it\.$/);
      const state = (await send('GET', '/api/admin/state')).json;
      expect(state.current.version).toBe(1);
      expect(state.template.orgName).toBe('B');
      expect(state.hasDraft).toBe(true);
      expect((await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 2 })).status).toBe(200);
    });

    it('400s a missing or invalid revision', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl(), baseVersion: 1, revision: 0 });
      for (const revision of [undefined, 0, -1, 1.5, '1']) {
        expect((await send('POST', '/api/admin/publish', { baseVersion: 1, revision })).status, String(revision)).toBe(400);
      }
      expect((await send('GET', '/api/admin/state')).json.hasDraft).toBe(true);
    });

    it('400s when there is no draft, or the body has no baseVersion', async () => {
      const { send } = setup();
      expect((await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 })).status).toBe(400);
      expect((await send('POST', '/api/admin/publish', {})).status).toBe(400);
    });

    it('415s a body that is not JSON', async () => {
      const { send } = setup();
      expect((await send('POST', '/api/admin/publish', undefined, { contentType: 'text/plain', raw: '{}' })).status).toBe(415);
    });
  });

  describe('POST /api/admin/restore', () => {
    it('publishes a copy of an old version as the next one, recording where it came from', async () => {
      const { send } = setup();
      await send('PUT', '/api/admin/draft', { template: tpl({ orgName: 'Two' }), baseVersion: 1, revision: 0 });
      await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      const r = await send('POST', '/api/admin/restore', { version: 1, baseVersion: 2 });
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ version: 3 });
      const state = (await send('GET', '/api/admin/state')).json;
      expect(state.current.template).toEqual(defaultTemplate);
      expect(state.history[0]).toMatchObject({ version: 3, restoredFrom: 1, publishedBy: 'pat@bikesiliconvalley.org' });
    });

    it('404s a version that does not exist, 409s a stale base, 400s a bad body', async () => {
      const { send } = setup();
      expect((await send('POST', '/api/admin/restore', { version: 99, baseVersion: 1 })).status).toBe(404);
      expect((await send('POST', '/api/admin/restore', { version: 1, baseVersion: 5 })).status).toBe(409);
      expect((await send('POST', '/api/admin/restore', { version: 'x', baseVersion: 1 })).status).toBe(400);
    });
  });

  describe('GET /api/admin/versions/:n', () => {
    it('returns that version, and 404s one that is not there', async () => {
      const { send } = setup();
      const ok = await send('GET', '/api/admin/versions/1');
      expect(ok.status).toBe(200);
      expect(ok.json).toMatchObject({ version: 1, template: defaultTemplate });
      expect((await send('GET', '/api/admin/versions/99')).status).toBe(404);
      expect((await send('GET', '/api/admin/versions/abc')).status).toBe(404);
    });
  });

  describe('images', () => {
    const IMMUTABLE = 'public, max-age=31536000, immutable';
    // A wide PNG whose bytes differ per tail, so each is its own image.
    const wide = (tail = 0, w = 600, h = 200) => {
      const b = png(w, h);
      const out = new Uint8Array(b.length + 1);
      out.set(b);
      out[b.length] = tail;
      return out;
    };
    const upload = (send: ReturnType<typeof setup>['send'], bytes: Uint8Array, kind = 'banner', type = 'image/png', headers?: Record<string, string>) =>
      send('POST', `/api/admin/images?kind=${kind}`, undefined, { bytes, contentType: type, headers });

    it('lists the seeded images, each with its display size', async () => {
      const { send } = setup();
      const r = await send('GET', '/api/admin/images');
      expect(r.status).toBe(200);
      expect(r.json).toEqual(
        expect.arrayContaining([
          { url: defaultTemplate.logo.url, kind: 'logo', width: 316, height: 138, display: { width: 158, height: 69 } },
          { url: defaultTemplate.campaign.bannerUrl, kind: 'banner', width: 812, height: 533, display: { width: 300, height: 197 } },
        ]),
      );
    });

    it('stores a new upload in R2 under its hash, never overwriting, and returns 201 with the display size', async () => {
      const { send, r2 } = setup();
      const r = await upload(send, wide());
      expect(r.status).toBe(201);
      expect(r.json).toMatchObject({ kind: 'banner', width: 600, height: 200, display: { width: 300, height: 100 } });
      expect(r.json.url).toMatch(/^https:\/\/images\.bikesiliconvalley\.org\/email\/signature-banner-[0-9a-f]{16}\.png$/);
      const key = r.json.url.replace('https://images.bikesiliconvalley.org/', '');
      const hash = Buffer.from(await crypto.subtle.digest('SHA-256', wide())).toString('hex').slice(0, 16);
      expect(key).toBe(`email/signature-banner-${hash}.png`);
      expect(r2.puts).toHaveLength(1);
      expect(r2.puts[0]?.options?.onlyIf).toEqual({ etagDoesNotMatch: '*' });
      expect(r2.objects.get(key)?.httpMetadata).toEqual({ contentType: 'image/png', cacheControl: IMMUTABLE });
      expect(r2.objects.get(key)?.bytes).toEqual(wide());
      // It is now on the allow-list.
      const list = (await send('GET', '/api/admin/images')).json;
      expect(list[0].url).toBe(r.json.url);
    });

    it('stores a JPEG logo as .jpg', async () => {
      const { send, r2 } = setup();
      const r = await upload(send, jpeg(316, 138), 'logo', 'image/jpeg');
      expect(r.status).toBe(201);
      expect(r.json).toMatchObject({ kind: 'logo', display: { width: 158, height: 69 } });
      expect(r.json.url).toMatch(/\/email\/signature-logo-[0-9a-f]{16}\.jpg$/);
      expect([...r2.objects.values()][0]?.httpMetadata.contentType).toBe('image/jpeg');
    });

    it('returns the existing record with 200 for the same bytes, and does not put again', async () => {
      const { send, r2 } = setup();
      const a = await upload(send, wide());
      const b = await upload(send, wide());
      expect(b.status).toBe(200);
      expect(b.json).toEqual(a.json);
      expect(r2.puts).toHaveLength(1);
    });

    it('records the image when R2 already has the object but D1 does not, with 201', async () => {
      const { send, r2 } = setup();
      const a = await upload(send, wide());
      const key = a.json.url.replace('https://images.bikesiliconvalley.org/', '');
      const { send: send2, r2: r2b } = setup();
      r2b.objects.set(key, { bytes: new Uint8Array([9]), httpMetadata: {} });
      const b = await upload(send2, wide());
      expect(b.status).toBe(201);
      expect(b.json.url).toBe(a.json.url);
      expect(r2b.puts).toHaveLength(1);
      expect(r2b.objects.get(key)?.bytes).toEqual(new Uint8Array([9]));
      expect(r2.puts).toHaveLength(1);
    });

    it('every R2 put carries onlyIf, and nothing is ever deleted', async () => {
      const { send, r2 } = setup();
      await upload(send, wide(1));
      await upload(send, wide(2), 'logo');
      await upload(send, wide(1));
      expect(r2.puts.length).toBeGreaterThan(0);
      for (const p of r2.puts) expect(p.options?.onlyIf).toEqual({ etagDoesNotMatch: '*' });
      expect((r2.bucket as any).delete).toBeUndefined();
    });

    it('records who uploaded and when', async () => {
      const { send, env } = setup();
      const r = await upload(send, wide());
      const row = await env.DB.prepare('SELECT uploaded_by AS by, uploaded_at AS at, bytes FROM images WHERE url = ?').bind(r.json.url).first<any>();
      expect(row).toEqual({ by: 'pat@bikesiliconvalley.org', at: '2026-12-09T20:00:00.000Z', bytes: wide().length });
    });

    it('413s over 1 MiB by Content-Length, and by the bytes actually sent', async () => {
      const { send, r2 } = setup();
      const big = new Uint8Array(1_048_577);
      big.set(png(600, 200));
      expect((await upload(send, big, 'banner', 'image/png', { 'Content-Length': String(big.length) })).status).toBe(413);
      expect((await upload(send, big)).status).toBe(413);
      // Exactly the limit is fine.
      const limit = new Uint8Array(1_048_576);
      limit.set(png(600, 200));
      expect((await upload(send, limit)).status).toBe(201);
      expect(r2.puts).toHaveLength(1);
    });

    it('415s another type, and bytes that are not the declared type', async () => {
      const { send, r2 } = setup();
      expect((await upload(send, wide(), 'banner', 'image/gif')).status).toBe(415);
      expect((await upload(send, wide(), 'banner', 'application/json')).status).toBe(415);
      expect((await upload(send, new Uint8Array([1, 2, 3]))).status).toBe(415);
      expect((await upload(send, jpeg(600, 200), 'banner', 'image/png')).status).toBe(415);
      expect(r2.puts).toHaveLength(0);
    });

    it('422s an image that is not wider than tall', async () => {
      const { send, r2 } = setup();
      for (const bytes of [png(200, 600), png(300, 300)]) {
        const r = await upload(send, bytes);
        expect(r.status).toBe(422);
        expect(r.json.error).toBe('The image must be wider than tall.');
      }
      expect(r2.puts).toHaveLength(0);
    });

    it('400s a missing or unknown kind', async () => {
      const { send } = setup();
      expect((await send('POST', '/api/admin/images', undefined, { bytes: wide(), contentType: 'image/png' })).status).toBe(400);
      expect((await upload(send, wide(), 'avatar')).status).toBe(400);
    });

    it('403s a staff token', async () => {
      const { send, r2 } = setup();
      const r = await send('POST', '/api/admin/images?kind=banner', undefined, { as: 'staff', bytes: wide(), contentType: 'image/png' });
      expect(r.status).toBe(403);
      expect(r2.puts).toHaveLength(0);
    });

    it('lets a draft use an uploaded banner, and refuses a size that is not its display size', async () => {
      const { send } = setup();
      const up = await upload(send, wide());
      const good = tpl({ campaign: { ...defaultTemplate.campaign, bannerUrl: up.json.url, bannerWidth: 300, bannerHeight: 100 } });
      expect((await send('PUT', '/api/admin/draft', { template: good, baseVersion: 1, revision: 0 })).json.problems).toEqual([]);
      expect((await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 })).status).toBe(200);
    });

    it('lists a size problem for the seeded banner at 201 wide, and publish refuses it', async () => {
      const { send } = setup();
      const bad = tpl({ campaign: { ...defaultTemplate.campaign, bannerWidth: 201 } });
      const r = await send('PUT', '/api/admin/draft', { template: bad, baseVersion: 1, revision: 0 });
      expect(r.status).toBe(200);
      expect(r.json.problems).toEqual(['"template.campaign" size must be 300 × 197, the image\'s display size']);
      const p = await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
      expect(p.status).toBe(422);
      expect(p.json.problems).toEqual(r.json.problems);
    });

    describe('GET /images/<key>', () => {
      const sandbox = () => setup(() => NOW, { ENVIRONMENT: 'sandbox' });

      it('streams a sandbox upload with its stored type and immutable caching', async () => {
        const { send, r2 } = sandbox();
        const up = await upload(send, wide());
        expect(up.json.url).toMatch(/^https:\/\/signature\.sandbox\.bikesiliconvalley\.org\/images\/email\/signature-banner-/);
        const path = new URL(up.json.url).pathname;
        const res = await send('GET', path, undefined, { as: 'staff' });
        expect(res.status).toBe(200);
        expect(res.res.headers.get('Content-Type')).toBe('image/png');
        expect(res.res.headers.get('Cache-Control')).toBe(IMMUTABLE);
        expect(res.bytes).toEqual(wide());
        expect(r2.gets).toEqual([path.replace('/images/', '')]);
      });

      it('404s a key outside the signature image names, and a missing one', async () => {
        const { send, r2 } = sandbox();
        for (const p of ['/images/email/other.png', '/images/email/signature-banner-XYZ.png', '/images/email/signature-banner-0123456789abcdef.gif', '/images/email/signature-logo-0123456789abcdef.png']) {
          expect((await send('GET', p, undefined, { as: 'staff' })).status, p).toBe(404);
        }
        expect(r2.gets).toEqual(['email/signature-logo-0123456789abcdef.png']);
      });

      it('404s in production, even for a stored key', async () => {
        const { send, r2 } = setup();
        const up = await upload(send, wide());
        const key = up.json.url.replace('https://images.bikesiliconvalley.org/', '');
        const r = await send('GET', '/images/' + key, undefined, { as: 'staff' });
        expect(r.status).toBe(404);
        expect(r2.gets).toEqual([]);
      });
    });
  });

  it('never writes an email address to the console', async () => {
    const { send } = setup();
    const seen: string[] = [];
    const spies = (['log', 'info', 'warn', 'error'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a) => void seen.push(a.map(String).join(' '))));
    await send('PUT', '/api/admin/draft', { template: tpl(), baseVersion: 1, revision: 0 });
    await send('POST', '/api/admin/publish', { baseVersion: 1, revision: 1 });
    await send('PUT', '/api/admin/draft', undefined, { raw: '{nope' });
    spies.forEach((s) => s.mockRestore());
    expect(seen.join('\n')).not.toContain('@');
  });
});
