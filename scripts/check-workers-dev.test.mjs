import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkWorkersDev } from './check-workers-dev.mjs';
import { loadDeploys } from './check-preview-urls.mjs';
import { loadAllConfigs } from './lib/cloudflare-config.mjs';

const w = (workersDev, domains) => ({ worker: { name: 'w', ...(workersDev === undefined ? {} : { workersDev }), ...(domains ? { domains } : {}) } });

describe('checkWorkersDev', () => {
  it('passes when every mode turns workers.dev off', () => {
    assert.deepEqual(checkWorkersDev({ a: { production: w(false, ['a.example.org']), sandbox: w(false) } }), []);
  });
  it('flags a mode that turns workers.dev on', () => {
    assert.deepEqual(checkWorkersDev({ a: { production: w(false), sandbox: w(true, ['a.sandbox.example.org']) } }), [
      'a/cloudflare.config.ts --mode sandbox: turns workers.dev on; set worker.workersDev: false and use a bikesiliconvalley.org Custom Domain (#379)',
    ]);
  });
  it('flags a mode that leaves it unset, and says why when it has no Custom Domain', () => {
    const [noDomain, withDomain] = checkWorkersDev({ a: { production: w() }, b: { production: w(undefined, ['b.example.org']) } });
    assert.match(noDomain, /^a\/cloudflare\.config\.ts: leaves workers\.dev to the default, which is on for a Worker with no Custom Domain;/);
    assert.match(withDomain, /^b\/cloudflare\.config\.ts: leaves workers\.dev to the default;/);
  });
  it('skips a LOCAL_ONLY mode while nothing deploys it', () => {
    const all = { a: { production: w(false), local: w(true) } };
    assert.deepEqual(checkWorkersDev(all, { a: new Set(['production']) }, { a: ['local'] }), []);
    assert.match(checkWorkersDev(all, { a: new Set(['local']) }, { a: ['local'] })[0], /--mode local: is in LOCAL_ONLY but is deployed/);
    assert.equal(checkWorkersDev(all, {}, {}).length, 1);
  });
});

describe('the real repo', () => {
  it('turns workers.dev off in every deployable mode', async () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const all = await loadAllConfigs(root);
    assert.deepEqual(checkWorkersDev(all, loadDeploys(root, Object.keys(all))), []);
  });
});
