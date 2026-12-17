import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, domains, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';
import { queueBaseName } from '../src/environment';

// Keeps the sandbox and production deployments apart (design 2026-09-18 sandbox environment §5,
// and the zoom-phone-sync design's Sandbox section): no shared board or column, the sandbox
// limited to named test lines, and the sandbox mode sharing no resource. Custom activities are per
// Monday account, so the two configs name the same activity ids (as mailchimp-sync's does). SVBC
// has one Zoom account, so zoom.accountId is the same in both too: the two Zoom apps are told
// apart by their webhook secrets, not by account.

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(production)).not.toThrow();
    expect(() => validateConfig(sandbox)).not.toThrow();
  });

  it('targets the production and CRM Sandbox People boards', () => {
    expect(production.people.boardId).toBe(18437909781);
    expect(sandbox.people.boardId).toBe(18437342592);
  });

  it.each([
    'people.boardId',
    'people.phoneColumn',
    'people.lastPhoneContactColumn',
  ])('%s is never shared between sandbox and production', (path) => {
    const sb = get(sandbox, path);
    const prod = get(production, path);
    if (sb === null || prod === null) return;
    expect(sb).not.toBe(prod);
  });

  it.each(['timeline.callActivityId', 'timeline.textActivityId', 'zoom.accountId'])(
    '%s is the same account-wide id in both',
    (path) => {
      const sb = get(sandbox, path);
      const prod = get(production, path);
      if (sb === null || prod === null) return;
      expect(sb).toBe(prod);
    },
  );

  it('the sandbox is limited to named test lines; production logs every line', () => {
    expect(Array.isArray(sandbox.zoom.includeUsers)).toBe(true);
    expect(production.zoom.includeUsers).toBeNull();
    expect(production.zoom.excludeUsers).toEqual([]);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets only the ENVIRONMENT text binding, and never in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox' });
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
  });

  it('declares a separate Custom Domain in each mode (#379)', () => {
    expect(domains(prodConfig)).toEqual(['zoom-phone.workers.bikesiliconvalley.org']);
    expect(domains(sandboxConfig)).toEqual(['zoom-phone.workers.sandbox.bikesiliconvalley.org']);
  });

  it('uses sandbox-suffixed queues that map back to production ones', () => {
    const prod = queueProducers(prodConfig).map((p) => p.queue);
    const sandboxProducers = queueProducers(sandboxConfig);
    expect(sandboxProducers.length).toBeGreaterThan(0);
    for (const producer of sandboxProducers) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prod).toContain(queueBaseName(producer.queue));
    }
  });

  it('has its own D1 database, FLAGS namespace and rate-limit namespace', () => {
    const db = (config: typeof prodConfig) => bindingsOfType(config, 'd1')[0]![1];
    expect(db(sandboxConfig).name).toBe('svbc-zoom-phone-sync-sandbox');
    expect(db(sandboxConfig).id).not.toBe(db(prodConfig).id);
    const flags = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;
    expect(flags(sandboxConfig)).toBeTruthy();
    expect(flags(sandboxConfig)).not.toBe(flags(prodConfig));
    const rl = (config: typeof prodConfig) => binding(config, 'REQUEST_RATE_LIMITER')?.namespace;
    expect(rl(sandboxConfig)).not.toBe(rl(prodConfig));
  });

  it('names the sandbox Worker svbc-zoom-phone-sync-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-zoom-phone-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-zoom-phone-sync');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
