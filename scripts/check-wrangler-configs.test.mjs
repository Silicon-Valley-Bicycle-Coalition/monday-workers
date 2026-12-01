import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkConfigPaths, checkDeployCommands, checkDeployJobCaches, trackedFiles, workflowTexts } from './check-wrangler-configs.mjs';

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

describe('checkDeployJobCaches', () => {
  const node = (extra) => ['      - uses: actions/setup-node@abc # v7', '        with:', "          node-version: '22'", ...extra];
  const job = (name, steps, token) => [
    `  ${name}:`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    ...steps,
    ...(token ? ['      - env:', '          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}', '        run: pnpm exec wrangler deploy -c wrangler.jsonc'] : ['      - run: pnpm test']),
  ];
  const workflow = (...jobs) => ({ 'w.yml': ['name: w', 'on: push', 'jobs:', ...jobs.flat(), ''].join('\n') });
  const cached = node(['          cache: pnpm', '          cache-dependency-path: pnpm-lock.yaml']);
  const uncached = node(['          package-manager-cache: false']);

  it('passes a cached test job beside an uncached deploy job', () => {
    assert.deepEqual(checkDeployJobCaches(workflow(job('test', cached, false), job('deploy', uncached, true))), []);
  });
  it('flags a deploy job that restores the package manager cache', () => {
    const p = checkDeployJobCaches(workflow(job('test', cached, false), job('deploy', cached, true)));
    assert.equal(p.length, 2);
    assert.match(p[0], /job "deploy".*package-manager-cache: false/);
    assert.match(p[1], /job "deploy".*must not restore a dependency cache/);
  });
  it('flags a deploy job whose setup-node leaves the cache to its default', () => {
    const p = checkDeployJobCaches(workflow(job('deploy', node([]), true)));
    assert.equal(p.length, 1);
    assert.match(p[0], /w\.yml:7: job "deploy".*package-manager-cache: false/);
  });
  it('flags actions/cache in a deploy job', () => {
    const steps = [...uncached, '      - uses: actions/cache@abc # v4', '        with:', '          path: ~/.pnpm-store'];
    const p = checkDeployJobCaches(workflow(job('deploy', steps, true)));
    assert.equal(p.length, 1);
    assert.match(p[0], /must not use actions\/cache/);
  });
  it('does not take the setting from a later step', () => {
    const steps = [...node([]), '      - uses: other/action@abc', '        with:', '          package-manager-cache: false'];
    assert.equal(checkDeployJobCaches(workflow(job('deploy', steps, true))).length, 1);
  });
  it('ignores a token named only in a comment', () => {
    const steps = ['      # A missing secrets.CLOUDFLARE_API_TOKEN fails the deploy job.', ...cached];
    assert.deepEqual(checkDeployJobCaches(workflow(job('test', steps, false))), []);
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
  it('restores no dependency cache in a job that holds the deploy token', () => {
    assert.deepEqual(checkDeployJobCaches(workflowTexts(root)), []);
  });
});
