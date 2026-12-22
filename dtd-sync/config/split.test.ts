import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, queueConsumers, queueProducers, textBindings, type WorkerConfig } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json targets the
// CRM Sandbox boards and may only push allow-listed addresses to DTD (which has no sandbox);
// svbc.json is production and holds no sandbox id; and cloudflare.config.ts's sandbox mode shares
// no resource with production.

const SINK = 'sandbox@bikesiliconvalley.org';

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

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

  it('the weekly board is its own per environment, and the sandbox never assigns the routine owner', () => {
    expect(production.dtdSyncBoard).toMatchObject({ ownerUserId: 68302743 });
    expect(sandbox.dtdSyncBoard.boardId).not.toBe(production.dtdSyncBoard.boardId);
    expect(sandbox.dtdSyncBoard.ownerUserId).not.toBe(production.dtdSyncBoard.ownerUserId);
  });

  // The sandbox rehearses the post-gift email first; production turns it on in its own change.
  it('production ships with the post-gift email off, and the sandbox emails only its allow-list', () => {
    expect(production.outreach).toBeNull();
    expect(sandbox.outreach).toMatchObject({ mode: 'email' });
    expect(sandbox.push.allowEmails).toEqual([SINK]);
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

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets ENVIRONMENT, the email sink and the JWT switch, and only the JWT switch in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', SANDBOX_EMAIL_SINK: SINK, MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    expect(textBindings(prodConfig)).toEqual({ MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
  });

  it('shares no queue, dead-letter queue or rate-limit namespace between the modes, and each mode takes only its own custom domain', () => {
    const queues = (config: WorkerConfig) =>
      [...queueProducers(config).map((p) => p.queue), ...queueConsumers(config).flatMap((c) => [c.name, c.deadLetterQueue ?? ''])].filter(Boolean);
    expect(queues(prodConfig).length).toBeGreaterThan(0);
    const shared = queues(prodConfig).filter((name) => queues(sandboxConfig).includes(name));
    expect(shared).toEqual([]);
    const ns = (config: WorkerConfig) => bindingsOfType(config, 'rate-limit').map(([, r]) => r.namespace);
    expect(ns(prodConfig)).not.toEqual(ns(sandboxConfig));
    expect(domains(sandboxConfig)).toEqual(['dtd.workers.sandbox.bikesiliconvalley.org']);
    expect(domains(prodConfig)).toEqual(['dtd.workers.bikesiliconvalley.org']);
    expect(prodConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.workersDev).toBe(false);
  });

  it('locks the sandbox EMAIL binding to exactly the sink', () => {
    expect(binding(sandboxConfig, 'EMAIL')).toEqual({ type: 'send-email', allowedDestinationAddresses: [SINK] });
  });

  // Production may send only while outreach is on: the binding can write to any address.
  it('binds EMAIL in production only when outreach is on', () => {
    if (production.outreach === null) expect(binding(prodConfig, 'EMAIL')).toBeUndefined();
    else expect(binding(prodConfig, 'EMAIL')).toEqual({ type: 'send-email' });
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: WorkerConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(prodDb.name).toBe('svbc-dtd-sync');
    expect(sbDb.name).toBe('svbc-dtd-sync-sandbox');
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('binds a different monday-auth broker than production', () => {
    const broker = (config: WorkerConfig) => binding(config, 'MONDAY_AUTH')!;
    expect(broker(prodConfig)).toMatchObject({ type: 'worker', worker: 'svbc-monday-auth' });
    expect(broker(sandboxConfig)).toMatchObject({ type: 'worker', worker: 'svbc-monday-auth-sandbox' });
    expect(broker(prodConfig).exportName).toBe('SyncToken');
    expect(broker(sandboxConfig).exportName).toBe('SyncToken');
  });

  it('runs no cron schedule in the sandbox and names the sandbox Worker svbc-dtd-sync-sandbox', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.name).toBe('svbc-dtd-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-dtd-sync');
  });

  it('restates the CPU limit in both modes', () => {
    expect(prodConfig.worker.limits?.cpuMs).toBe(30000);
    expect(sandboxConfig.worker.limits?.cpuMs).toBe(30000);
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
