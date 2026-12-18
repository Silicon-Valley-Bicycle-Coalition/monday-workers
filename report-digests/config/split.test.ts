import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, configFor, crons, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the "inbound only, no outbound data" rule at the repo level — same intent as
// member-portal/config/split.test.ts, scaled to this Worker's smaller config. See
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const SINK = 'sandbox@bikesiliconvalley.org';

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');
const isPlaceholder = (id: unknown) => id === 0;

describe('config split', () => {
  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('the sandbox boards are the CRM Sandbox v3 ones', () => {
    expect(sandbox.boards).toEqual({ donations: 18437342657, people: 18437342592 });
  });

  it('production shares no board with the sandbox, or is still a placeholder', () => {
    const sandboxIds = new Set(Object.values(sandbox.boards));
    for (const id of Object.values(production.boards)) expect(isPlaceholder(id) || !sandboxIds.has(id), String(id)).toBe(true);
  });

  // GL#70: digests carry donor data (names, gift amounts, giving), and production's EMAIL binding has no
  // platform allowlist, so this list is the only thing between a Monday guest and that data.
  it('production emails digests only to the staff domain', () => {
    expect(production.recipientDomains).toEqual(['bikesiliconvalley.org']);
  });

  it('fromName differs between production and sandbox', () => {
    expect(production.fromName).not.toBe(sandbox.fromName);
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('locks the EMAIL binding to the sink, and the code-layer sink text binding matches', () => {
    expect(binding(sandboxConfig, 'EMAIL')).toEqual({ type: 'send-email', allowedDestinationAddresses: [SINK] });
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox', SANDBOX_EMAIL_SINK: SINK });
    expect(binding(prodConfig, 'EMAIL')).toEqual({ type: 'send-email' });
    expect(binding(prodConfig, 'SANDBOX_EMAIL_SINK')).toBeUndefined();
  });

  it('has its own rate-limit namespace, no cron, and the same CPU cap and Issues setting as production', () => {
    const prodLimiter = binding(prodConfig, 'REQUEST_RATE_LIMITER')!;
    const sbLimiter = binding(sandboxConfig, 'REQUEST_RATE_LIMITER')!;
    expect(sbLimiter.type).toBe('rate-limit');
    expect(sbLimiter.namespace).not.toBe(prodLimiter.namespace);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
    expect(crons(prodConfig).length).toBeGreaterThan(0);
    expect(sandboxConfig.worker.limits).toEqual(prodConfig.worker.limits);
    expect(get(sandboxConfig.worker, 'observability.issues.enabled')).toBe(true);
    expect(get(prodConfig.worker, 'observability.issues.enabled')).toBe(true);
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

  it('names the sandbox Worker svbc-report-digests-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-report-digests-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-report-digests');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
