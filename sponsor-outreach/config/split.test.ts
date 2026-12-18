import { describe, expect, it } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { validateConfig } from '../src/config';
import donationRollups from '../../donation-rollups/config/svbc.json';
import { binding, bindingsOfType, configFor, crons, domains, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';

const boardIds = (c: ReturnType<typeof validateConfig>): string[] => [
  c.outreach.boardId, c.organizations.boardId, c.donations.boardId, c.affiliations.boardId,
  ...c.pipelines.map((p) => p.boardId), ...c.people.map((p) => p.boardId),
];

describe('config/*.json', () => {
  const prod = validateConfig(production);
  const sand = validateConfig(sandbox);

  it('both configs validate', () => {
    expect(prod.outreach.boardId).toBe('18444729635');
    expect(sand.outreach.boardId).toBe('18444731161');
  });

  it('sandbox never reads or writes a production board', () => {
    const prodIds = new Set(boardIds(prod));
    expect(boardIds(sand).filter((id) => prodIds.has(id))).toEqual([]);
  });

  it('counts the same gift types donation-rollups calls sponsorships', () => {
    const s = (donationRollups as unknown as { donationRollups: { sponsorships: { giftTypes: string[]; inKindGiftTypes: string[] } } }).donationRollups.sponsorships;
    expect([...prod.donations.giftTypes].sort()).toEqual([...s.giftTypes, ...s.inKindGiftTypes].sort());
  });
});

describe('cloudflare.config.ts', () => {
  const prod = configFor('production');
  const sand = configFor('sandbox');

  it('names each environment its own Worker and custom domain, and turns off workers.dev', () => {
    expect(prod.worker.name).toBe('svbc-sponsor-outreach');
    expect(sand.worker.name).toBe('svbc-sponsor-outreach-sandbox');
    expect(domains(prod)).toEqual(['outreach.workers.bikesiliconvalley.org']);
    expect(domains(sand)).toEqual(['outreach.workers.sandbox.bikesiliconvalley.org']);
    for (const c of [prod, sand]) {
      expect(c.worker.workersDev).toBe(false);
      expect(c.worker.previewUrls).toBe(false);
    }
  });

  it('produces to and consumes from its own queue, one build at a time, with a dead-letter queue', () => {
    for (const [c, queue] of [[prod, 'sponsor-outreach-builds'], [sand, 'sponsor-outreach-builds-sandbox']] as const) {
      expect(queueProducers(c)).toEqual([{ binding: 'BUILD_QUEUE', queue }]);
      const [consumer, ...rest] = queueConsumers(c);
      expect(rest).toEqual([]);
      expect(consumer).toMatchObject({ name: queue, deadLetterQueue: `${queue}-dlq`, maxBatchSize: 1, maxConcurrency: 1 });
    }
  });

  it('has no cron', () => {
    expect(crons(prod)).toEqual([]);
    expect(crons(sand)).toEqual([]);
  });

  it('shares no FLAGS namespace, broker or rate-limit namespace between environments', () => {
    expect(binding(prod, 'FLAGS')?.id).not.toBe(binding(sand, 'FLAGS')?.id);
    expect(binding(prod, 'MONDAY_AUTH')).toMatchObject({ worker: 'svbc-monday-auth', exportName: 'SyncToken' });
    expect(binding(sand, 'MONDAY_AUTH')).toMatchObject({ worker: 'svbc-monday-auth-sandbox', exportName: 'SyncToken' });
    const ns = (c: typeof prod) => bindingsOfType<{ type: string; namespace: string }>(c, 'rate-limit').map(([, b]) => b.namespace);
    expect(ns(prod)).toEqual(['2117']);
    expect(ns(sand)).toEqual(['2118']);
  });

  it('sets ENVIRONMENT only in sandbox, so production never loads the sandbox config', () => {
    expect(textBindings(prod)).toEqual({});
    expect(textBindings(sand)).toEqual({ ENVIRONMENT: 'sandbox' });
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
