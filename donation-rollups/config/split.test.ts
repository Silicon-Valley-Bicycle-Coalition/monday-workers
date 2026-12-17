import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import type { VolunteerBoardConfig, HistoricalVolunteerBoardConfig } from '../src/types';
import { queueBaseName } from '../src/environment';
import { isDeadLetterBatch } from '../src/index';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json is the
// real, complete CRM Sandbox config; svbc.json is production and may hold no sandbox id; and
// cloudflare.config.ts's sandbox mode shares no resource with production. See the design doc
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const PLACEHOLDER = 'REPLACE_WITH_COLUMN_ID';

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

function columnIds(columns: Record<string, unknown>): string[] {
  return Object.values(columns).flatMap((v) =>
    typeof v === 'string' ? [v] : v !== null && typeof v === 'object' ? columnIds(v as Record<string, unknown>) : []
  );
}

// Production ids are placeholders (0 or null) until the production boards exist at cutover;
// once they're real, they must differ from every sandbox id. Either state passes.
const isPlaceholder = (id: unknown) => id === 0 || id === '0' || id === null;

// Both configs ship `volunteerBoards` empty (Volunteers board only) (`[]` infers `never[]` from the JSON), so give them their real types.
const productionVolunteerBoards: VolunteerBoardConfig[] = production.donationRollups.volunteerBoards;
const sandboxVolunteerBoards: VolunteerBoardConfig[] = sandbox.donationRollups.volunteerBoards;
const sandboxHistoricalBoards: HistoricalVolunteerBoardConfig[] = sandbox.donationRollups.historicalVolunteerBoards;

describe('config split: board ids', () => {
  it('the sandbox Donations board is the CRM Sandbox one; production is a placeholder or a different board', () => {
    expect(sandbox.donationRollups.donationBoards[0]!.boardId).toBe(18437342657);
    const sandboxBoards = new Set(sandbox.donationRollups.donationBoards.map((b) => b.boardId));
    for (const { boardId } of production.donationRollups.donationBoards) {
      expect(isPlaceholder(boardId) || !sandboxBoards.has(boardId), String(boardId)).toBe(true);
    }
  });

  it('owner boards are the three CRM Sandbox boards in sandbox; production shares none of them', () => {
    const sandboxOwners = Object.keys(sandbox.donationRollups.ownerColumnsByBoard).sort();
    expect(sandboxOwners).toEqual(['18437342579', '18437342592', '18437342607']);
    for (const key of Object.keys(production.donationRollups.ownerColumnsByBoard)) {
      expect(isPlaceholder(key) || !sandboxOwners.includes(key), key).toBe(true);
    }
  });

  it('volunteer boards: production ids are placeholders or differ from the sandbox ones', () => {
    const sandboxBoards = new Set([
      ...sandboxVolunteerBoards.flatMap((b) => [b.boardId, b.eventBoard.boardId]),
      ...sandboxHistoricalBoards.map((b) => b.boardId),
    ]);
    for (const b of productionVolunteerBoards) {
      for (const id of [b.boardId, b.eventBoard.boardId]) expect(isPlaceholder(id) || !sandboxBoards.has(id), String(id)).toBe(true);
    }
    for (const b of production.donationRollups.historicalVolunteerBoards) {
      expect(isPlaceholder(b.boardId) || !sandboxBoards.has(b.boardId), String(b.boardId)).toBe(true);
    }
  });

  it('grants: sandbox reads Grants & Contracts (sandbox v4); production reads a different board', () => {
    expect(sandbox.donationRollups.grantGifts.boardId).toBe(18439568066);
    expect(production.donationRollups.grantGifts.boardId).not.toBe(sandbox.donationRollups.grantGifts.boardId);
    expect(production.donationRollups.grantGifts.columns.donations).not.toBe(sandbox.donationRollups.grantGifts.columns.donations);
  });

  it('custodian ids are real in sandbox; production is a placeholder or a different id', () => {
    expect(sandbox.custodian.workspaceId).toBe(18210301);
    expect(sandbox.custodian.annualSummaryBoardId).toBe(18437530607);
    for (const key of ['workspaceId', 'annualSummaryBoardId'] as const) {
      const prod = production.custodian[key];
      expect(isPlaceholder(prod) || prod !== sandbox.custodian[key], key).toBe(true);
    }
  });

  // A null alertItemId silently drops the Monday alert (console.error only), and the sandbox once
  // posted to an unrelated production IT Requests ticket, so both ids are pinned, not just compared.
  it('custodian alerts each have their own item: never null, never shared', () => {
    expect(sandbox.custodian.alertItemId).toBe(13460723549);
    expect(production.custodian.alertItemId).toBe(13460707947);
  });
});

describe('config split: column ids', () => {
  it('no sandbox column id appears anywhere in production', () => {
    const sandboxIds = new Set([
      ...columnIds(sandbox.donationRollups.donationBoards[0]!.columns as Record<string, unknown>),
      ...Object.values(sandbox.donationRollups.ownerColumnsByBoard).flatMap((c) => columnIds(c as Record<string, unknown>)),
      ...columnIds((sandbox.custodian.annualSummaryColumns ?? {}) as Record<string, unknown>),
      ...sandboxVolunteerBoards.flatMap((b) => [...columnIds(b.columns as Record<string, unknown>), ...columnIds(b.eventBoard.columns as Record<string, unknown>)]),
      ...sandboxHistoricalBoards.flatMap((b) => columnIds(b.columns as Record<string, unknown>)),
    ]);
    expect(sandboxIds.size).toBeGreaterThan(40);
    expect(sandboxIds.has(PLACEHOLDER)).toBe(false);

    const productionText = JSON.stringify(production);
    for (const id of sandboxIds) {
      expect(productionText, id).not.toContain(`"${id}"`);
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
    const sbProducers = queueProducers(sandboxConfig);
    expect(sbProducers.length).toBeGreaterThan(0);
    for (const producer of sbProducers) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prodProducers).toContain(queueBaseName(producer.queue));
    }
  });

  it('routes the sandbox dead-letter queue to the dead-letter consumer and nothing else', () => {
    const consumers = queueConsumers(sandboxConfig);
    const recompute = consumers.find((c) => c.deadLetterQueue !== undefined)!;
    const dlq = consumers.find((c) => c.deadLetterQueue === undefined)!;
    expect(recompute.name).toBe('donation-rollups-recompute-sandbox');
    expect(recompute.deadLetterQueue).toBe('donation-rollups-recompute-sandbox-dlq');
    expect(dlq.name).toBe(recompute.deadLetterQueue);
    expect(isDeadLetterBatch(dlq.name)).toBe(true);
    expect(isDeadLetterBatch(recompute.name)).toBe(false);
  });

  it('mirrors the production consumer limits', () => {
    const limits = (config: typeof prodConfig) => queueConsumers(config).map((c) => [c.maxBatchSize, c.maxRetries, c.maxConcurrency]);
    expect(limits(sandboxConfig)).toEqual(limits(prodConfig));
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  it('gives the recompute consumer about four days of retries (maxRetries 100) in both modes; the DLQ consumer is unchanged', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      expect(consumers.find((c) => c.deadLetterQueue !== undefined)!.maxRetries).toBe(100);
      expect(consumers.find((c) => c.deadLetterQueue === undefined)!.maxRetries).toBe(2);
    }
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-donation-rollups-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('runs no cron schedule in the sandbox and names the sandbox Worker svbc-donation-rollups-sandbox', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.name).toBe('svbc-donation-rollups-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-donation-rollups');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('membership: Donor Advised Fund and Board Donations gifts renew like a Donation', () => {
  it.each([['production', production], ['sandbox', sandbox]])('%s lists both as eligible', (_name, config) => {
    expect(validateConfig(config).donationRollups.membership?.eligibleGiftTypes).toEqual(['Donation', 'Donor Advised Fund', 'Board Donations']);
  });
});
