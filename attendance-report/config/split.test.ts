import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';
import { validateConfig } from '../src/config';

// Guards the "inbound only" sandbox rule at the repo level, as member-map/config/split.test.ts does.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);
const wrangler = parseJsonc(wranglerText) as Json;
const sandboxEnv = get(wrangler, 'env.sandbox') as Json;
const first = (scope: Json, key: string) => (scope[key] as Json[])[0]!;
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

describe('wrangler.jsonc', () => {
  it('sandbox has its own route and rate-limit namespace, and its own name', () => {
    expect(first(sandboxEnv, 'routes').pattern).not.toBe(first(wrangler, 'routes').pattern);
    expect(first(sandboxEnv, 'ratelimits').namespace_id).not.toBe(first(wrangler, 'ratelimits').namespace_id);
    expect(sandboxEnv.name).toBeUndefined();
    expect(wrangler.name).toBe('svbc-attendance-report');
  });

  it('workers_dev is off and assets run the Worker first in both environments', () => {
    for (const scope of [wrangler, sandboxEnv]) {
      expect(scope.workers_dev).toBe(false);
      expect((scope.assets as Json).run_worker_first).toBe(true);
    }
  });

  it('no ACCESS_DEV_BYPASS var is ever deployed', () => expect(JSON.stringify(wrangler)).not.toContain('ACCESS_DEV_BYPASS'));

  it('binds ReadOnlyToken on each environment’s broker', () => {
    expect(first(wrangler, 'services')).toEqual({ binding: 'MONDAY_AUTH', service: 'svbc-monday-auth', entrypoint: 'ReadOnlyToken' });
    expect(first(sandboxEnv, 'services')).toEqual({ binding: 'MONDAY_AUTH', service: 'svbc-monday-auth-sandbox', entrypoint: 'ReadOnlyToken' });
  });
});
