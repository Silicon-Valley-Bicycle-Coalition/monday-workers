import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_SCOPE, checkIds, findDrift, flagsIdIn, flagsIds, modePairs } from './check-worker-flags.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const kv = (id) => ({ type: 'kv', id });
const config = (env) => ({ worker: { name: 'w', env } });

describe('findDrift', () => {
  it('lists the copies that differ from the canonical text', () => {
    assert.deepEqual(findDrift('a', { 'x/flags.ts': 'a', 'y/flags.ts': 'b', 'z/flags.ts': 'a\n' }), ['y/flags.ts', 'z/flags.ts']);
  });
  it('is empty when every copy matches', () => {
    assert.deepEqual(findDrift('a', { 'x/flags.ts': 'a' }), []);
  });
});

describe('flagsIdIn', () => {
  it('reads the FLAGS kv binding and ignores the others', () => {
    assert.equal(flagsIdIn(config({ OTHER: kv('zzz'), FLAGS: kv('prod-id') })), 'prod-id');
  });
  it('reports null for a missing binding or a FLAGS of another type', () => {
    assert.equal(flagsIdIn(config({})), null);
    assert.equal(flagsIdIn({ worker: { name: 'w' } }), null);
    assert.equal(flagsIdIn(config({ FLAGS: { type: 'text', value: 'x' } })), null);
  });
});

describe('modePairs', () => {
  it('pairs production with sandbox, and X with X-sandbox', () => {
    assert.deepEqual(modePairs(['production', 'sandbox', 'writer', 'writer-sandbox', 'local']), [
      { production: 'production', sandbox: 'sandbox' },
      { production: 'writer', sandbox: 'writer-sandbox' },
    ]);
  });
  it('always has the production pair, even with no sandbox mode', () => {
    assert.deepEqual(modePairs(['production']), [{ production: 'production', sandbox: 'sandbox' }]);
  });
});

describe('flagsIds', () => {
  const worker = (source) => {
    const dir = mkdtempSync(join(tmpdir(), 'flags-'));
    mkdirSync(join(dir, 'w'));
    writeFileSync(join(dir, 'w', 'cloudflare.config.ts'), source);
    return dir;
  };
  it('reads each mode of a pair, and null for a mode the config lacks', async () => {
    const dir = worker(`import { bindings, defineConfig } from "cf/config";
export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case undefined:
    case "production":
      return { worker: { name: "w", env: { FLAGS: bindings.kv({ id: "p" }) } } };
  }
  throw new Error("no mode");
});
`);
    assert.deepEqual(await flagsIds('w', dir), [{ worker: 'w/cloudflare.config.ts', production: 'p', sandbox: null }]);
  });
  it('reads a Worker with no cloudflare.config.ts as unbound', async () => {
    assert.deepEqual(await flagsIds('missing', mkdtempSync(join(tmpdir(), 'flags-'))), [{ worker: 'missing/cloudflare.config.ts', production: null, sandbox: null }]);
  });
  it('reads member-portal and its writer from the real config', async () => {
    const found = await flagsIds('member-portal', root);
    assert.deepEqual(found.map((f) => f.worker), ['member-portal/cloudflare.config.ts', 'member-portal/cloudflare.config.ts --mode writer']);
    for (const f of found) assert.ok(f.production && f.sandbox && f.production !== f.sandbox, f.worker);
    assert.deepEqual(checkIds(found), []);
  });
});

describe('checkIds', () => {
  it('reports workers whose ids differ from the first that has any', () => {
    const list = [
      { worker: 'a', production: 'p', sandbox: 's' },
      { worker: 'b', production: 'p', sandbox: 's' },
      { worker: 'c', production: 'p2', sandbox: 's' },
      { worker: 'd', production: 'p', sandbox: 's2' },
    ];
    assert.deepEqual(checkIds(list), ['c', 'd']);
  });
  it('ignores workers with no binding yet', () => {
    assert.deepEqual(checkIds([{ worker: 'a', production: 'p', sandbox: 's' }, { worker: 'b', production: null, sandbox: null }]), []);
  });
  it('flags a writer pair whose FLAGS ids differ', () => {
    const list = [
      { worker: 'member-portal/cloudflare.config.ts', production: 'p', sandbox: 's' },
      { worker: 'member-portal/cloudflare.config.ts --mode writer', production: 'p', sandbox: 'other' },
    ];
    assert.deepEqual(checkIds(list), ['member-portal/cloudflare.config.ts --mode writer']);
  });
});

it('IN_SCOPE names the seventeen Workers', () => {
  assert.equal(IN_SCOPE.length, 17);
  assert.ok(IN_SCOPE.includes('impact-attribution'));
  assert.ok(IN_SCOPE.includes('report-digests'));
  assert.ok(IN_SCOPE.includes('member-portal'));
});

it('every in-scope Worker binds the same FLAGS ids in the real repo', async () => {
  const ids = [];
  for (const worker of IN_SCOPE) ids.push(...(await flagsIds(worker, root)));
  assert.ok(ids.every((f) => f.production !== null && f.sandbox !== null), JSON.stringify(ids.filter((f) => !f.production || !f.sandbox)));
  assert.deepEqual(checkIds(ids), []);
});
