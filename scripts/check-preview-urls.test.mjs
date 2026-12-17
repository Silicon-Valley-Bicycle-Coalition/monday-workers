import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_ONLY, checkPreviewUrls, deployedModes, loadDeploys } from './check-preview-urls.mjs';
import { loadAllConfigs } from './lib/cloudflare-config.mjs';

const w = (previewUrls) => ({ worker: { name: 'w', ...(previewUrls === undefined ? {} : { previewUrls }) } });

describe('checkPreviewUrls', () => {
  it('passes when every mode disables preview URLs', () => {
    assert.deepEqual(checkPreviewUrls({ a: { production: w(false), sandbox: w(false) }, b: { production: w(false) } }), []);
  });
  it('flags a mode that leaves preview URLs to the default or turns them on', () => {
    assert.deepEqual(checkPreviewUrls({ a: { production: w(), sandbox: w(true) } }), [
      'a/cloudflare.config.ts: worker.previewUrls must be false',
      'a/cloudflare.config.ts --mode sandbox: worker.previewUrls must be false',
    ]);
  });
  it('checks a Worker with no sandbox mode too', () => {
    assert.equal(checkPreviewUrls({ a: { production: w() } }).length, 1);
  });
  it('skips a LOCAL_ONLY mode while nothing deploys it', () => {
    const all = { a: { production: w(false), local: w() } };
    assert.deepEqual(checkPreviewUrls(all, { a: new Set(['production']) }, { a: ['local'] }), []);
    assert.match(checkPreviewUrls(all, { a: new Set(['local']) }, { a: ['local'] })[0], /a\/cloudflare\.config\.ts --mode local: is in LOCAL_ONLY but is deployed/);
    assert.equal(checkPreviewUrls(all, {}, {}).length, 1);
  });
});

describe('deployedModes', () => {
  it('reads the mode of every cf deploy, production for none', () => {
    assert.deepEqual([...deployedModes({
      deploy: 'cf deploy',
      'deploy:sandbox': 'cf deploy --mode sandbox',
      'deploy:writer': 'cf deploy -m writer && echo done',
      'deploy:x': 'cf deploy --mode=x-sandbox',
      dev: 'cf dev --mode local',
    })].sort(), ['production', 'sandbox', 'writer', 'x-sandbox']);
  });
});

describe('the real repo', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  it('disables preview URLs in every deployable mode', async () => {
    const all = await loadAllConfigs(root);
    assert.deepEqual(checkPreviewUrls(all, loadDeploys(root, Object.keys(all))), []);
  });
  it('lists only modes that exist and that nothing deploys as LOCAL_ONLY', async () => {
    const all = await loadAllConfigs(root);
    const deploys = loadDeploys(root, Object.keys(all));
    for (const [dir, modes] of Object.entries(LOCAL_ONLY)) {
      for (const mode of modes) {
        assert.ok(all[dir]?.[mode], `${dir} has no mode ${mode}`);
        assert.ok(!deploys[dir].has(mode), `${dir} deploys ${mode}`);
      }
    }
  });
});
