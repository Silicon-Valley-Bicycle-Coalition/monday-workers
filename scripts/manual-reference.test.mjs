import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadWorker, renderWorker, rosterDirs, summarizeEnv } from './manual-reference.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Every leaf of a summary must be a real value, never undefined.
function assertNoUndefined(value, path = 'summary') {
  assert.notEqual(value, undefined, `${path} is undefined`);
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) assertNoUndefined(v, `${path}.${k}`);
  }
}

const cfg = (worker) => ({ accountId: 'a', worker: { name: 'w', ...worker } });

describe('rosterDirs', () => {
  it('dedupes member-portal and keeps roster order', () => {
    assert.deepEqual(rosterDirs([{ dir: 'b' }, { dir: 'a' }, { dir: 'b', sandbox: { mode: 'writer-sandbox' } }]), ['b', 'a']);
  });
});

describe('summarizeEnv', () => {
  it('handles no triggers, custom domains and fetch-trigger routes', () => {
    const s = summarizeEnv(cfg({
      domains: ['b.example'],
      triggers: [{ type: 'fetch', pattern: 'c.example/x/*', zone: 'example' }],
    }));
    assert.deepEqual(s.crons, []);
    assert.deepEqual(s.routes, ['b.example (custom domain)', 'c.example/x/*']);
    assertNoUndefined(s);
  });

  it('reads queues, D1, services, rate limits and text bindings', () => {
    const s = summarizeEnv(cfg({
      limits: { cpuMs: 50 },
      triggers: [
        { type: 'scheduled', schedule: '0 * * * *' },
        { type: 'queue', name: 'q', maxRetries: 100, retryDelay: 60, deadLetterQueue: 'q-dlq' },
      ],
      env: {
        Q: { type: 'queue', name: 'q' },
        DB: { type: 'd1', name: 'db1', id: 'x' },
        MONDAY_AUTH: { type: 'worker', worker: 'svbc-monday-auth', exportName: 'SyncToken' },
        RL: { type: 'rate-limit', namespace: '2031', simple: { limit: 60, period: 60 } },
        ENVIRONMENT: { type: 'text', value: 'sandbox' },
        OTHER: { type: 'text', value: 'x' },
        SETTINGS: { type: 'json', value: { a: 1 } },
      },
    }));
    assert.equal(s.cpuMs, 50);
    assert.deepEqual(s.crons, ['0 * * * *']);
    assert.deepEqual(s.producers, [{ queue: 'q', binding: 'Q' }]);
    assert.equal(s.consumers[0].dlq, 'q-dlq');
    assert.equal(s.consumers[0].maxConcurrency, null);
    assert.deepEqual(s.d1, [{ binding: 'DB', name: 'db1' }]);
    assert.deepEqual(s.services[0], { binding: 'MONDAY_AUTH', service: 'svbc-monday-auth', entrypoint: 'SyncToken' });
    assert.deepEqual(s.rateLimits[0], { name: 'RL', namespaceId: '2031', limit: 60, period: 60 });
    assert.deepEqual(s.vars, ['ENVIRONMENT=sandbox', 'OTHER', 'SETTINGS']);
    assertNoUndefined(s);
  });
});

describe('summarizeEnv: analytics, assets and email', () => {
  it('lists Analytics Engine datasets, static assets (directory from wrangler.config.ts) and send-email', () => {
    const s = summarizeEnv(cfg({
      assets: { runWorkerFirst: true },
      env: {
        CALENDAR_ANALYTICS: { type: 'analytics-engine-dataset', name: 'svbc_calendars' },
        ASSETS: { type: 'assets' },
        EMAIL: { type: 'send-email', allowedDestinationAddresses: ['a@example.org'] },
      },
    }), { assetsDirectory: './public' });
    assert.deepEqual(s.analytics, [{ binding: 'CALENDAR_ANALYTICS', dataset: 'svbc_calendars' }]);
    assert.deepEqual(s.assets, { binding: 'ASSETS', directory: './public' });
    assert.deepEqual(s.sendEmail, [{ name: 'EMAIL', allowed: ['a@example.org'] }]);
    assertNoUndefined(s);
  });
  it('shows an assets-only Worker whose directory comes from the deploy command', () => {
    const s = summarizeEnv(cfg({ assets: { notFoundHandling: 'none' } }));
    assert.deepEqual(s.assets, { binding: null, directory: null });
    assert.equal(s.main, null);
  });
  it('renders every field used in the repo', () => {
    const md = renderWorker('x', [{ file: 'x/cloudflare.config.ts', production: summarizeEnv(cfg({
      env: { A: { type: 'analytics-engine-dataset', name: 'ds' }, ASSETS: { type: 'assets' } },
    }), { assetsDirectory: './public' }), sandbox: null }], false);
    assert.match(md, /Analytics Engine \| `A` → `ds`/);
    assert.match(md, /Static assets \| `\.\/public` \(binding `ASSETS`\)/);
  });
});

describe('renderWorker', () => {
  it('describes a CLI with no cloudflare.config.ts', () => {
    assert.match(renderWorker('geo-filter', [], false), /Local CLI, no cloudflare\.config\.ts/);
  });

  it('adds the write-switch key for in-scope Workers', () => {
    const md = renderWorker('x', [{ file: 'x/cloudflare.config.ts', production: summarizeEnv(cfg({})), sandbox: null }], true);
    assert.match(md, /`x:writes`/);
    assert.doesNotMatch(md, /undefined/);
  });

  it('names the modes of a pair other than production and sandbox', () => {
    const s = summarizeEnv(cfg({}));
    const md = renderWorker('x', [{ file: 'x/cloudflare.config.ts --mode writer', modes: { production: 'writer', sandbox: 'writer-sandbox' }, production: s, sandbox: s }], false);
    assert.match(md, /\| \| Production \(`--mode writer`\) \| Sandbox \(`--mode writer-sandbox`\) \|/);
  });
});

describe('real configs', () => {
  const roster = rosterDirs(JSON.parse(readFileSync(join(root, '.github/workers.json'), 'utf8')));

  it('loads and renders every roster Worker', async () => {
    for (const dir of roster) {
      const md = renderWorker(dir, await loadWorker(dir, root), false);
      assert.doesNotMatch(md, /undefined/, dir);
    }
  });

  it('shows funraise-sync queues and crons, and none in its sandbox', async () => {
    const [config] = await loadWorker('funraise-sync', root);
    assert.deepEqual(config.production.crons, ['0 * * * *', '0 9 * * *']);
    assert.deepEqual(config.sandbox.crons, []);
    const md = renderWorker('funraise-sync', [config], true);
    assert.match(md, /funraise-sync-writes-dlq/);
    assert.match(md, /0 \* \* \* \*/);
  });

  it('includes the member-portal writer pair but not the local preview', async () => {
    const configs = await loadWorker('member-portal', root);
    assert.deepEqual(configs.map((c) => c.file), ['member-portal/cloudflare.config.ts', 'member-portal/cloudflare.config.ts --mode writer']);
    assert.equal(configs[1].sandbox.name, 'svbc-member-portal-writer-sandbox');
    assert.ok(!configs.some((c) => c.production.name.endsWith('-local')));
  });

  it('reads the assets directory from wrangler.config.ts', async () => {
    const [config] = await loadWorker('member-map', root);
    assert.equal(config.production.assets.directory, './public');
  });
});
