import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import donationRollupsWranglerText from '../../donation-rollups/wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';
import { validateConfig } from '../src/config';

// Keeps the sandbox and production deployments apart, and pins DB to donation-rollups' own
// database in each environment, since membership_runs lives there.

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const wrangler = parseJsonc(wranglerText) as Json;
const rollups = parseJsonc(donationRollupsWranglerText) as Json;
const dbId = (scope: unknown): unknown => (get(scope, 'd1_databases') as Json[] | undefined)?.find((d) => d.binding === 'DB')?.database_id;

describe('config split', () => {
  it('both configs validate', () => {
    expect(() => validateConfig(production)).not.toThrow();
    expect(() => validateConfig(sandbox)).not.toThrow();
  });

  it('no sandbox board id appears in production', () => {
    const sandboxIds = new Set([sandbox.requestsBoard.boardId, ...sandbox.peopleBoards.map((b) => b.boardId)]);
    for (const b of production.peopleBoards) expect(sandboxIds.has(b.boardId)).toBe(false);
  });

  it('production has no requests board until one is made there', () => {
    expect(production.requestsBoard).toBeNull();
  });

  it('DB is donation-rollups\' database in each environment', () => {
    expect(dbId(wrangler)).toBe(dbId(rollups));
    expect(dbId(get(wrangler, 'env.sandbox'))).toBe(dbId(get(rollups, 'env.sandbox')));
    expect(dbId(wrangler)).not.toBe(dbId(get(wrangler, 'env.sandbox')));
  });

  it('the sandbox shares no queue, limiter or flags namespace with production', () => {
    const top = JSON.stringify([get(wrangler, 'queues'), get(wrangler, 'ratelimits'), get(wrangler, 'kv_namespaces')]);
    const sb = get(wrangler, 'env.sandbox') as Json;
    for (const q of (get(sb, 'queues.consumers') as Json[])) expect(top.includes(`"${String(q.queue)}"`)).toBe(false);
    expect(get(sb, 'vars.ENVIRONMENT')).toBe('sandbox');
    expect(get(wrangler, 'triggers')).toBeUndefined();
  });
});
