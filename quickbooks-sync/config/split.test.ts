import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import type { QuickbooksSyncConfig } from '../src/types';
import { queueBaseName } from '../src/environment';
import { isDeadLetterBatch } from '../src/index';

// Guards the "inbound only, no outbound data" rule for this Worker's one outbound sink (the
// QuickBooks company behind quickbooks.apiBaseUrl) and keeps the two deployments apart.
// See the design doc docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §3 and §5.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('config split: the QuickBooks sink', () => {
  it('the sandbox targets Intuit’s sandbox host and production the real one', () => {
    expect(sandbox.quickbooks.apiBaseUrl).toBe('https://sandbox-quickbooks.api.intuit.com/v3/company');
    expect(production.quickbooks.apiBaseUrl).toBe('https://quickbooks.api.intuit.com/v3/company');
  });

  it('Monday board ids: sandbox is real or null, and never equal to a real production id', () => {
    for (const key of ['customers', 'invoices', 'products'] as const) {
      const sb = sandbox.monday.boards[key];
      const prod = production.monday.boards[key];
      expect(sb === null || (typeof sb === 'number' && sb > 0)).toBe(true);
      expect(prod === null || prod !== sb).toBe(true);
    }
  });

  it('both map the same QuickBooks fields — only the Monday column ids may differ', () => {
    expect(sandbox.quickbooksSync.itemNameField).toEqual(production.quickbooksSync.itemNameField);
    for (const entity of ['customer', 'invoice', 'product'] as const) {
      expect(Object.keys(production.quickbooksSync.columnMap[entity])).toEqual(
        Object.keys(sandbox.quickbooksSync.columnMap[entity])
      );
    }
    expect(Object.values(production.quickbooksSync.customerCreateFieldMap).sort()).toEqual(
      Object.values(sandbox.quickbooksSync.customerCreateFieldMap).sort()
    );
    expect(sandbox.monday.apiUrl).toBe(production.monday.apiUrl);
  });

  it('no real sandbox column id appears in production (the generic stand-ins may be shared until boards exist)', () => {
    const columnIds = (sync: QuickbooksSyncConfig['quickbooksSync']): string[] => [
      ...Object.values(sync.columnMap).flatMap((fields) => Object.values(fields)),
      ...Object.values(sync.linkColumn),
      ...Object.keys(sync.customerCreateFieldMap),
      ...(sync.customerQbIdColumn === null ? [] : [sync.customerQbIdColumn]),
    ];
    // "name" is Monday's fixed id for every board's Name column (the item name), the same on
    // both accounts by design — not a board-specific id that could leak between them.
    const isStandIn = (id: string) => id.endsWith('_column_id') || id === 'name';
    const productionIds = new Set(columnIds(production.quickbooksSync));
    for (const id of columnIds(sandbox.quickbooksSync).filter((id) => !isStandIn(id))) {
      expect(productionIds.has(id), id).toBe(false);
    }
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets ENVIRONMENT only in the sandbox, and requires the webhook JWT in both', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    expect(textBindings(prodConfig)).toEqual({ MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
  });

  it('uses sandbox-suffixed queue names that map back to the production queues', () => {
    const prodProducers = queueProducers(prodConfig).map((p) => p.queue);
    for (const producer of queueProducers(sandboxConfig)) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prodProducers).toContain(queueBaseName(producer.queue));
    }
    const writers = queueConsumers(sandboxConfig).filter((c) => c.deadLetterQueue !== undefined);
    expect(writers.length).toBeGreaterThan(0);
    for (const consumer of writers) {
      expect(consumer.name.endsWith('-sandbox')).toBe(true);
      expect(consumer.deadLetterQueue).toBe(`${consumer.name}-dlq`);
    }
  });

  it('routes each dead-letter queue to the dead-letter consumer, in both modes (#33)', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      const writer = consumers.find((c) => c.deadLetterQueue !== undefined)!;
      const dlq = consumers.find((c) => c.deadLetterQueue === undefined)!;
      expect(dlq.name).toBe(writer.deadLetterQueue);
      expect(isDeadLetterBatch(dlq.name)).toBe(true);
      expect(isDeadLetterBatch(writer.name)).toBe(false);
    }
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  it('gives the write consumer about four days of retries (maxRetries 100) in both modes; the DLQ consumer is unchanged', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      expect(consumers.find((c) => c.deadLetterQueue !== undefined)!.maxRetries).toBe(100);
      expect(consumers.find((c) => c.deadLetterQueue === undefined)!.maxRetries).toBe(2);
    }
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-quickbooks-sync-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('names its own Worker; production keeps the daily purge cron (#68) and the sandbox runs none', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-quickbooks-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-quickbooks-sync');
    expect(crons(prodConfig)).toEqual(['30 9 * * *']);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
