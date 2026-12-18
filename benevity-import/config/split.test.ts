import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import { queueBaseName } from '../src/environment';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json is the
// real, complete CRM Sandbox config; svbc.json is production and may hold no sandbox id; and
// cloudflare.config.ts's sandbox mode shares no resource with production. See the design doc docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

type Json = Record<string, unknown>;

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

const BOARD_KEYS = ['donations', 'organizations', 'people', 'affiliations', 'benevityUploads'];

describe('config split: board and column ids', () => {
  it.each(BOARD_KEYS)('monday.boards.%s is a real sandbox id and null in production', (key) => {
    const sb = (sandbox.monday.boards as Record<string, unknown>)[key];
    const prod = (production.monday.boards as Record<string, unknown>)[key];
    expect(typeof sb).toBe('number');
    expect(sb).toBeGreaterThan(0);
    expect(prod === null || prod !== sb).toBe(true);
  });

  it('sandbox.json targets the CRM Sandbox (sandbox v3) boards and the Uploads board', () => {
    expect(sandbox.monday.boards.donations).toBe(18437342657);
    expect(sandbox.monday.boards.organizations).toBe(18437342579);
    expect(sandbox.monday.boards.people).toBe(18437342592);
    expect(sandbox.monday.boards.affiliations).toBe(18437342615);
    expect(sandbox.monday.boards.benevityUploads).toBe(18439574423);
  });

  it('no sandbox column or group id string-appears anywhere in production', () => {
    const ids = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === 'string' && /^[a-z_]+_mm[0-9a-z]+$/.test(value)) ids.add(value);
      else if (value !== null && typeof value === 'object') Object.values(value as Record<string, unknown>).forEach(collect);
    };
    collect(sandbox.benevityImport);
    expect(ids.size).toBeGreaterThan(15);
    const productionText = JSON.stringify(production);
    for (const id of ids) {
      expect(productionText, id).not.toContain(`"${id}"`);
    }
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });
});

describe('config split: Box drop-off', () => {
  it('production and sandbox never share a Box folder id', () => {
    const prodBox = (production as Json).box as { folderId: string } | null;
    const sandboxBox = (sandbox as Json).box as { folderId: string } | null;
    expect(prodBox).not.toBeNull();
    expect(sandboxBox).not.toBeNull();
    expect(sandboxBox!.folderId).not.toBe(prodBox!.folderId);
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

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  it('gives the write consumer about four days of retries (maxRetries 100) in both modes', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config).filter((c) => c.deadLetterQueue !== undefined);
      expect(consumers).toHaveLength(1);
      expect(consumers[0]!.maxRetries).toBe(100);
    }
  });

  it('consumes each mode’s own dead-letter queue, with bounded retries and no further DLQ (#60)', () => {
    const cases: [typeof prodConfig, string][] = [
      [prodConfig, 'benevity-import-writes-dlq'],
      [sandboxConfig, 'benevity-import-writes-sandbox-dlq'],
    ];
    for (const [config, dlq] of cases) {
      const consumers = queueConsumers(config);
      expect(consumers.find((c) => c.deadLetterQueue !== undefined)!.deadLetterQueue).toBe(dlq);
      const dlqConsumer = consumers.find((c) => c.name === dlq);
      expect(dlqConsumer, dlq).toBeDefined();
      expect(dlqConsumer!.maxRetries).toBe(2);
      expect(dlqConsumer!.deadLetterQueue).toBeUndefined();
    }
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-benevity-import-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('runs no cron schedule in the sandbox, and names each Worker', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.name).toBe('svbc-benevity-import-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-benevity-import');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
