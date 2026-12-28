import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, queueConsumers, queueProducers, textBindings, type WorkerConfig } from '../test/cloudflareConfig';
import { validateConfig, lettersEnabled, letterCronConfigured } from '../src/config';
import { queueBaseName } from '../src/environment';

// Guards the "inbound only, no outbound data" rule at the repo level: the two configs must
// disagree on every outbound sink, the sandbox must be a complete real config, and the
// platform-side email allowlist must still be in cloudflare.config.ts's sandbox mode. See the design doc
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const SINK = 'sandbox@bikesiliconvalley.org';
const PLACEHOLDER = 'REPLACE_WITH_COLUMN_ID';

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('config split: sinks', () => {
  it.each(['auth.portalBaseUrl', 'email.fromName'])('%s differs between production and sandbox', (path) => {
    const prod = get(production, path);
    const sb = get(sandbox, path);
    expect(typeof prod).toBe('string');
    expect(typeof sb).toBe('string');
    expect(sb).not.toBe(prod);
  });

  it('sandbox portalBaseUrl is the sandbox custom domain from cloudflare.config.ts', () => {
    expect(get(sandbox, 'auth.portalBaseUrl')).toBe(`https://${domains(sandboxConfig)[0]}`);
  });

  // portalBaseUrl's origin is the only Origin the CSRF check accepts (src/routes.ts), so it must
  // be exactly the host each environment is actually served from.
  it('production portalBaseUrl is the production custom domain from cloudflare.config.ts', () => {
    expect(domains(prodConfig)).toHaveLength(1);
    expect(get(production, 'auth.portalBaseUrl')).toBe(`https://${domains(prodConfig)[0]}`);
  });

  it('sandbox is served from exactly one custom domain', () => {
    expect(domains(sandboxConfig)).toHaveLength(1);
  });
});

// Latent until production boards exist: every production board id is null and every production
// column id is the placeholder today, so these assertions cannot yet catch a production id copied
// into sandbox.json. They start biting the moment svbc.json is filled in at cutover.
describe('config split: board and column ids', () => {
  it.each(['monday.donorsBoardId', 'monday.donationsBoardId', 'monday.organizationsBoardId', 'letterCron.boardId', 'changeRequests.employer.affiliationsBoardId'])(
    '%s is a real sandbox id and production is null or different',
    (path) => {
      const sb = get(sandbox, path);
      const prod = get(production, path);
      expect(typeof sb).toBe('number');
      expect(sb).toBeGreaterThan(0);
      expect(prod === null || prod !== sb).toBe(true);
    }
  );

  it('names a different Also known as column in each environment', () => {
    const path = 'changeRequests.employer.organizationAlsoKnownAsColumn';
    expect(get(sandbox, path)).toMatch(/^text_/);
    expect(get(production, path)).toMatch(/^text_/);
    expect(get(sandbox, path)).not.toBe(get(production, path));
  });

  it('never shares a Policy Advisory Committee board', () => {
    const sb = get(sandbox, 'policyCommittee.boardId');
    const prod = get(production, 'policyCommittee.boardId');
    expect(sb).toEqual(expect.any(Number));
    expect(prod).toEqual(expect.any(Number));
    expect(sb).not.toBe(prod);
    const sbColumns = Object.values(get(sandbox, 'policyCommittee.columns') as Record<string, string>);
    const prodColumns = Object.values(get(production, 'policyCommittee.columns') as Record<string, string>);
    expect(sbColumns.filter((id) => prodColumns.includes(id))).toEqual([]);
  });

  it('no real sandbox column id appears in production', () => {
    const sbColumns = get(sandbox, 'monday.columns') as Record<string, string>;
    const prodColumns = get(production, 'monday.columns') as Record<string, string>;
    for (const [key, sbValue] of Object.entries(sbColumns)) {
      if (sbValue === PLACEHOLDER) continue;
      expect(prodColumns[key], `monday.columns.${key}`).not.toBe(sbValue);
    }
    const sbLetter = get(sandbox, 'letterCron.columns') as Record<string, unknown>;
    const prodLetter = get(production, 'letterCron.columns') as Record<string, unknown>;
    for (const key of ['autoSend', 'startDate', 'bodyTemplate']) {
      expect(prodLetter[key], `letterCron.columns.${key}`).not.toBe(sbLetter[key]);
    }
  });

  it('sandbox.json is a complete, deployable config with letters and the letter cron enabled', () => {
    const config = validateConfig(sandbox);
    expect(lettersEnabled(config)).toBe(true);
    expect(letterCronConfigured(config)).toBe(true);
  });
});

describe('tax letter Gift Types', () => {
  it.each(['taxLetter.acknowledgedGiftTypes', 'taxLetter.excludedGiftTypes', 'taxLetter.separateGiftTypes'])('%s is the same in both environments', (path) => {
    expect(get(production, path)).toBeInstanceOf(Array);
    expect(get(sandbox, path)).toEqual(get(production, path));
  });

  it('holds the new statement behind the sign-off gate in production', () => {
    expect(get(production, 'taxLetter.separateGiftsStatement')).toBe('REPLACE_AFTER_SIGNOFF');
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('locks the EMAIL binding to exactly the sink address', () => {
    expect(bindingsOfType(sandboxConfig, 'send-email')).toEqual([['EMAIL', { type: 'send-email', allowedDestinationAddresses: [SINK] }]]);
  });

  it('sets the text bindings the entrypoint reads, with the sink matching the allowlist', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', SANDBOX_EMAIL_SINK: SINK });
    expect(bindingsOfType(sandboxConfig, 'json')).toEqual([]);
  });

  it('does not restrict production sends', () => {
    expect(bindingsOfType(prodConfig, 'send-email')).toEqual([['EMAIL', { type: 'send-email' }]]);
  });

  it('uses sandbox-suffixed queue names that map back to the production queues', () => {
    const prodProducers = queueProducers(prodConfig).map((p) => p.queue);
    const sbProducers = queueProducers(sandboxConfig);
    expect(sbProducers.length).toBeGreaterThan(0);
    for (const producer of sbProducers) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prodProducers).toContain(queueBaseName(producer.queue));
    }
    for (const consumer of queueConsumers(sandboxConfig)) {
      expect(consumer.name.endsWith('-sandbox')).toBe(true);
      expect(consumer.deadLetterQueue).toBe(`${consumer.name}-dlq`);
    }
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-member-portal-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).toBeTruthy();
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('is not served on workers.dev or preview URLs (login portal)', () => {
    expect(sandboxConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.previewUrls).toBe(false);
  });

  it('never sets ENVIRONMENT in production — production must not load sandbox config', () => {
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
    expect(binding(prodConfig, 'SANDBOX_EMAIL_SINK')).toBeUndefined();
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: WorkerConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  // The write switch's 4-day outage cover: 100 retries on the shared backoff (capped at an hour).
  // The portal keeps only the letter-emails consumer; change-requests moved to the writer.
  it('gives its letter-emails consumer 100 retries in production and the sandbox', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      expect(consumers.map((c) => queueBaseName(c.name))).toEqual(['member-portal-letter-emails']);
      for (const consumer of consumers) expect(consumer.maxRetries, consumer.name).toBe(100);
    }
  });

  it('uses its own rate-limit namespace', () => {
    const limiter = (config: WorkerConfig) => bindingsOfType(config, 'rate-limit').find(([name]) => name === 'LOGIN_RATE_LIMITER')?.[1];
    expect(limiter(prodConfig)).toBeDefined();
    expect(limiter(sandboxConfig)).toBeDefined();
    expect(limiter(sandboxConfig)!.namespace).not.toBe(limiter(prodConfig)!.namespace);
  });

  it('runs no cron schedule in the sandbox', () => {
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

// member-portal-writer (the writer and writer-sandbox modes) consumes what the portal enqueues,
// with the broker's write-scope entrypoint. It must see the same D1 database, queues and
// write-switch namespace as the portal per environment, or the queue and the rows it points at
// would drift apart.
describe('cloudflare.config.ts writer modes', () => {
  const writer = configFor('writer');
  const writerSandbox = configFor('writer-sandbox');
  const pairs: [string, WorkerConfig, WorkerConfig, string][] = [
    ['production', writer, prodConfig, 'svbc-monday-auth'],
    ['sandbox', writerSandbox, sandboxConfig, 'svbc-monday-auth-sandbox'],
  ];

  it('is named svbc-member-portal-writer and serves no traffic', () => {
    expect(writer.worker.name).toBe('svbc-member-portal-writer');
    expect(writerSandbox.worker.name).toBe('svbc-member-portal-writer-sandbox');
    for (const config of [writer, writerSandbox]) {
      expect(config.worker.entrypoint).toBe('src/writer.ts');
      expect(config.worker.workersDev).toBe(false);
      expect(config.worker.previewUrls).toBe(false);
      expect(domains(config)).toEqual([]);
      expect(crons(config)).toEqual([]);
    }
  });

  it.each(pairs)('%s: consumes exactly the portal’s change-requests queue, 100 retries, one at a time, same DLQ', (_env, w, p) => {
    const producer = queueProducers(p).find((q) => q.binding === 'CHANGE_QUEUE')!;
    const consumers = queueConsumers(w);
    expect(consumers).toHaveLength(1);
    expect(consumers[0]).toMatchObject({ name: producer.queue, maxRetries: 100, maxConcurrency: 1, deadLetterQueue: `${producer.queue}-dlq` });
    expect(queueProducers(w)).toEqual([]);
  });

  it.each(pairs)('%s: shares the portal’s D1 database and FLAGS namespace', (_env, w, p) => {
    const db = (config: WorkerConfig) => binding(config, 'DB')!;
    expect(db(w)).toMatchObject({ type: 'd1', name: db(p).name, id: db(p).id });
    const flags = (config: WorkerConfig) => binding(config, 'FLAGS')?.id;
    expect(flags(w)).toBeTruthy();
    expect(flags(w)).toBe(flags(p));
  });

  it.each(pairs)('%s: binds the broker’s SyncToken (write scope), the portal PortalToken', (_env, w, p, service) => {
    // The writer also reaches its own environment's mailchimp-sync (PreferenceSync): sandbox to
    // sandbox, so a sandbox preference can never change the production audience.
    const mailchimp = service === 'svbc-monday-auth' ? 'svbc-mailchimp-sync' : 'svbc-mailchimp-sync-sandbox';
    expect(bindingsOfType(w, 'worker')).toEqual([
      ['MONDAY_AUTH', { type: 'worker', worker: service, exportName: 'SyncToken' }],
      ['MAILCHIMP_PREFS', { type: 'worker', worker: mailchimp, exportName: 'PreferenceSync' }],
    ]);
    // The portal reads Monday (PortalToken) and reaches one setting through its own environment's
    // mailchimp-sync: a person's Member Emails Off (MemberEmails), for the email-settings link.
    expect(bindingsOfType(p, 'worker')).toEqual([
      ['MONDAY_AUTH', { type: 'worker', worker: service, exportName: 'PortalToken' }],
      ['MEMBER_EMAILS', { type: 'worker', worker: mailchimp, exportName: 'MemberEmails' }],
    ]);
  });

  it('only the sandbox selects config/sandbox.json', () => {
    expect(binding(writer, 'ENVIRONMENT')).toBeUndefined();
    expect(textBindings(writerSandbox).ENVIRONMENT).toBe('sandbox');
  });
});
