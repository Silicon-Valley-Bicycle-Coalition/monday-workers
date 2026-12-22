import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import rollups from '../../donation-rollups/config/svbc.json';
import rollupsSandbox from '../../donation-rollups/config/sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings, type QueueTrigger, type WorkerConfig } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import { queueBaseName } from '../src/environment';

// Guards the "inbound only, no outbound data" rule at the repo level for this Worker's one
// outbound sink (the Mailchimp audience) and keeps the sandbox and production deployments apart.
// See the design doc docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §3 and §5.

const PLACEHOLDER = 'REPLACE_WITH_COLUMN_ID';

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

const consumersOf = (config: WorkerConfig): QueueTrigger[] => queueConsumers(config);
// The main-queue consumers are the ones that dead-letter somewhere; the DLQ consumers don't.
const mainConsumers = (config: WorkerConfig) => consumersOf(config).filter((c) => c.deadLetterQueue !== undefined);
const dlqNames = (config: WorkerConfig) => mainConsumers(config).map((c) => c.deadLetterQueue as string);

describe('config split: the Mailchimp sink', () => {
  it('the sandbox audience id is never the production audience id', () => {
    expect(typeof sandbox.mailchimp.audienceId).toBe('string');
    expect(sandbox.mailchimp.audienceId).not.toBe('');
    expect(sandbox.mailchimp.audienceId).not.toBe(production.mailchimp.audienceId);
  });

  it('the sandbox audience placeholder is unmistakably the sandbox one until staff fill it in', () => {
    if (sandbox.mailchimp.audienceId.startsWith('REPLACE_WITH_')) {
      expect(sandbox.mailchimp.audienceId).toBe('REPLACE_WITH_SANDBOX_AUDIENCE_ID');
    }
    if (production.mailchimp.audienceId.startsWith('REPLACE_WITH_')) {
      expect(production.mailchimp.audienceId).toBe('REPLACE_WITH_AUDIENCE_ID');
    }
  });

  it('the two configs never share an interest category', () => {
    for (const id of sandbox.mailchimp.interestCategoryIds) {
      expect(production.mailchimp.interestCategoryIds).not.toContain(id);
    }
  });

  it('the two configs never share a Journey interest id', () => {
    const ids = (cfg: { mailchimp: { journeyInterests?: unknown } }) => {
      const j = cfg.mailchimp.journeyInterests as { welcomeDrip: string | null; renewalReminders: string | null } | null | undefined;
      return j ? [j.welcomeDrip, j.renewalReminders].filter((id): id is string => id !== null) : [];
    };
    for (const id of ids(sandbox)) expect(ids(production)).not.toContain(id);
    expect(validateConfig(production).mailchimp.journeyInterests).not.toBeNull();
  });

  it('merge fields and tags are the same in both — they name Mailchimp fields, not ids', () => {
    expect(sandbox.mailchimp.mergeFields).toEqual(production.mailchimp.mergeFields);
    expect(sandbox.mailchimp.tags).toEqual(production.mailchimp.tags);
  });
});

describe('membership term', () => {
  it('plan.termChange matches the rule donation-rollups sets Member Until by', () => {
    for (const [cfg, source] of [[production, rollups], [sandbox, rollupsSandbox]] as const) {
      const { termMonths, termChange } = source.donationRollups.membership;
      expect(cfg.stewardship.plan.termChange).toEqual({ ...termChange, previousTermMonths: termMonths });
    }
  });
});

describe('config split: Monday ids', () => {
  it('sandbox board ids are the CRM Sandbox boards and production is null or different', () => {
    expect(sandbox.monday.donorsBoardId).toBe(18437342592);
    expect(typeof sandbox.monday.campaignsBoardId).toBe('number');
    expect(sandbox.monday.campaignsBoardId).toBeGreaterThan(0);
    expect(production.monday.donorsBoardId === null || production.monday.donorsBoardId !== sandbox.monday.donorsBoardId).toBe(true);
    expect(production.monday.campaignsBoardId === null || production.monday.campaignsBoardId !== sandbox.monday.campaignsBoardId).toBe(true);
  });

  it('no real sandbox column id appears in production', () => {
    const sb = sandbox.monday.columns as Record<string, string | null>;
    const prod = production.monday.columns as Record<string, string | null>;
    let real = 0;
    for (const [key, id] of Object.entries(sb)) {
      // A null id (a column this deployment doesn't have yet) is unset, not a shared id.
      if (id === PLACEHOLDER || id === null) continue;
      real += 1;
      expect(prod[key], `monday.columns.${key}`).not.toBe(id);
    }
    expect(real).toBe(16); // 16 since nearby was wired (2026-12-08)
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });
});

describe('config split: employer answers', () => {
  // Shipped off in both (GitHub #7); a sandbox board must never be production's People.
  it('the sandbox never reads production People for employer answers', () => {
    const prod = validateConfig(production);
    const sand = validateConfig(sandbox);
    if (sand.employerAnswers !== null) {
      expect(sand.employerAnswers.boardId).not.toBe(prod.monday.donorsBoardId);
      if (prod.employerAnswers !== null) expect(sand.employerAnswers.boardId).not.toBe(prod.employerAnswers.boardId);
    }
  });

  it('the sandbox and production bind their own impact-attribution', () => {
    const worker = (config: WorkerConfig) => binding(config, 'EMPLOYER_ANSWERS')?.worker;
    expect(worker(prodConfig)).toBe('svbc-impact-attribution');
    expect(worker(sandboxConfig)).toBe('svbc-impact-attribution-sandbox');
  });
});

describe('config split: consent boards', () => {
  it('the two configs never share a consent board id', () => {
    const prodIds = production.consent.boards.map((b) => b.boardId);
    for (const board of sandbox.consent.boards) expect(prodIds).not.toContain(board.boardId);
  });

  it('consent is enabled in both environments', () => {
    expect(sandbox.consent.enabled).toBe(true);
    expect(production.consent.enabled).toBe(true);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets ENVIRONMENT only in the sandbox, and requires the webhook JWT in both', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    expect(textBindings(prodConfig)).toEqual({ MONDAY_WEBHOOK_JWT_REQUIRED: 'true' });
    for (const config of [prodConfig, sandboxConfig]) expect(bindingsOfType(config, 'json')).toEqual([]);
  });

  it('uses sandbox-suffixed queue names that map back to the production queues', () => {
    const prodProducers = queueProducers(prodConfig).map((p) => p.queue);
    const sbProducers = queueProducers(sandboxConfig);
    expect(sbProducers.length).toBeGreaterThan(0);
    for (const producer of sbProducers) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prodProducers).toContain(queueBaseName(producer.queue));
    }
    for (const consumer of mainConsumers(sandboxConfig)) {
      expect(consumer.name.endsWith('-sandbox')).toBe(true);
      expect(consumer.deadLetterQueue).toBe(`${consumer.name}-dlq`);
    }
  });

  it('never shares a dead-letter queue name with production (#37)', () => {
    const prod = dlqNames(prodConfig);
    const sb = dlqNames(sandboxConfig);
    expect(prod).toEqual(['mailchimp-sync-outbound-dlq', 'mailchimp-sync-inbound-dlq', 'mailchimp-sync-email-events-dlq']);
    expect(sb).toEqual(['mailchimp-sync-outbound-sandbox-dlq', 'mailchimp-sync-inbound-sandbox-dlq', 'mailchimp-sync-email-events-sandbox-dlq']);
    for (const name of sb) expect(prod).not.toContain(name);
  });

  it('gives every dead-letter queue a consumer in the same environment, with bounded retries and no further DLQ (#37)', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = consumersOf(config);
      for (const dlq of dlqNames(config)) {
        const consumer = consumers.find((c) => c.name === dlq);
        expect(consumer, `consumer for ${dlq}`).toBeDefined();
        expect(consumer!.deadLetterQueue).toBeUndefined();
        expect(consumer!.maxRetries).toBeGreaterThan(0);
        expect(consumer!.maxRetries).toBeLessThanOrEqual(3);
      }
      // Nothing consumed from the other environment's queues.
      const other = config === prodConfig ? sandboxConfig : prodConfig;
      for (const c of consumers) expect(consumersOf(other).map((o) => o.name)).not.toContain(c.name);
    }
  });

  it('has its own FLAGS KV namespace, never production’s', () => {
    const prodKv = binding(prodConfig, 'FLAGS')!;
    const sbKv = binding(sandboxConfig, 'FLAGS')!;
    expect(prodKv.type).toBe('kv');
    expect(sbKv.type).toBe('kv');
    expect(prodKv.id).toBeTruthy();
    expect(sbKv.id).toBeTruthy();
    expect(sbKv.id).not.toBe(prodKv.id);
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-mailchimp-sync-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).toBeTruthy();
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('runs no cron schedule in the sandbox, and names its own Worker', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.name).toBe('svbc-mailchimp-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-mailchimp-sync');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('config split: the People (Historical) board', () => {
  const asColumns = (columns: unknown) => columns as Record<string, string | null>;

  it('both configs watch it, and on a board of its own', () => {
    expect(sandbox.monday.historical.boardId).toBe(18437342607);
    expect(production.monday.historical.boardId).toBe(18437909784);
    expect(production.monday.historical.boardId).not.toBe(production.monday.donorsBoardId);
    expect(sandbox.monday.historical.boardId).not.toBe(sandbox.monday.donorsBoardId);
  });

  it('no sandbox Historical column id appears anywhere in production', () => {
    const prod = [...Object.values(asColumns(production.monday.columns)), ...Object.values(asColumns(production.monday.historical.columns))];
    const ids = Object.values(asColumns(sandbox.monday.historical.columns)).filter((id) => id !== null);
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) expect(prod).not.toContain(id);
  });

  it('a board move carries Nearby only if both boards name the column, so both stay set or unset together', () => {
    for (const cfg of [sandbox, production]) {
      expect(cfg.monday.historical.columns.nearby === null).toBe(cfg.monday.columns.nearby === null);
    }
  });
});

describe('config split: stewardship labels', () => {
  it('production stewardship sends from membership@ with no sandbox sink, unsubscribing on its own domain', () => {
    // Launched 2026-11-30 (issue 21). Turn the emails off with send: false, never by nulling the
    // block: that would 404 every unsubscribe link already delivered.
    const s = (production as { stewardship: { send: boolean; columns: { memberEmailsOff: string }; email: { from: string; sandboxSink: string | null; unsubscribeBaseUrl: string } } }).stewardship;
    expect(s.send).toBe(true);
    expect(s.email.from).toBe('membership@bikesiliconvalley.org');
    expect(s.email.sandboxSink).toBeNull();
    expect(s.email.unsubscribeBaseUrl).toBe('https://email.bikesiliconvalley.org');
    expect(s.columns.memberEmailsOff).toBe('boolean_mm9ky1vc');
  });
});

describe('config split: the stewardship footer link', () => {
  const base = (config: unknown) => (config as { stewardship: { email: { preferencesBaseUrl?: string | null } } | null }).stewardship?.email.preferencesBaseUrl ?? null;

  it('never points production and the sandbox at the same portal', () => {
    // Unset in both until the portal's email-settings page is deployed (runbook: stewardship-emails).
    if (base(production) !== null) expect(base(production)).toBe('https://member.bikesiliconvalley.org');
    if (base(sandbox) !== null) expect(base(sandbox)).toBe('https://member.sandbox.bikesiliconvalley.org');
  });
});

describe('config split: the stewardship email sink', () => {
  const SINK = 'sandbox@bikesiliconvalley.org';

  it('the sandbox EMAIL binding is locked to exactly the configured sink, and production may send to anyone', () => {
    const sandboxEmail = (sandbox as { stewardship: { email: { sandboxSink: string | null; from: string } } }).stewardship.email;
    expect(sandboxEmail.sandboxSink).toBe(SINK);
    expect(bindingsOfType(sandboxConfig, 'send-email')).toEqual([
      ['EMAIL', { type: 'send-email', allowedDestinationAddresses: [SINK], allowedSenderAddresses: [sandboxEmail.from] }],
    ]);
    expect(JSON.stringify(bindingsOfType(prodConfig, 'send-email'))).not.toContain('allowedDestinationAddresses');
  });

  it('each EMAIL binding may send only from its environment\'s configured sender', () => {
    const from = (cfg: unknown) => (cfg as { stewardship: { email: { from: string } } | null }).stewardship?.email.from;
    expect(from(production)).toBeDefined();
    expect(bindingsOfType(prodConfig, 'send-email')).toEqual([['EMAIL', { type: 'send-email', allowedSenderAddresses: [from(production)] }]]);
    expect(binding(sandboxConfig, 'EMAIL')?.allowedSenderAddresses).toEqual([from(sandbox)]);
  });

  it('production never names a sandbox sink', () => {
    const prod = (production as { stewardship: { email?: { sandboxSink: string | null } } | null }).stewardship;
    if (prod !== null) expect(prod.email?.sandboxSink).toBeNull();
  });
});

describe('config split: the member email results board', () => {
  type Results = { boardId: number; gaUrlTemplate: string | null; donations: { boardId: number }; registrations: { boardId: number } } | null;
  const results = (config: unknown) => (config as { stewardship: { results?: Results } | null }).stewardship?.results ?? null;
  const prod = results(production);
  const sand = results(sandbox);

  // Both are null until the setup script has built the boards (docs/runbooks/member-email-results.md).
  it.skipIf(prod === null || sand === null)('production and sandbox read different boards', () => {
    expect(prod!.boardId).not.toBe(sand!.boardId);
    expect(prod!.donations.boardId).not.toBe(sand!.donations.boardId);
    expect(prod!.registrations.boardId).not.toBe(sand!.registrations.boardId);
  });

  it('the sandbox links to no Google Analytics report', () => {
    if (sand !== null) expect(sand.gaUrlTemplate).toBeNull();
  });
});
