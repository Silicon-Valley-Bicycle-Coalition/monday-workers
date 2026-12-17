import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, configFor, domains } from '../test/cloudflareConfig';
import { validateConfig } from '../src/config';

// Guards the "inbound only" sandbox rule at the repo level, as member-map/config/split.test.ts does.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

const prod = configFor('production');
const sandboxMode = configFor('sandbox');
const boardIds = (c: typeof production) => [c.events.boardId, c.registrations.boardId, c.tracker.boardId];

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('shares no board id between environments', () => {
    const sb = new Set(boardIds(sandbox));
    for (const id of boardIds(production)) expect(sb.has(id), String(id)).toBe(false);
  });

  it('production boards match eventbrite-sync’s', () => {
    expect(boardIds(production)).toEqual([18437909790, 18437909792, 18433254640]);
  });
});

describe('cloudflare.config.ts', () => {
  it('sandbox has its own custom domain and rate-limit namespace, and its own name', () => {
    expect(domains(sandboxMode)).not.toEqual(domains(prod));
    expect(binding(sandboxMode, 'REQUEST_RATE_LIMITER')?.namespace).not.toBe(binding(prod, 'REQUEST_RATE_LIMITER')?.namespace);
    expect(prod.worker.name).toBe('svbc-attendance-report');
    expect(sandboxMode.worker.name).toBe('svbc-attendance-report-sandbox');
  });

  it('workers.dev is off and assets run the Worker first in both modes', () => {
    for (const config of [prod, sandboxMode]) {
      expect(config.worker.workersDev).toBe(false);
      expect((config.worker.assets as { runWorkerFirst?: boolean }).runWorkerFirst).toBe(true);
    }
  });

  it('no ACCESS_DEV_BYPASS binding is ever deployed', () => {
    for (const config of [prod, sandboxMode]) expect(JSON.stringify(config)).not.toContain('ACCESS_DEV_BYPASS');
  });

  it('binds ReadOnlyToken on each mode’s broker', () => {
    expect(binding(prod, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth', exportName: 'ReadOnlyToken' });
    expect(binding(sandboxMode, 'MONDAY_AUTH')).toEqual({ type: 'worker', worker: 'svbc-monday-auth-sandbox', exportName: 'ReadOnlyToken' });
  });

  it('an unknown mode throws', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});
