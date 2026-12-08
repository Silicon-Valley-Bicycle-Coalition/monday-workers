import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';
import { validateConfig } from '../src/config';

// Guards the "inbound only, no outbound data" rule — same intent as member-portal/config/split.test.ts.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

type Json = Record<string, unknown>;
const wrangler = parseJsonc(wranglerText) as Json;
const sandboxEnv = (wrangler.env as Json).sandbox as Json;
const first = (scope: Json, key: string) => (scope[key] as Json[])[0]!;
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

describe('wrangler.jsonc env.sandbox', () => {
  it('has its own D1 database_name, R2 bucket_name, rate-limit namespace and route', () => {
    expect(first(sandboxEnv, 'd1_databases').database_name).not.toBe(first(wrangler, 'd1_databases').database_name);
    expect(first(sandboxEnv, 'r2_buckets').bucket_name).not.toBe(first(wrangler, 'r2_buckets').bucket_name);
    expect(first(sandboxEnv, 'ratelimits').namespace_id).not.toBe(first(wrangler, 'ratelimits').namespace_id);
    expect(first(sandboxEnv, 'routes').pattern).not.toBe(first(wrangler, 'routes').pattern);
  });

  it('uses the agreed names, bindings and namespaces', () => {
    expect(wrangler.name).toBe('svbc-email-signature');
    expect(sandboxEnv.name).toBeUndefined(); // derives svbc-email-signature-sandbox
    expect(first(wrangler, 'd1_databases')).toMatchObject({ binding: 'DB', database_name: 'svbc-email-signature', migrations_dir: 'migrations' });
    expect(first(sandboxEnv, 'd1_databases')).toMatchObject({ binding: 'DB', database_name: 'svbc-email-signature-sandbox', migrations_dir: 'migrations' });
    expect(first(wrangler, 'r2_buckets')).toEqual({ binding: 'IMAGES', bucket_name: 'svbc-email-images' });
    expect(first(sandboxEnv, 'r2_buckets')).toEqual({ binding: 'IMAGES', bucket_name: 'svbc-email-images-sandbox' });
    expect(first(wrangler, 'ratelimits')).toMatchObject({ name: 'REQUEST_RATE_LIMITER', namespace_id: '2109', simple: { limit: 120, period: 60 } });
    expect(first(sandboxEnv, 'ratelimits')).toMatchObject({ name: 'REQUEST_RATE_LIMITER', namespace_id: '2110', simple: { limit: 120, period: 60 } });
    expect(first(wrangler, 'routes').pattern).toBe('signature.bikesiliconvalley.org');
    expect(first(sandboxEnv, 'routes').pattern).toBe('signature.sandbox.bikesiliconvalley.org');
    expect((sandboxEnv.vars as Json).ENVIRONMENT).toBe('sandbox');
  });

  it('shares no real D1 id (the placeholder is allowed until the databases exist)', () => {
    const prod = first(wrangler, 'd1_databases').database_id;
    const sb = first(sandboxEnv, 'd1_databases').database_id;
    expect(prod === PLACEHOLDER_ID || sb === PLACEHOLDER_ID || prod !== sb).toBe(true);
  });

  it('never enables workers.dev or preview URLs, in either environment', () => {
    for (const scope of [wrangler, sandboxEnv]) {
      expect(scope.workers_dev).toBe(false);
      expect(scope.preview_urls).toBe(false);
    }
  });

  it('assets run the Worker first in both environments', () => {
    expect((wrangler.assets as Json).run_worker_first).toBe(true);
    expect((sandboxEnv.assets as Json).run_worker_first).toBe(true);
  });

  it('no ACCESS_DEV_BYPASS var is ever deployed', () => {
    expect(JSON.stringify(wrangler)).not.toContain('ACCESS_DEV_BYPASS');
  });
});
