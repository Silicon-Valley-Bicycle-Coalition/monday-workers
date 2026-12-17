import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, configFor, domains, textBindings } from '../test/cloudflareConfig';

// Sandbox and production must never share a domain, a KV namespace or an Access application —
// same intent as member-map/config/split.test.ts. See
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md.

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

describe('cloudflare.config.ts sandbox mode', () => {
  it('has its own domain, KV namespace and rate-limit namespace', () => {
    expect(domains(sandboxConfig)).toHaveLength(1);
    expect(domains(prodConfig)).toHaveLength(1);
    expect(domains(sandboxConfig)[0]).not.toBe(domains(prodConfig)[0]);
    expect(binding(sandboxConfig, 'WATCHDOG_STATE')!.id).not.toBe(binding(prodConfig, 'WATCHDOG_STATE')!.id);
    expect(binding(sandboxConfig, 'REQUEST_RATE_LIMITER')!.namespace).not.toBe(
      binding(prodConfig, 'REQUEST_RATE_LIMITER')!.namespace,
    );
  });

  it('sets ENVIRONMENT=sandbox and no mode sets ACCESS_DEV_BYPASS', () => {
    expect(textBindings(sandboxConfig).ENVIRONMENT).toBe('sandbox');
    for (const config of [prodConfig, sandboxConfig, configFor('test')]) {
      expect(binding(config, 'ACCESS_DEV_BYPASS')).toBeUndefined();
    }
  });

  it('never serves workers.dev or preview URLs', () => {
    expect(prodConfig.worker.workersDev).toBe(false);
    expect(prodConfig.worker.previewUrls).toBe(false);
    expect(sandboxConfig.worker.workersDev).toBe(false);
    expect(sandboxConfig.worker.previewUrls).toBe(false);
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('config split', () => {
  it('production and sandbox use different Access applications once set', () => {
    if (production.access.aud !== '' || sandbox.access.aud !== '') {
      expect(production.access.aud).not.toBe(sandbox.access.aud);
    }
  });
});
