import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';
import { validateConfig } from '../src/config';

// Guards the sandbox split at the repo level — same intent as member-map/config/split.test.ts.
// See docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const wrangler = parseJsonc(wranglerText) as Json;
const sandboxEnv = get(wrangler, 'env.sandbox') as Json;
const first = (scope: Json, key: string) => (scope[key] as Json[])[0]!;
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

describe('wrangler.jsonc env.sandbox', () => {
  it('has its own KV namespace, rate-limit namespace and route, no cron, and the same limits', () => {
    expect(first(sandboxEnv, 'kv_namespaces').id).not.toBe(first(wrangler, 'kv_namespaces').id);
    expect(first(sandboxEnv, 'ratelimits').namespace_id).not.toBe(first(wrangler, 'ratelimits').namespace_id);
    expect(first(sandboxEnv, 'routes').pattern).not.toBe(first(wrangler, 'routes').pattern);
    expect((sandboxEnv.triggers as Json).crons).toEqual([]);
    expect(sandboxEnv.limits).toEqual(wrangler.limits);
  });

  it('derives its own name', () => {
    expect(sandboxEnv.name).toBeUndefined();
    expect(wrangler.name).toBe('svbc-dashboard-feed');
  });

  it('workers_dev is false in both environments', () => {
    expect(wrangler.workers_dev).toBe(false);
    expect(sandboxEnv.workers_dev).toBe(false);
  });

  it('no FEED_TOKEN var is ever deployed (it is a secret)', () => {
    expect(JSON.stringify(wrangler)).not.toContain('FEED_TOKEN');
  });

  it('production MONDAY_AUTH binds ReadOnlyToken on svbc-monday-auth; sandbox on svbc-monday-auth-sandbox', () => {
    expect(first(wrangler, 'services')).toEqual({ binding: 'MONDAY_AUTH', service: 'svbc-monday-auth', entrypoint: 'ReadOnlyToken' });
    expect(first(sandboxEnv, 'services')).toEqual({ binding: 'MONDAY_AUTH', service: 'svbc-monday-auth-sandbox', entrypoint: 'ReadOnlyToken' });
  });
});
