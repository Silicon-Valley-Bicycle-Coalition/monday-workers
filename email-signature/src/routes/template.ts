import type { Context, Hono } from 'hono';
import { fitsGmail, pacificDate, validateTemplate } from '../../public/signature.mjs';
import type { Env, Variables } from '../index';
import { lookupIn, templateImageProblems } from '../images';
import { TemplateStore, changedOn, pickTemplate, revisionOf, type Template } from '../store';

type App = Hono<{ Bindings: Env; Variables: Variables }>;
type Ctx = Context<{ Bindings: Env; Variables: Variables }>;

const MAX_BODY = 64 * 1024;
const bad = (c: Ctx, status: 400 | 404 | 409 | 413 | 415 | 422, body: Record<string, unknown>) => c.json(body, status);

// The body of a write: a JSON object, or the Response to send instead.
async function readBody(c: Ctx): Promise<Record<string, unknown> | Response> {
  if (!(c.req.header('Content-Type') ?? '').toLowerCase().startsWith('application/json')) {
    return bad(c, 415, { error: 'Send the body as application/json.' });
  }
  const text = await c.req.text();
  if (text.length > MAX_BODY) return bad(c, 413, { error: 'That request is too large.' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return bad(c, 400, { error: 'The body is not valid JSON.' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return bad(c, 400, { error: 'The body must be a JSON object.' });
  return parsed as Record<string, unknown>;
}

const isInt = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min;

// "Dec 9, 1:05 PM" in Pacific time, for the admin who lost a draft save.
const when = (iso: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));

export function registerTemplateRoutes(app: App, deps: { now?: () => Date }): void {
  const now = () => (deps.now ?? (() => new Date()))();
  const store = (c: Ctx) => new TemplateStore(c.env.DB);

  // Everything here is per-person or changes on publish: never cached.
  app.use('/api/template', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  app.use('/api/admin/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'private, no-store');
  });

  // Staff: the published template. No published_by.
  app.get('/api/template', async (c) => {
    const cur = await store(c).current();
    const today = pacificDate(now());
    return c.json({ version: cur.version, publishedAt: cur.publishedAt, template: cur.template, revision: revisionOf(cur, today), changedOn: changedOn(cur, today) });
  });

  app.get('/api/admin/state', async (c) => {
    const s = store(c);
    const [cur, draft, history] = await Promise.all([s.current(), s.draft(), s.history()]);
    return c.json({
      template: draft ? draft.template : cur.template,
      baseVersion: draft ? draft.baseVersion : cur.version,
      revision: draft ? draft.revision : 0,
      hasDraft: draft !== null,
      current: { version: cur.version, publishedAt: cur.publishedAt, template: cur.template },
      history,
    });
  });

  app.get('/api/admin/versions/:n', async (c) => {
    const raw = c.req.param('n');
    const n = /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : 0;
    const v = n ? await store(c).version(n) : null;
    if (!v) return bad(c, 404, { error: 'No such version.' });
    return c.json({ version: v.version, publishedAt: v.publishedAt, publishedBy: v.publishedBy, restoredFrom: v.restoredFrom, template: v.template });
  });

  app.put('/api/admin/draft', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    const { template, baseVersion, revision } = body;
    if (!template || typeof template !== 'object' || Array.isArray(template)) return bad(c, 400, { error: '"template" is required.' });
    if (!isInt(baseVersion, 1)) return bad(c, 400, { error: '"baseVersion" must be a version number.' });
    if (!isInt(revision, 0)) return bad(c, 400, { error: '"revision" must be a whole number.' });

    const s = store(c);
    const clean = pickTemplate(template as Record<string, unknown>);
    // A draft may be invalid, images included: it is saved, and the problems come back for the
    // editor to show. Publish and restore refuse them.
    const problems = [...validateTemplate(clean), ...templateImageProblems(clean, lookupIn(await s.images()))];
    const saved = await s.saveDraft(clean, { baseVersion, revision, by: c.get('identity').email, at: now().toISOString() });
    if ('staleBase' in saved) {
      const { version, publishedAt } = saved.staleBase;
      return bad(c, 409, { error: `Version ${version} was published at ${when(publishedAt)}. Reload to see it.`, version });
    }
    if (!saved.ok) {
      return bad(c, 409, { error: `Another admin saved the draft at ${when(saved.conflict.updatedAt)}. Reload to see it.`, updatedAt: saved.conflict.updatedAt });
    }
    return c.json({ revision: saved.revision, problems });
  });

  // The checks a template must pass to go live; empty when it can be published.
  async function publishProblems(s: TemplateStore, template: Template): Promise<string[]> {
    const problems = validateTemplate(template);
    if (problems.length) return problems;
    const images = templateImageProblems(template, lookupIn(await s.images()));
    if (images.length) return images;
    return fitsGmail(template, pacificDate(now()));
  }

  async function publish(c: Ctx, s: TemplateStore, template: Template, baseVersion: number, restoredFrom?: number) {
    const problems = await publishProblems(s, template);
    if (problems.length) return bad(c, 422, { problems });
    const r = await s.publish(template, { baseVersion, by: c.get('identity').email, at: now().toISOString(), restoredFrom });
    if (!r.ok) return bad(c, 409, { error: 'Another version was published since you loaded this. Reload to see it.', version: r.conflict.version });
    return c.json({ version: r.version });
  }

  app.post('/api/admin/publish', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    if (!isInt(body.baseVersion, 1)) return bad(c, 400, { error: '"baseVersion" must be a version number.' });
    const s = store(c);
    const cur = await s.current();
    if (cur.version !== body.baseVersion) return bad(c, 409, { error: 'Another version was published since you loaded this. Reload to see it.', version: cur.version });
    const draft = await s.draft();
    if (!draft) return bad(c, 400, { error: 'There is no draft to publish.' });
    return publish(c, s, draft.template, body.baseVersion);
  });

  app.post('/api/admin/restore', async (c) => {
    const body = await readBody(c);
    if (body instanceof Response) return body;
    if (!isInt(body.version, 1)) return bad(c, 400, { error: '"version" must be a version number.' });
    if (!isInt(body.baseVersion, 1)) return bad(c, 400, { error: '"baseVersion" must be a version number.' });
    const s = store(c);
    const old = await s.version(body.version);
    if (!old) return bad(c, 404, { error: 'No such version.' });
    return publish(c, s, old.template, body.baseVersion, old.version);
  });
}
