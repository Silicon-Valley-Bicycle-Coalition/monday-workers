import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, configFor, domains, textBindings, type WorkerConfig } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the "inbound only, no outbound data" rule — same intent as member-portal/config/split.test.ts.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');
const db = (config: WorkerConfig) => binding(config, 'DB')!;
const images = (config: WorkerConfig) => binding(config, 'IMAGES')!;
const rateLimiter = (config: WorkerConfig) => binding(config, 'REQUEST_RATE_LIMITER')!;
// Until the operator creates the databases both carry this placeholder; once real, they must differ.
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('image base URLs differ, and only the sandbox serves images itself', () => {
    expect(sandbox.imageBaseUrl).not.toBe(production.imageBaseUrl);
    expect(production.serveImages).toBe(false);
    expect(sandbox.serveImages).toBe(true);
  });

  it('refuses a malformed config', () => {
    expect(() => validateConfig({ ...production, imageBaseUrl: 'http://x/' })).toThrow();
    expect(() => validateConfig({ ...production, access: { ...production.access, teamDomain: 'https://evil.example' } })).toThrow();
    expect(() => validateConfig({ ...production, access: { ...production.access, adminAud: 5 } })).toThrow();
  });

  it('refuses one audience for both the staff and admin Access apps, but allows both empty', () => {
    expect(() => validateConfig({ ...production, access: { ...production.access, staffAud: 'abc', adminAud: 'abc' } })).toThrow(/staffAud and access.adminAud must differ/);
    expect(() => validateConfig({ ...production, access: { ...production.access, staffAud: '', adminAud: '' } })).not.toThrow();
    expect(() => validateConfig({ ...production, access: { ...production.access, staffAud: 'abc', adminAud: 'def' } })).not.toThrow();
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('has its own D1 database name, R2 bucket name, rate-limit namespace and domain', () => {
    expect(db(sandboxConfig).name).not.toBe(db(prodConfig).name);
    expect(images(sandboxConfig).name).not.toBe(images(prodConfig).name);
    expect(rateLimiter(sandboxConfig).namespace).not.toBe(rateLimiter(prodConfig).namespace);
    expect(domains(sandboxConfig)[0]).not.toBe(domains(prodConfig)[0]);
  });

  it('uses the agreed names, bindings and namespaces', () => {
    expect(prodConfig.worker.name).toBe('svbc-email-signature');
    expect(sandboxConfig.worker.name).toBe('svbc-email-signature-sandbox');
    expect(db(prodConfig)).toMatchObject({ type: 'd1', name: 'svbc-email-signature' });
    expect(db(sandboxConfig)).toMatchObject({ type: 'd1', name: 'svbc-email-signature-sandbox' });
    expect(images(prodConfig)).toEqual({ type: 'r2', name: 'svbc-email-images' });
    expect(images(sandboxConfig)).toEqual({ type: 'r2', name: 'svbc-email-images-sandbox' });
    expect(rateLimiter(prodConfig)).toMatchObject({ type: 'rate-limit', namespace: '2109', simple: { limit: 120, period: 60 } });
    expect(rateLimiter(sandboxConfig)).toMatchObject({ type: 'rate-limit', namespace: '2110', simple: { limit: 120, period: 60 } });
    expect(domains(prodConfig)).toEqual(['signature.bikesiliconvalley.org']);
    expect(domains(sandboxConfig)).toEqual(['signature.sandbox.bikesiliconvalley.org']);
    expect(textBindings(sandboxConfig).ENVIRONMENT).toBe('sandbox');
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
  });

  it('shares no real D1 id (the placeholder is allowed until the databases exist)', () => {
    const prod = db(prodConfig).id;
    const sb = db(sandboxConfig).id;
    expect(prod === PLACEHOLDER_ID || sb === PLACEHOLDER_ID || prod !== sb).toBe(true);
  });

  it('never enables workers.dev or preview URLs, in either mode', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      expect(config.worker.workersDev).toBe(false);
      expect(config.worker.previewUrls).toBe(false);
    }
  });

  it('assets run the Worker first in both modes', () => {
    const assets = (config: WorkerConfig) => config.worker.assets as { runWorkerFirst?: unknown } | undefined;
    expect(assets(prodConfig)?.runWorkerFirst).toBe(true);
    expect(assets(sandboxConfig)?.runWorkerFirst).toBe(true);
  });

  it('no ACCESS_DEV_BYPASS binding is ever deployed', () => {
    expect(JSON.stringify(prodConfig)).not.toContain('ACCESS_DEV_BYPASS');
    expect(JSON.stringify(sandboxConfig)).not.toContain('ACCESS_DEV_BYPASS');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
