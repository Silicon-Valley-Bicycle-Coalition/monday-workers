import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConfigPaths, checkDeployCommands, trackedFiles, workflowTexts } from './check-wrangler-configs.mjs';

describe('checkConfigPaths', () => {
  it('passes a Worker directory with its jsonc configs', () => {
    assert.deepEqual(checkConfigPaths(['a/wrangler.jsonc', 'a/wrangler.writer.jsonc', 'a/src/index.ts', 'a/package.json']), []);
  });
  it('flags wrangler.json and wrangler.toml, which Wrangler would read instead of or without the reviewed file', () => {
    const p = checkConfigPaths(['a/wrangler.jsonc', 'a/wrangler.json', 'b/wrangler.toml']);
    assert.equal(p.length, 2);
    assert.match(p[0], /a\/wrangler\.json/);
    assert.match(p[1], /b\/wrangler\.toml/);
  });
  it('flags a config at the root or nested below a Worker directory, where the config checks do not look', () => {
    assert.equal(checkConfigPaths(['wrangler.jsonc']).length, 1);
    assert.equal(checkConfigPaths(['a/deploy/wrangler.jsonc']).length, 1);
    assert.equal(checkConfigPaths(['a/b/wrangler.staging.jsonc']).length, 1);
  });
  it('flags anything tracked under a .wrangler directory (a deploy redirect lives there)', () => {
    assert.equal(checkConfigPaths(['a/.wrangler/deploy/config.json']).length, 1);
    assert.equal(checkConfigPaths(['.wrangler/state.json']).length, 1);
  });
  it('ignores files that only resemble the name', () => {
    assert.deepEqual(checkConfigPaths(['a/src/wranglerHelpers.ts', 'a/docs/wrangler.md', 'a/my-wrangler.json']), []);
  });
});

describe('checkDeployCommands', () => {
  it('passes a deploy that names its config', () => {
    assert.deepEqual(checkDeployCommands({ 'w.yml': '        run: pnpm exec wrangler deploy -c "$CONFIG" --env sandbox\n' }), []);
    assert.deepEqual(checkDeployCommands({ 'w.yml': '        run: pnpm exec wrangler deploy -c wrangler.jsonc\n' }), []);
  });
  it('flags a deploy that leaves the config to discovery', () => {
    const p = checkDeployCommands({ 'w.yml': 'a\n        run: pnpm exec wrangler deploy --env sandbox\n' });
    assert.equal(p.length, 1);
    assert.match(p[0], /w\.yml:2/);
  });
  it('flags a config that is only passed when a variable is set', () => {
    assert.equal(checkDeployCommands({ 'w.yml': '        run: pnpm exec wrangler deploy ${CONFIG:+-c "$CONFIG"}\n' }).length, 1);
  });
  it('ignores YAML comments', () => {
    assert.deepEqual(checkDeployCommands({ 'w.yml': '  # (wrangler deploy does not do this)\n' }), []);
  });
});

describe('the real repo', () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  it('has no stray Wrangler config', () => {
    assert.deepEqual(checkConfigPaths(trackedFiles(root)), []);
  });
  it('names the config in every workflow deploy', () => {
    assert.deepEqual(checkDeployCommands(workflowTexts(root)), []);
  });
});
