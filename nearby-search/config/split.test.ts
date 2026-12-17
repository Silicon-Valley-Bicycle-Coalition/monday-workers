import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';

// Guards the "inbound only, no outbound data" rule at the repo level — same intent as
// member-portal/config/split.test.ts. See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.
// Ids are null until each board is wired, so the "differs" checks are latent while either side is null.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');
const differsOrUnset = (a: unknown, b: unknown) => a === null || b === null || a !== b;

describe('config split: board ids', () => {
  it('every source board id differs between production and sandbox, or is still unset', () => {
    for (const kind of ['person', 'historical', 'organization']) {
      const prod = production.monday.sources.find((s) => s.kind === kind)!;
      const sb = sandbox.monday.sources.find((s) => s.kind === kind)!;
      expect(differsOrUnset(prod.boardId, sb.boardId), kind).toBe(true);
    }
  });

  it('eventsBoardId differs, or is still unset', () => {
    expect(differsOrUnset(production.monday.eventsBoardId, sandbox.monday.eventsBoardId)).toBe(true);
  });

  it('no results workspace is shared between production and sandbox', () => {
    const prod = new Set<number>(production.monday.resultsWorkspaceIds);
    for (const id of sandbox.monday.resultsWorkspaceIds) expect(prod.has(id), String(id)).toBe(false);
  });

  it('access.aud differs, so a sandbox Access token cannot open production', () => {
    expect(production.access.aud).toBeTruthy();
    expect(sandbox.access.aud).toBeTruthy();
    expect(production.access.aud).not.toBe(sandbox.access.aud);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets ENVIRONMENT only in the sandbox, never in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox' });
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
  });

  it('names its own worker', () => {
    expect(prodConfig.worker.name).toBe('svbc-nearby-search');
    expect(sandboxConfig.worker.name).toBe('svbc-nearby-search-sandbox');
  });

  it('uses sandbox-suffixed queues, each with its own DLQ', () => {
    expect(queueProducers(prodConfig).map((p) => p.queue)).toEqual(['nearby-search-writes']);
    expect(queueProducers(sandboxConfig).map((p) => p.queue)).toEqual(['nearby-search-writes-sandbox']);
    const main = queueConsumers(sandboxConfig).find((c) => c.name === 'nearby-search-writes-sandbox')!;
    expect(main.deadLetterQueue).toBe('nearby-search-writes-sandbox-dlq');
  });

  it('gives the main queue consumer 100 retries in production and the sandbox', () => {
    const prod = queueConsumers(prodConfig).find((c) => c.name === 'nearby-search-writes')!;
    const sb = queueConsumers(sandboxConfig).find((c) => c.name === 'nearby-search-writes-sandbox')!;
    expect(prod.maxRetries).toBe(100);
    expect(sb.maxRetries).toBe(100);
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-nearby-search-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const prodKv = binding(prodConfig, 'FLAGS')!;
    const sbKv = binding(sandboxConfig, 'FLAGS')!;
    expect(prodKv.id).toBeTruthy();
    expect(sbKv.id).toBeTruthy();
    expect(sbKv.id).not.toBe(prodKv.id);
  });

  it('uses its own rate-limit namespace and the same CPU cap as production, and no cron', () => {
    const [, prodLimiter] = bindingsOfType(prodConfig, 'rate-limit')[0]!;
    const [, sbLimiter] = bindingsOfType(sandboxConfig, 'rate-limit')[0]!;
    expect(sbLimiter.namespace).not.toBe(prodLimiter.namespace);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(sandboxConfig.worker.limits).toEqual(prodConfig.worker.limits);
  });

  it('binds the sandbox broker, not production’s, with the same entrypoint', () => {
    const prod = binding(prodConfig, 'MONDAY_AUTH')!;
    const sb = binding(sandboxConfig, 'MONDAY_AUTH')!;
    expect(prod.worker).toBe('svbc-monday-auth');
    expect(sb.worker).toBe('svbc-monday-auth-sandbox');
    expect(sb.exportName).toBe(prod.exportName);
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('cloudflare.config.ts domains', () => {
  // Each mode lists its own domains: the sandbox must never serve production's hostname, or the reverse.
  it('serves the sandbox on its own custom domain only', () => {
    expect(domains(sandboxConfig)).toEqual(['nearby.sandbox.bikesiliconvalley.org']);
    expect(domains(prodConfig)).not.toContain('nearby.sandbox.bikesiliconvalley.org');
  });
});

describe('cloudflare.config.ts workersDev', () => {
  it('is off in production and the sandbox (custom domain behind Access)', () => {
    expect(prodConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.workersDev).toBe(false);
  });
});
