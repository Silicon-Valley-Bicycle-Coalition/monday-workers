import { describe, it, expect } from 'vitest';
import production from './production.json';
import sandbox from './sandbox.json';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from '../test/jsonc';

// Guards the sandbox rule "inbound only, no outbound data" and the dry-run-only state of this
// Worker at the repo level, as bp-feedback-notify/config/split.test.ts does for its email.

// The live BP Request Form board. The sandbox must never read or write it.
const LIVE_BP_REQUEST_FORM = '18395469629';

type Json = Record<string, unknown>;
const wrangler = parseJsonc(wranglerText) as Json;
const sandboxEnv = (wrangler.env as Json).sandbox as Json;

describe('config split', () => {
  it('only the dry-run sender exists, in both environments', () => {
    expect(production.sender).toBe('dry-run');
    expect(sandbox.sender).toBe('dry-run');
  });

  it('production has no boards until the live check-in board exists', () => {
    expect(production.event).toBeNull();
    expect(production.checkIns).toBeNull();
  });

  it('the sandbox never points at the live BP Request Form', () => {
    expect(sandbox.event.boardId).not.toBe(LIVE_BP_REQUEST_FORM);
    expect(sandbox.checkIns.boardId).not.toBe(LIVE_BP_REQUEST_FORM);
  });

  it('the trigger label is never one the Worker writes, so its own write never re-fires it', () => {
    for (const c of [sandbox.event]) {
      expect(c.triggerLabel).not.toBe(c.sentLabel);
      expect(c.triggerLabel).not.toBe(c.failedLabel);
    }
  });

  it('a texted guest is skipped next time', () => {
    expect(sandbox.checkIns.skipLabels).toContain(sandbox.checkIns.textedLabel);
  });

  it('caps texts per event in both environments', () => {
    expect(production.maxTextsPerEvent).toBeGreaterThan(0);
    expect(sandbox.maxTextsPerEvent).toBeGreaterThan(0);
  });
});

describe('wrangler.jsonc', () => {
  const flagsId = (w: Json) => ((w.kv_namespaces as { binding: string; id: string }[] | undefined) ?? []).find((n) => n.binding === 'FLAGS')?.id;
  const db = (w: Json) => ((w.d1_databases as { binding: string; database_name: string }[] | undefined) ?? []).find((d) => d.binding === 'DB');

  it('sets ENVIRONMENT only under env.sandbox', () => {
    expect(sandboxEnv.vars).toEqual({ ENVIRONMENT: 'sandbox' });
    expect((wrangler.vars as Json | undefined)?.ENVIRONMENT).toBeUndefined();
  });

  it('binds FLAGS and DB to different resources per environment', () => {
    expect(flagsId(sandboxEnv)).not.toBe(flagsId(wrangler));
    expect(db(wrangler)?.database_name).toBe('svbc-bp-unclaimed-texts');
    expect(db(sandboxEnv)?.database_name).toBe('svbc-bp-unclaimed-texts-sandbox');
  });

  it('gives env.sandbox its own Custom Domain', () => {
    expect(wrangler.routes).toEqual([{ pattern: 'bp-unclaimed.workers.bikesiliconvalley.org', custom_domain: true }]);
    expect(sandboxEnv.routes).toEqual([{ pattern: 'bp-unclaimed.workers.sandbox.bikesiliconvalley.org', custom_domain: true }]);
  });
});
