import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import { queueBaseName } from '../src/environment';
import { isDeadLetterBatch } from '../src/index';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json is the
// real, complete CRM Sandbox config; svbc.json is production and may hold no sandbox id; and
// cloudflare.config.ts's sandbox mode shares no resource with production. See the design doc
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const PLACEHOLDER = 'REPLACE_WITH_COLUMN_ID';

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

const BOARD_KEYS = ['donations:live', 'recurring-gifts', 'people-live'];
const COLUMN_KEYS = [
  'funraiseSync.thankYouSentColumn',
  'funraiseSync.giftTypeColumn',
  'funraiseSync.paymentMethodColumn',
  'funraiseSync.fiscalYearColumn',
  'funraiseSync.donorExternalIdColumn',
  'funraiseSync.donorEmailColumn',
  'funraiseSync.donorFirstNameColumn',
  'funraiseSync.donorLastNameColumn',
  'funraiseSync.donorLinkColumn',
  'funraiseSync.entityIdColumn',
];

describe('config split: board and column ids', () => {
  it.each(BOARD_KEYS)('monday.boards.%s is a real sandbox id and null in production', (key) => {
    const sb = (sandbox.monday.boards as Record<string, unknown>)[key];
    const prod = (production.monday.boards as Record<string, unknown>)[key];
    expect(typeof sb).toBe('number');
    expect(sb).toBeGreaterThan(0);
    expect(prod === null || prod !== sb).toBe(true);
  });

  it.each(COLUMN_KEYS)('%s: a real sandbox id never appears in production', (path) => {
    const sb = get(sandbox, path);
    const prod = get(production, path);
    if (sb === null) return;
    expect(sb).not.toBe(PLACEHOLDER);
    expect(prod === PLACEHOLDER || prod === null || prod !== sb).toBe(true);
  });

  it('no columnMap id is shared between sandbox and production', () => {
    // columnMap is a flat Funraise-field-path → column-id map since 2026-09-18 (one entity type).
    const sb = sandbox.funraiseSync.columnMap as Record<string, string>;
    const prod = production.funraiseSync.columnMap as Record<string, string>;
    for (const [field, id] of Object.entries(sb)) {
      expect(prod[field], `columnMap.${field}`).not.toBe(id);
    }
  });

  it('both shipped configs enable adopt-before-create (entityIdColumn) — null duplicated migrated gifts (#24)', () => {
    expect(sandbox.funraiseSync.entityIdColumn).toBe('link_mm8hqhsx');
    expect(production.funraiseSync.entityIdColumn).not.toBeNull();
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('sandbox.json targets the CRM Sandbox (sandbox v3) Donations, Recurring Gifts and People boards', () => {
    expect(sandbox.monday.boards['donations:live']).toBe(18437342657);
    expect(sandbox.monday.boards['recurring-gifts']).toBe(18437342630);
    expect(sandbox.monday.boards['people-live']).toBe(18437342592);
  });

  it('no sandbox column id string-appears anywhere in production', () => {
    const ids = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === 'string' && /^[a-z_]+_mm[0-9a-z]+$/.test(value)) ids.add(value);
      else if (value !== null && typeof value === 'object') Object.values(value as Record<string, unknown>).forEach(collect);
    };
    collect(sandbox.funraiseSync);
    expect(ids.size).toBeGreaterThan(8);
    const productionText = JSON.stringify(production);
    for (const id of ids) {
      expect(productionText, id).not.toContain(`"${id}"`);
    }
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets only the ENVIRONMENT text binding, and never in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox' });
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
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

  it('routes each dead-letter queue to the dead-letter consumer, in both modes (#25)', () => {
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
    expect(sbDb.name).toBe('svbc-funraise-sync-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('runs no cron schedule in the sandbox', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
  });

  it('names the sandbox Worker svbc-funraise-sync-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-funraise-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-funraise-sync');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
