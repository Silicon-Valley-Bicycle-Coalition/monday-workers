import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, queueConsumers, queueProducers } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the "inbound only, no outbound data" rule at the repo level — same intent as
// report-digests/config/split.test.ts. See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');
const isPlaceholder = (id: unknown) => id === 0;
const only = (config: typeof prodConfig, type: string) => {
  const found = bindingsOfType(config, type);
  expect(found, type).toHaveLength(1);
  return found[0]![1];
};

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('sandbox boards are the CRM Sandbox v3 ones', () =>
    expect(sandbox.boards).toEqual({ peopleLive: 18437342592, peopleHistorical: 18437342607, organizations: 18437342579 }));

  it('production shares no board id with sandbox, or is a placeholder 0', () => {
    const sandboxIds = new Set(Object.values(sandbox.boards));
    for (const id of Object.values(production.boards)) expect(isPlaceholder(id) || !sandboxIds.has(id), String(id)).toBe(true);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('has its own D1 database, R2 bucket, rate-limit namespace and custom domain, no cron, and the same limits', () => {
    expect(only(sandboxConfig, 'd1').name).not.toBe(only(prodConfig, 'd1').name);
    expect(only(sandboxConfig, 'd1').id).not.toBe(only(prodConfig, 'd1').id);
    expect(only(sandboxConfig, 'r2').name).not.toBe(only(prodConfig, 'r2').name);
    expect(only(sandboxConfig, 'rate-limit').namespace).not.toBe(only(prodConfig, 'rate-limit').namespace);
    expect(domains(sandboxConfig)[0]).not.toBe(domains(prodConfig)[0]);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.limits).toEqual(prodConfig.worker.limits);
  });

  it('has its own refresh queue, produced and consumed by this Worker, with no retries', () => {
    expect(queueProducers(prodConfig)).toEqual([{ binding: 'REFRESH_QUEUE', queue: 'svbc-member-map-refresh' }]);
    expect(queueProducers(sandboxConfig)).toEqual([{ binding: 'REFRESH_QUEUE', queue: 'svbc-member-map-refresh-sandbox' }]);
    expect(queueConsumers(prodConfig).map((c) => c.name)).toEqual(['svbc-member-map-refresh']);
    expect(queueConsumers(sandboxConfig).map((c) => c.name)).toEqual(['svbc-member-map-refresh-sandbox']);
    for (const c of [...queueConsumers(prodConfig), ...queueConsumers(sandboxConfig)]) {
      expect(c.maxBatchSize).toBe(1);
      expect(c.maxRetries).toBe(0);
    }
  });

  it('names its own Worker', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-member-map-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-member-map');
  });

  it('workersDev is false in both modes', () => {
    expect(prodConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.workersDev).toBe(false);
  });

  it('assets run the Worker first in both modes', () => {
    expect((prodConfig.worker.assets as { runWorkerFirst?: unknown }).runWorkerFirst).toBe(true);
    expect((sandboxConfig.worker.assets as { runWorkerFirst?: unknown }).runWorkerFirst).toBe(true);
  });

  it('no ACCESS_DEV_BYPASS binding is ever deployed', () => {
    expect(JSON.stringify(prodConfig)).not.toContain('ACCESS_DEV_BYPASS');
    expect(JSON.stringify(sandboxConfig)).not.toContain('ACCESS_DEV_BYPASS');
  });

  it('production MONDAY_AUTH binds ReadOnlyToken on svbc-monday-auth; sandbox on svbc-monday-auth-sandbox', () => {
    expect(binding(prodConfig, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth', exportName: 'ReadOnlyToken' });
    expect(binding(sandboxConfig, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth-sandbox', exportName: 'ReadOnlyToken' });
    expect(bindingsOfType(prodConfig, 'worker')).toHaveLength(1);
    expect(bindingsOfType(sandboxConfig, 'worker')).toHaveLength(1);
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
