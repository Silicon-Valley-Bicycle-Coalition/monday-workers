import { describe, it, expect } from 'vitest';
import production from './backup.json';
import sandbox from './backup.sandbox.json';
import { binding, bindingsOfType, configFor, crons, domains, textBindings } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the "inbound only, no outbound data" rule for this Worker's sinks (the Drive folder in
// config; the Slack webhook is a per-environment secret) and keeps the two deployments apart.
// See the design doc docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §3 and §5.

type Json = Record<string, unknown>;

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('config split: the Drive sink', () => {
  it('the sandbox folder is never the production folder', () => {
    expect(typeof sandbox.destinationParentFolderId).toBe('string');
    expect(sandbox.destinationParentFolderId).not.toBe('');
    expect(sandbox.destinationParentFolderId).not.toBe(production.destinationParentFolderId);
  });

  it('neither config ships a placeholder folder id', () => {
    // Both Workers deploy from main on a nightly cron; a placeholder id fails every run with a
    // Drive 404 (the sandbox shipped one until 2026-11-16).
    expect(sandbox.destinationParentFolderId).not.toMatch(/^REPLACE_WITH_/);
    expect(production.destinationParentFolderId).not.toMatch(/^REPLACE_WITH_/);
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('the sandbox config scopes to the CRM Sandbox v4 workspace only; production names none', () => {
    // The real guard: the integration user can read Main boards in every open workspace (GL#18), so
    // without this filter a sandbox run would copy production boards into the sandbox folder.
    expect((sandbox as Json).workspaceIds).toEqual(['18210301']);
    expect((production as Json).workspaceIds).toBeUndefined();
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets only the ENVIRONMENT text binding, and never in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox' });
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
  });

  it('stays cron-only with no public surface, like production', () => {
    expect(sandboxConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.previewUrls).toBe(false);
    expect(domains(sandboxConfig)).toEqual([]);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-monday-backup-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('names the sandbox Worker svbc-monday-backup-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-monday-backup-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-monday-backup');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
