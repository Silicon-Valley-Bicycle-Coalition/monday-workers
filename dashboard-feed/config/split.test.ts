import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, type WorkerConfig } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the sandbox split at the repo level — same intent as member-map/config/split.test.ts.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');
const first = (config: WorkerConfig, type: string) => bindingsOfType(config, type)[0]![1];
const boardIds = (c: typeof production) => [c.donations.boardId, c.events.boardId, c.registrations.boardId, c.emailResults.boardId];

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('production shares no board id with sandbox', () => {
    const sandboxIds = new Set(boardIds(sandbox));
    for (const id of boardIds(production)) expect(sandboxIds.has(id), String(id)).toBe(false);
  });

  it('boards match the Workers that fill them', () => {
    expect(production.donations.boardId).toBe(18437909794); // eventbrite-sync donations:live, funraise-sync
    expect(production.registrations.boardId).toBe(18437909792); // eventbrite-sync event-registrations
    expect(production.emailResults.boardId).toBe(18443348357); // mailchimp-sync stewardship.results
    expect(sandbox.donations.boardId).toBe(18437342657);
    expect(sandbox.emailResults.boardId).toBe(18443347123);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('has its own KV namespace, rate-limit namespace and domain, no cron, and the same limits', () => {
    expect(first(sandboxConfig, 'kv').id).not.toBe(first(prodConfig, 'kv').id);
    expect(first(sandboxConfig, 'rate-limit').namespace).not.toBe(first(prodConfig, 'rate-limit').namespace);
    expect(domains(sandboxConfig)[0]).not.toBe(domains(prodConfig)[0]);
    expect(crons(sandboxConfig)).toEqual([]);
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.limits).toEqual(prodConfig.worker.limits);
  });

  it('names the sandbox Worker svbc-dashboard-feed-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-dashboard-feed-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-dashboard-feed');
  });

  it('workersDev is false in both modes', () => {
    expect(prodConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.workersDev).toBe(false);
  });

  it('no FEED_TOKEN binding is ever deployed (it is a secret)', () => {
    expect(JSON.stringify(prodConfig)).not.toContain('FEED_TOKEN');
    expect(JSON.stringify(sandboxConfig)).not.toContain('FEED_TOKEN');
  });

  it('production MONDAY_AUTH binds ReadOnlyToken on svbc-monday-auth; sandbox on svbc-monday-auth-sandbox', () => {
    expect(binding(prodConfig, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth', exportName: 'ReadOnlyToken' });
    expect(binding(sandboxConfig, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth-sandbox', exportName: 'ReadOnlyToken' });
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
