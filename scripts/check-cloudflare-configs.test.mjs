import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkConfigPaths,
  WORKERS_BUILDS_WRANGLER_CONFIGS,
  checkDeployCommands,
  checkDeployJobCaches,
  checkRosterModes,
  checkWorkerConfigs,
  checkWorkerNames,
  modesIn,
  readRoster,
  workerDirs,
  workflowTexts,
  workingDirAt,
} from './check-cloudflare-configs.mjs';
import { loadAllConfigs } from './lib/cloudflare-config.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('checkConfigPaths', () => {
  it('passes a Worker directory with its cf and bundler configs', () => {
    assert.deepEqual(checkConfigPaths(['a/cloudflare.config.ts', 'a/wrangler.config.ts', 'a/src/index.ts', 'a/package.json']), []);
  });
  it('flags every Wrangler config, wherever it is', () => {
    const p = checkConfigPaths(['a/wrangler.jsonc', 'a/wrangler.writer.jsonc', 'a/wrangler.json', 'b/wrangler.toml', 'wrangler.jsonc', 'a/deploy/wrangler.staging.jsonc']);
    assert.equal(p.length, 6);
    assert.match(p[0], /^a\/wrangler\.jsonc: Workers deploy from <worker>\/cloudflare\.config\.ts/);
  });
  it('lets only the listed Workers Builds Wrangler configs through, by exact path', () => {
    assert.deepEqual(checkConfigPaths(Object.keys(WORKERS_BUILDS_WRANGLER_CONFIGS)), []);
    assert.equal(checkConfigPaths(['monday-backup/wrangler.writer.jsonc', 'monday-backup/wrangler.json']).length, 2);
  });
  it('flags a cf or bundler config under another name, at the root, or nested below a Worker directory', () => {
    assert.equal(checkConfigPaths(['a/cloudflare.config.js', 'a/cloudflare.config.mts', 'cloudflare.config.ts', 'a/test/cloudflare.config.ts']).length, 4);
    assert.equal(checkConfigPaths(['a/wrangler.config.mjs', 'wrangler.config.ts', 'a/b/wrangler.config.ts']).length, 3);
  });
  it('flags anything under .wrangler (a deploy redirect lives there) or .cloudflare (generated)', () => {
    assert.equal(checkConfigPaths(['a/.wrangler/deploy/config.json']).length, 1);
    assert.equal(checkConfigPaths(['.wrangler/state.json']).length, 1);
    assert.match(checkConfigPaths(['a/.cloudflare/types/env.d.ts'])[0], /\.cloudflare\//);
  });
  it('ignores files that only resemble the names', () => {
    assert.deepEqual(checkConfigPaths(['a/src/wranglerHelpers.ts', 'a/docs/wrangler.md', 'a/my-wrangler.json', 'a/test/cloudflareConfig.ts', 'a/cloudflare.md']), []);
  });
});

describe('checkWorkerConfigs', () => {
  const roster = [{ dir: 'a', sandbox: {} }, { dir: 'cli' }];
  it('passes when every deploying directory has a cloudflare.config.ts', () => {
    assert.deepEqual(checkWorkerConfigs({
      a: { scripts: {}, hasConfig: true },
      b: { scripts: { deploy: 'cf deploy _site' }, hasConfig: true },
      cli: { scripts: { test: 'vitest' }, hasConfig: false },
    }, roster), []);
  });
  it('flags a directory that deploys by script or by roster entry without one', () => {
    assert.deepEqual(checkWorkerConfigs({
      a: { scripts: {}, hasConfig: false },
      b: { scripts: { 'deploy:sandbox': 'wrangler deploy --env sandbox' }, hasConfig: false },
      cli: { scripts: {}, hasConfig: false },
    }, roster), [
      'a: deploys (.github/workers.json) but has no cloudflare.config.ts',
      'b: deploys (package.json scripts) but has no cloudflare.config.ts',
    ]);
  });
  it('flags a roster entry with no package.json', () => {
    assert.deepEqual(checkWorkerConfigs({}, [{ dir: 'gone', production: {} }]), ['.github/workers.json: gone deploys but has no package.json']);
  });
});

describe('checkWorkerNames', () => {
  const w = (name) => ({ worker: name === undefined ? {} : { name } });
  it('passes unique names', () => {
    assert.deepEqual(checkWorkerNames({ a: { production: w('svbc-a'), sandbox: w('svbc-a-sandbox') }, b: { production: w('svbc-b') } }), []);
  });
  it('flags a name two modes deploy, across Workers or within one', () => {
    assert.deepEqual(checkWorkerNames({ a: { production: w('x'), writer: w('x') }, b: { sandbox: w('x') } }), [
      'Worker name x is deployed by: a/cloudflare.config.ts; a/cloudflare.config.ts --mode writer; b/cloudflare.config.ts --mode sandbox',
    ]);
  });
  it('allows a name listed as shared, and flags a mode with no name', () => {
    assert.deepEqual(checkWorkerNames({ a: { production: w('x') }, b: { production: w('x') } }, { x: 'reason' }), []);
    assert.deepEqual(checkWorkerNames({ a: { production: w() } }), ['a/cloudflare.config.ts: no worker.name (cf would name the Worker from package.json or the folder)']);
  });
});

describe('checkRosterModes', () => {
  const modes = { a: ['production', 'sandbox'], mp: ['production', 'sandbox', 'writer', 'writer-sandbox', 'local'] };
  const modesOf = (dir) => modes[dir] ?? null;
  it('passes default modes and named modes the config defines', () => {
    assert.deepEqual(checkRosterModes([
      { dir: 'a', sandbox: {}, production: {} },
      { dir: 'mp', sandbox: { mode: 'writer-sandbox' }, production: { mode: 'writer' } },
      { dir: 'cli' },
    ], modesOf), []);
  });
  it('flags the Wrangler-era config field', () => {
    assert.match(checkRosterModes([{ dir: 'mp', sandbox: { config: 'wrangler.writer.jsonc', mode: 'writer-sandbox' } }], modesOf)[0], /\[0\] mp sandbox: `config` names a Wrangler file/);
  });
  it('flags a mode the config lacks, and a Worker with no config', () => {
    assert.deepEqual(checkRosterModes([{ dir: 'a', sandbox: { mode: 'writer-sandbox' } }, { dir: 'gone', production: {} }], modesOf), [
      '.github/workers.json[0] a sandbox: a/cloudflare.config.ts has no mode "writer-sandbox" (it has production, sandbox)',
      '.github/workers.json[1] gone production: gone/cloudflare.config.ts not found',
    ]);
  });
  it('flags a production mode in a sandbox entry and the reverse', () => {
    const p = checkRosterModes([{ dir: 'mp', sandbox: { mode: 'writer' }, production: { mode: 'writer-sandbox' } }], modesOf);
    assert.equal(p.length, 2);
    assert.match(p[0], /sandbox: mode "writer" isn't a sandbox mode/);
    assert.match(p[1], /production: mode "writer-sandbox" is a sandbox mode/);
  });
  it('flags a mode that is not a plain name', () => {
    assert.match(checkRosterModes([{ dir: 'a', sandbox: { mode: 'x; rm' } }], modesOf)[0], /must be lower-case letters/);
  });
});

describe('workingDirAt', () => {
  const lines = [
    'jobs:',
    '  test:',
    '    defaults:',
    '      run:',
    '        working-directory: job-dir',
    '    steps:',
    '      - run: pnpm exec cf deploy',
    '      - working-directory: step-dir',
    '        env:',
    '          X: y',
    '        run: pnpm exec cf deploy --mode sandbox',
    '      - working-directory: ${{ matrix.worker.dir }}',
    '        run: pnpm exec cf deploy --mode sandbox',
  ];
  it('reads the step\'s own working-directory, then the job default, and null for an expression', () => {
    assert.equal(workingDirAt(lines, 10), 'step-dir');
    assert.equal(workingDirAt(lines, 6), 'job-dir');
    assert.equal(workingDirAt(lines, 12), null);
  });
});

describe('checkDeployCommands', () => {
  const modes = { a: ['production', 'sandbox'], mp: ['production', 'sandbox', 'writer', 'writer-sandbox'] };
  const modesOf = (dir) => modes[dir] ?? null;
  const step = (run, dir = 'a') => ({ 'w.yml': `jobs:\n  d:\n    steps:\n      - working-directory: ${dir}\n        run: ${run}\n` });

  it('passes pnpm exec cf deploy, with no mode, a defined literal mode, or a mode from a variable', () => {
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy'), modesOf), []);
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy --mode sandbox'), modesOf), []);
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy --mode "$MODE"', '${{ matrix.worker.dir }}'), modesOf, ['a', 'mp']), []);
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy _site'), modesOf), []);
  });
  it('flags a cf deploy not run through pnpm exec', () => {
    for (const run of ['cf deploy', 'npx cf deploy', 'pnpm cf deploy --mode sandbox', 'pnpm dlx cf deploy']) {
      const p = checkDeployCommands(step(run), modesOf);
      assert.equal(p.length, 1, run);
      assert.match(p[0], /w\.yml:5: run `cf deploy` as `pnpm exec cf deploy`/);
    }
  });
  it('flags any wrangler deploy', () => {
    assert.match(checkDeployCommands(step('pnpm exec wrangler deploy -c wrangler.jsonc'), modesOf)[0], /not `wrangler deploy`/);
  });
  it('flags a literal mode the target config lacks', () => {
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy --mode writer'), modesOf), ['w.yml:5: a/cloudflare.config.ts has no mode "writer" (it has production, sandbox)']);
    assert.deepEqual(checkDeployCommands(step('pnpm exec cf deploy -m=writer', 'mp'), modesOf), []);
  });
  it('checks a literal mode in an unknown directory against every roster Worker', () => {
    const p = checkDeployCommands(step('pnpm exec cf deploy --mode writer', '${{ matrix.worker.dir }}'), modesOf, ['a', 'mp']);
    assert.deepEqual(p, ['w.yml:5: a/cloudflare.config.ts has no mode "writer" (it has production, sandbox)']);
  });
  it('reads a deploy quoted inside an echo up to its closing backtick', () => {
    assert.deepEqual(checkDeployCommands(step('echo "or by hand: \\`pnpm exec cf deploy --mode sandbox\\`"'), modesOf), []);
    assert.deepEqual(checkDeployCommands(step('echo "or by hand: \\`pnpm exec cf deploy --mode writer\\`"', 'mp'), modesOf), []);
    assert.equal(checkDeployCommands(step('echo "by hand: \\`cf deploy\\`"'), modesOf).length, 1);
  });
  it('ignores YAML comments', () => {
    assert.deepEqual(checkDeployCommands({ 'w.yml': '  # (wrangler deploy and cf deploy do not run here)\n' }, modesOf), []);
  });
});

describe('checkDeployJobCaches', () => {
  const node = (extra) => ['      - uses: actions/setup-node@abc # v7', '        with:', "          node-version: '22'", ...extra];
  const job = (name, steps, token) => [
    `  ${name}:`,
    '    runs-on: ubuntu-latest',
    '    steps:',
    ...steps,
    ...(token ? ['      - env:', '          CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}', '        run: pnpm exec cf deploy'] : ['      - run: pnpm test']),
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

// The parts of the real repo that don't depend on Wrangler files other changes are still deleting
// or on the workflows being moved to cf (the check itself covers those when run on the tree).
describe('the real repo', () => {
  it('has a cloudflare.config.ts in every deploying Worker directory', () => {
    assert.deepEqual(checkWorkerConfigs(workerDirs(root), readRoster(root)), []);
  });
  it('deploys a unique Worker name from every mode', async () => {
    assert.deepEqual(checkWorkerNames(await loadAllConfigs(root)), []);
  });
  it('restores no dependency cache in a job that holds the deploy token', () => {
    assert.deepEqual(checkDeployJobCaches(workflowTexts(root)), []);
  });
  it('accepts the roster once member-portal\'s writer entry names its modes', () => {
    const roster = readRoster(root).map((e) => {
      const strip = (d) => (d && 'config' in d ? { mode: d === e.sandbox ? 'writer-sandbox' : 'writer' } : d);
      return { ...e, sandbox: strip(e.sandbox), production: strip(e.production) };
    });
    assert.deepEqual(checkRosterModes(roster, modesIn(root)), []);
  });
  it('accepts workers.yml once its deploys run pnpm exec cf deploy', () => {
    const text = readFileSync(join(root, '.github/workflows/workers.yml'), 'utf8')
      .replace(/pnpm exec wrangler deploy -c "\$CONFIG" --env sandbox/g, 'pnpm exec cf deploy --mode "$MODE"')
      .replace(/pnpm exec wrangler deploy -c "\$CONFIG"/g, 'pnpm exec cf deploy ${MODE:+--mode "$MODE"}')
      .replace(/pnpm exec wrangler deploy -c \$\{CONFIG:-wrangler\.jsonc\}( --env sandbox)?/g, 'pnpm exec cf deploy --mode sandbox');
    assert.deepEqual(checkDeployCommands({ 'workers.yml': text }, modesIn(root), ['funraise-sync']), []);
  });
});
