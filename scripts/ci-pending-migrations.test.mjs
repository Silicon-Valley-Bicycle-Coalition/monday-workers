import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appliedNames, applyCommand, check, migrationTargets, modeArgs, modeOption, pending } from './ci-pending-migrations.mjs';

const ok = (names) => JSON.stringify([{ results: names.map((name) => ({ name })), success: true, meta: {} }]);

const PROD_ID = '11111111-2222-4333-8444-555555555555';
const SBX_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';

// A Worker directory whose cloudflare.config.ts has a production and a sandbox mode, each with the
// D1 binding `d1` (a JS expression, or null for none).
function worker({ prodD1 = `bindings.d1({ name: "svbc-x", id: "${PROD_ID}" })`, sbxD1 = `bindings.d1({ name: "svbc-x-sandbox", id: "${SBX_ID}" })`, files = ['0001_init.sql', '0002_more.sql'], dir = 'migrations' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'pending-'));
  const env = (d1) => (d1 ? `{ DB: ${d1}, OTHER: bindings.kv({ id: "k" }) }` : '{}');
  writeFileSync(join(cwd, 'cloudflare.config.ts'), `import { bindings, defineConfig } from "cf/config";
export default defineConfig((ctx) => {
  switch (ctx.mode) {
    case undefined:
    case "production":
    case "test":
      return { accountId: "a", worker: { name: "svbc-x", env: ${env(prodD1)} } };
    case "sandbox":
      return { accountId: "a", worker: { name: "svbc-x-sandbox", env: ${env(sbxD1)} } };
    default:
      throw new Error(\`no mode "\${ctx.mode}"\`);
  }
});
`);
  if (dir) {
    mkdirSync(join(cwd, dir));
    for (const f of files) writeFileSync(join(cwd, dir, f), '');
  }
  return cwd;
}

describe('migrationTargets', () => {
  it('reads each D1 binding with cf\'s default directory and table', () => {
    const config = { worker: { name: 'w', env: { DB: { type: 'd1', name: 'n', id: 'i' }, K: { type: 'kv', id: 'k' } } } };
    assert.deepEqual(migrationTargets(config), [{ binding: 'DB', name: 'n', id: 'i', dir: 'migrations', table: 'd1_migrations' }]);
  });
  it('is empty with no D1', () => {
    assert.deepEqual(migrationTargets({ worker: { name: 'w' } }), []);
  });
});

describe('pending / appliedNames', () => {
  it('lists local files the remote has not applied, sorted', () => {
    assert.deepEqual(pending(['0003_c.sql', '0001_a.sql', '0002_b.sql'], ['0001_a.sql']), ['0002_b.sql', '0003_c.sql']);
  });
  it('reads names from cf d1 query output, bare or in an envelope', () => {
    assert.deepEqual(appliedNames(ok(['0001_a.sql'])), ['0001_a.sql']);
    assert.deepEqual(appliedNames(JSON.stringify({ success: true, result: JSON.parse(ok(['0001_a.sql'])) })), ['0001_a.sql']);
  });
  it('throws on a failed query', () => {
    assert.throws(() => appliedNames(JSON.stringify([{ success: false }])));
  });
});

describe('modes', () => {
  it('passes --mode to cf except for production', () => {
    assert.deepEqual(modeArgs('production'), []);
    assert.deepEqual(modeArgs('writer'), ['--mode', 'writer']);
  });
  it('reads --mode, with none or an empty value as production', () => {
    assert.equal(modeOption([]), 'production');
    assert.equal(modeOption(['--mode', '']), 'production');
    assert.equal(modeOption(['--mode', 'writer']), 'writer');
  });
  it('names the apply command for the mode', () => {
    assert.equal(applyCommand('production'), 'pnpm exec cf d1 migrations apply <database id>');
    assert.equal(applyCommand('writer'), 'pnpm exec cf d1 migrations apply <database id> --mode writer');
  });
});

describe('check', () => {
  it('passes when every file is applied, querying the production database read-only', async () => {
    const calls = [];
    const cwd = worker();
    const r = await check({ cwd, exec: (a) => (calls.push(a), ok(['0001_init.sql', '0002_more.sql'])) });
    assert.deepEqual(r.problems, []);
    assert.deepEqual(calls, [['d1', 'query', PROD_ID, '--sql', 'SELECT name FROM d1_migrations']]);
  });
  it('queries the mode\'s own database, with --mode', async () => {
    const calls = [];
    const r = await check({ cwd: worker(), mode: 'sandbox', exec: (a) => (calls.push(a), ok(['0001_init.sql', '0002_more.sql'])) });
    assert.deepEqual(r.problems, []);
    assert.deepEqual(calls, [['d1', 'query', SBX_ID, '--sql', 'SELECT name FROM d1_migrations', '--mode', 'sandbox']]);
  });
  it('reports each pending file', async () => {
    const r = await check({ cwd: worker(), exec: () => ok(['0001_init.sql']) });
    assert.deepEqual(r.problems, ['svbc-x: migrations/0002_more.sql is not applied']);
  });
  it('fails closed when the table cannot be read', async () => {
    const r = await check({ cwd: worker(), exec: () => { throw new Error('no such table: d1_migrations\nmore'); } });
    assert.deepEqual(r.problems, ["svbc-x: couldn't read d1_migrations (no such table: d1_migrations)"]);
  });
  it('skips a database with no migrations directory without querying it', async () => {
    const r = await check({ cwd: worker({ dir: null }), exec: () => assert.fail('queried') });
    assert.deepEqual(r.problems, []);
  });
  it('skips a Worker with no D1', async () => {
    assert.deepEqual((await check({ cwd: worker({ prodD1: null }), exec: () => assert.fail('queried') })).problems, []);
  });
  it('refuses a database id that is not a UUID (a placeholder) without querying', async () => {
    const r = await check({ cwd: worker({ prodD1: 'bindings.d1({ name: "svbc-x", id: "REPLACE_WITH_D1_ID" })' }), exec: () => assert.fail('queried') });
    assert.deepEqual(r.problems, ['svbc-x: database id "REPLACE_WITH_D1_ID" isn\'t a D1 database id']);
  });
  it('refuses a mode the config does not define, and a directory with no config', async () => {
    assert.match((await check({ cwd: worker(), mode: 'writer', exec: () => assert.fail('queried') })).problems[0], /has no mode "writer" \(it has production, sandbox\)/);
    assert.match((await check({ cwd: mkdtempSync(join(tmpdir(), 'pending-')), exec: () => assert.fail('queried') })).problems[0], /no cloudflare\.config\.ts/);
  });
});
