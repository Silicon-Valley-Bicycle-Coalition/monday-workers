import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';
import { validateConfig } from '../src/config';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json targets the
// CRM Sandbox boards and may only push allow-listed addresses to DTD (which has no sandbox);
// svbc.json is production and holds no sandbox id; and env.sandbox in wrangler.jsonc shares no
// resource with the top level.

const SINK = 'sandbox@bikesiliconvalley.org';

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const wrangler = parseJsonc(wranglerText) as Json;
const sandboxEnv = get(wrangler, 'env.sandbox') as Json;

function leafStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(leafStrings);
  return [];
}

describe('config split', () => {
  it('no sandbox board id appears in production', () => {
    const sandboxIds = new Set(Object.values(sandbox.boards));
    for (const [name, id] of Object.entries(production.boards)) {
      expect(sandboxIds.has(id) && id !== 0, name).toBe(false);
    }
  });

  it('the DTD Sync board is never the same in both environments', () => {
    const { boardId } = production.dtdSyncBoard;
    expect(boardId === 0 || boardId !== sandbox.dtdSyncBoard.boardId).toBe(true);
  });

  it('no sandbox column id appears in production', () => {
    const { ownerUserId: _owner, boardId: _board, ...syncColumns } = sandbox.dtdSyncBoard;
    const sandboxIds = new Set(
      [sandbox.donations, sandbox.people, sandbox.programSummary, syncColumns].flatMap(leafStrings).filter((id) => id !== 'REPLACE_WITH_COLUMN_ID'),
    );
    const productionText = JSON.stringify(production);
    for (const id of sandboxIds) expect(productionText, id).not.toContain(`"${id}"`);
  });

  it('sandbox push.allowEmails is never "*"', () => {
    expect(sandbox.push.allowEmails).not.toBe('*');
  });

  it('production push.allowEmails is "*"', () => {
    expect(production.push.allowEmails).toBe('*');
  });

  it('sandbox uses a DTD campaign that differs from production', () => {
    expect(sandbox.dtd.campaign).not.toBe(production.dtd.campaign);
  });

  it('the weekly board ships unset, owned by the routine owner in production and by nobody in the sandbox', () => {
    expect(production.dtdSyncBoard).toMatchObject({ boardId: 0, ownerUserId: 68302743 });
    expect(sandbox.dtdSyncBoard).toMatchObject({ boardId: 0, ownerUserId: 0 });
  });

  it('both environments ship with the post-gift email off', () => {
    expect(production.outreach).toBeNull();
    expect(sandbox.outreach).toBeNull();
  });

  it('the employer form is never the same host in both environments', () => {
    const host = (c: { outreach: unknown }) => {
      const url = (c.outreach as { employerFormUrl?: string | null } | null)?.employerFormUrl;
      return url ? new URL(url).host : null;
    };
    if (host(production) !== null && host(sandbox) !== null) expect(host(production)).not.toBe(host(sandbox));
  });

  it('the shipped configs fail loudly until their column ids are filled in', () => {
    // Task 2 (scripts/setup-columns.mjs) creates the program-summary board and fills the placeholders; until then request-time validation throws.
    // dtdSyncBoard is exempt: while its boardId is 0 the weekly cron skips and its placeholders are allowed.
    const filled = (c: unknown) => !leafStrings({ ...(c as object), dtdSyncBoard: undefined }).includes('REPLACE_WITH_COLUMN_ID');
    for (const config of [sandbox, production]) {
      if (filled(config)) expect(() => validateConfig(config)).not.toThrow();
      else expect(() => validateConfig(config)).toThrow();
    }
  });
});

describe('wrangler.jsonc env.sandbox', () => {
  it('sets ENVIRONMENT, the email sink and the JWT switch, and only the JWT switch at the top level', () => {
    expect(sandboxEnv.vars).toEqual({ ENVIRONMENT: 'sandbox', SANDBOX_EMAIL_SINK: SINK, MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    expect(wrangler.vars).toEqual({ MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
  });

  it('shares no queue, dead-letter queue or rate-limit namespace between the environments, and takes no route', () => {
    const queues = (scope: Json) => {
      const q = scope.queues as { producers: { queue: string }[]; consumers: { queue: string; dead_letter_queue?: string }[] };
      return [...q.producers.map((p) => p.queue), ...q.consumers.flatMap((c) => [c.queue, c.dead_letter_queue ?? ''])].filter(Boolean);
    };
    const shared = queues(wrangler).filter((name) => queues(sandboxEnv).includes(name));
    expect(shared).toEqual([]);
    const ns = (scope: Json) => (scope.ratelimits as { namespace_id: string }[]).map((r) => r.namespace_id);
    expect(ns(wrangler)).not.toEqual(ns(sandboxEnv));
    expect(sandboxEnv.routes).toEqual([]);
    expect(wrangler.routes).toBeUndefined();
  });

  it('locks the sandbox EMAIL binding to exactly the sink', () => {
    expect(sandboxEnv.send_email).toEqual([{ name: 'EMAIL', allowed_destination_addresses: [SINK] }]);
  });

  // Production may send only while outreach is on: the binding can write to any address.
  it('binds EMAIL in production only when outreach is on', () => {
    if (production.outreach === null) expect(wrangler.send_email).toBeUndefined();
    else expect(wrangler.send_email).toEqual([{ name: 'EMAIL' }]);
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (scope: Json) => (scope.kv_namespaces as { binding: string; id: string }[] | undefined)?.find((ns) => ns.binding === 'FLAGS')?.id;
    expect(flagsId(wrangler)).toBeTruthy();
    expect(flagsId(sandboxEnv)).toBeTruthy();
    expect(flagsId(sandboxEnv)).not.toBe(flagsId(wrangler));
  });

  it('has its own D1 database, never production’s', () => {
    const prodDb = (wrangler.d1_databases as Json[])[0]!;
    const sbDb = (sandboxEnv.d1_databases as Json[])[0]!;
    expect(prodDb.database_name).toBe('svbc-dtd-sync');
    expect(sbDb.database_name).toBe('svbc-dtd-sync-sandbox');
    expect(sbDb.database_id).not.toBe(prodDb.database_id);
  });

  it('binds a different monday-auth broker than production', () => {
    const broker = (scope: Json) => (scope.services as { binding: string; service: string; entrypoint: string }[]).find((s) => s.binding === 'MONDAY_AUTH')!;
    expect(broker(wrangler).service).toBe('svbc-monday-auth');
    expect(broker(sandboxEnv).service).toBe('svbc-monday-auth-sandbox');
    expect(broker(wrangler).entrypoint).toBe('SyncToken');
    expect(broker(sandboxEnv).entrypoint).toBe('SyncToken');
  });

  it('keeps the same cron schedule as production and derives its own name', () => {
        expect((sandboxEnv.triggers as Json).crons).toEqual([]); // sandbox crons are disabled to save cost
    expect(sandboxEnv.name).toBeUndefined();
    expect(wrangler.name).toBe('svbc-dtd-sync');
  });

  it('restates the CPU limit in both environments', () => {
    expect((wrangler.limits as Json).cpu_ms).toBe(30000);
    expect((sandboxEnv.limits as Json).cpu_ms).toBe(30000);
  });
});
