import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CONFIG_FILE,
  bindingsOfType,
  configDirs,
  configLabel,
  configModes,
  loadAllConfigs,
  loadBuildConfig,
  loadConfig,
  triggersOfType,
} from './cloudflare-config.mjs';
import * as shim from './cf-config-shim.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const file = (dir) => join(root, dir, CONFIG_FILE);

describe('configModes', () => {
  it('reads the case labels, leaving out Vitest\'s "test"', () => {
    assert.deepEqual(configModes(file('funraise-sync')), ['production', 'sandbox']);
    assert.deepEqual(configModes(file('member-portal')), ['production', 'sandbox', 'writer', 'writer-sandbox', 'local']);
    assert.deepEqual(configModes(file('svbc-bike-lanes')), ['production']);
  });
});

describe('configLabel', () => {
  it('names the mode only when it is not production', () => {
    assert.equal(configLabel('a', 'production'), 'a/cloudflare.config.ts');
    assert.equal(configLabel('a', 'writer'), 'a/cloudflare.config.ts --mode writer');
  });
});

describe('loadConfig on real configs', () => {
  it('evaluates production for undefined and "production" alike, and sandbox separately', async () => {
    const prod = await loadConfig(file('funraise-sync'));
    assert.deepEqual(await loadConfig(file('funraise-sync'), 'production'), prod);
    const sandbox = await loadConfig(file('funraise-sync'), 'sandbox');
    assert.equal(prod.worker.name, 'svbc-funraise-sync');
    assert.equal(sandbox.worker.name, 'svbc-funraise-sync-sandbox');
    assert.match(prod.accountId, /^[0-9a-f]{32}$/);
  });
  it('builds bindings and triggers as { type, ...options }', async () => {
    const prod = await loadConfig(file('funraise-sync'));
    const [[name, d1]] = bindingsOfType(prod, 'd1');
    assert.equal(name, 'DB');
    assert.deepEqual(Object.keys(d1).sort(), ['id', 'name', 'type']);
    assert.deepEqual(bindingsOfType(prod, 'worker').find(([n]) => n === 'MONDAY_AUTH')[1], { type: 'worker', worker: 'svbc-monday-auth', exportName: 'SyncToken' });
    const [[, rl]] = bindingsOfType(prod, 'rate-limit');
    assert.equal(typeof rl.namespace, 'string');
    assert.deepEqual(triggersOfType(prod, 'scheduled').map((t) => t.schedule), ['0 * * * *', '0 9 * * *']);
    assert.ok(triggersOfType(prod, 'queue').every((t) => typeof t.name === 'string'));
    const sandbox = await loadConfig(file('funraise-sync'), 'sandbox');
    assert.deepEqual(bindingsOfType(sandbox, 'text').find(([n]) => n === 'ENVIRONMENT')[1], { type: 'text', value: 'sandbox' });
    assert.deepEqual(triggersOfType(sandbox, 'scheduled'), []);
  });
  it('throws for a mode the config does not define', async () => {
    await assert.rejects(loadConfig(file('funraise-sync'), 'sandox'), /no mode "sandox"/);
  });
  it('loads a TypeScript config, and its wrangler.config.ts, whose package.json has no "type": "module"', async () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'cfg-')), 'typeless');
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), '{ "name": "typeless" }\n');
    writeFileSync(join(dir, CONFIG_FILE), 'import { defineConfig, bindings } from "cf/config";\nconst name: string = "typeless";\nexport default defineConfig(() => ({ worker: { name, env: { FLAGS: bindings.kv({ id: "k" }) } } }));\n');
    writeFileSync(join(dir, 'wrangler.config.ts'), 'import { defineWranglerConfig } from "wrangler/experimental-config";\nconst dir: string = "./public";\nexport default defineWranglerConfig({ assetsDirectory: dir });\n');
    const config = await loadConfig(join(dir, CONFIG_FILE));
    assert.equal(config.worker.name, 'typeless');
    assert.deepEqual(config.worker.env.FLAGS, { type: 'kv', id: 'k' });
    assert.deepEqual(await loadBuildConfig(dir), { assetsDirectory: './public' });
  });
});

describe('loadAllConfigs', () => {
  it('loads every mode of every Worker, each with a name and an env object', async () => {
    const all = await loadAllConfigs(root);
    assert.deepEqual(Object.keys(all), configDirs(root));
    assert.ok(Object.keys(all).length >= 20);
    for (const [dir, modes] of Object.entries(all)) {
      assert.deepEqual(Object.keys(modes), configModes(file(dir)), dir);
      for (const [mode, config] of Object.entries(modes)) {
        const where = configLabel(dir, mode);
        assert.equal(typeof config.worker?.name, 'string', where);
        // An assets-only Worker (svbc-bike-lanes) has no entrypoint.
        assert.ok(typeof config.worker.entrypoint === 'string' || config.worker.assets, where);
        for (const [name, binding] of Object.entries(config.worker.env ?? {})) assert.equal(typeof binding.type, 'string', `${where} ${name}`);
        for (const trigger of config.worker.triggers ?? []) assert.equal(typeof trigger.type, 'string', where);
      }
    }
  });
  it('names the file and mode when a config throws', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-'));
    const bad = join(dir, 'w');
    mkdirSync(bad);
    writeFileSync(join(bad, CONFIG_FILE), 'import { defineConfig } from "cf/config";\nexport default defineConfig((ctx) => {\n  switch (ctx.mode) {\n    case undefined:\n    case "production":\n      throw new Error("boom");\n  }\n});\n');
    await assert.rejects(loadAllConfigs(dir), /w\/cloudflare\.config\.ts: boom/);
  });
});

describe('cf-config-shim', () => {
  it('tags options with the kebab-case builder name, and text/json with a value', () => {
    assert.deepEqual(shim.bindings.kv({ id: 'x' }), { type: 'kv', id: 'x' });
    assert.deepEqual(shim.bindings.rateLimit({ namespace: '1' }), { type: 'rate-limit', namespace: '1' });
    assert.deepEqual(shim.bindings.analyticsEngineDataset({ name: 'd' }), { type: 'analytics-engine-dataset', name: 'd' });
    assert.deepEqual(shim.bindings.text('v'), { type: 'text', value: 'v' });
    assert.deepEqual(shim.bindings.json({ a: 1 }), { type: 'json', value: { a: 1 } });
    assert.deepEqual(shim.bindings.assets(), { type: 'assets' });
    assert.deepEqual(shim.triggers.scheduled({ schedule: '* * * * *' }), { type: 'scheduled', schedule: '* * * * *' });
  });
});

// The shim stands in for the real `cf/config` so repo checks need no install. Where a Worker has
// `cf` installed, every config is evaluated a second time with the real package, in a child
// process (the loader's resolve hook is process-wide), and the two results must be identical.
const REAL_CF = join(root, 'funraise-sync', 'node_modules', 'cf', 'package.json');

const CHILD = `
import { registerHooks } from 'node:module';
const [loader, realConfig, rootDir] = process.argv.slice(1);
const { loadAllConfigs } = await import(loader);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cf/config') return { url: realConfig, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
process.stdout.write(JSON.stringify(await loadAllConfigs(rootDir)));
`;

describe('the shim against the real cf/config', () => {
  it('produces the same config objects as the real builders, for every mode of every Worker', async (t) => {
    if (!existsSync(REAL_CF)) {
      t.skip('funraise-sync/node_modules/cf is not installed (run pnpm install in funraise-sync to compare the shim with the real cf/config)');
      return;
    }
    const pkg = JSON.parse(readFileSync(REAL_CF, 'utf8'));
    // The real path, so its own `@cloudflare/config` import resolves inside pnpm's store.
    const realConfig = pathToFileURL(realpathSync(join(dirname(REAL_CF), pkg.exports['./config'].import))).href;
    const loader = new URL('./cloudflare-config.mjs', import.meta.url).href;
    const real = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', CHILD, loader, realConfig, root], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }),
    );
    const viaShim = JSON.parse(JSON.stringify(await loadAllConfigs(root)));
    // The builders the repo's configs call, so a mismatch names the one that drifted.
    const used = new Set();
    for (const dir of Object.keys(viaShim)) {
      for (const match of readFileSync(file(dir), 'utf8').matchAll(/\b(bindings|triggers|exports)\.(\w+)\(/g)) used.add(`${match[1]}.${match[2]}`);
    }
    assert.ok(used.size > 0);
    for (const builder of used) {
      const [group, name] = builder.split('.');
      const realGroup = (await import(realConfig))[group];
      assert.equal(typeof realGroup?.[name], 'function', `${builder} is not a builder in the real cf/config`);
    }
    assert.deepEqual(Object.keys(viaShim), Object.keys(real));
    for (const dir of Object.keys(real)) {
      for (const mode of Object.keys(real[dir])) {
        assert.deepEqual(viaShim[dir][mode], real[dir][mode], `${configLabel(dir, mode)} differs between the shim and cf/config (builders used: ${[...used].sort().join(', ')})`);
      }
    }
  });
});
