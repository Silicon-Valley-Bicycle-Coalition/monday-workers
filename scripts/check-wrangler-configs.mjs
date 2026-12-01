#!/usr/bin/env node
// The only Wrangler config a deploy may read is the reviewed `<worker>/wrangler*.jsonc`: that is
// the path CODEOWNERS covers and the path the other config checks (monday-auth bindings, preview
// URLs, rate-limit namespaces, worker flags) read. Wrangler itself looks for `wrangler.json`
// first, then `wrangler.jsonc`, then `wrangler.toml`, and follows a `.wrangler/deploy/config.json`
// redirect, so a file under one of those names would be deployed without any of those checks
// seeing it. Two rules close that:
//
//   1. No tracked `wrangler.json`, `wrangler.toml` or `.wrangler/` file, and no `wrangler*.jsonc`
//      anywhere but directly inside a top-level directory.
//   2. Every `wrangler deploy` in a workflow names its config with `-c`.
//
//   node scripts/check-wrangler-configs.mjs
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONFIG_NAME = /^wrangler(\.[^/]*)?\.(json|jsonc|toml)$/;
const REVIEWED = /^[^/]+\/wrangler[^/]*\.jsonc$/;

// paths: repo-relative tracked files. Returns one message per problem.
export function checkConfigPaths(paths) {
  const problems = [];
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.slice(0, -1).includes('.wrangler')) {
      problems.push(`${path}: nothing under .wrangler/ may be tracked (Wrangler follows a deploy redirect there)`);
    } else if (CONFIG_NAME.test(parts.at(-1)) && !REVIEWED.test(path)) {
      problems.push(`${path}: a Wrangler config must be <worker>/wrangler*.jsonc, the only path the config checks and CODEOWNERS cover`);
    }
  }
  return problems;
}

// workflows: { [repo-relative path]: file text }. Returns one message per problem.
export function checkDeployCommands(workflows) {
  const problems = [];
  for (const [path, text] of Object.entries(workflows)) {
    text.split('\n').forEach((line, i) => {
      if (line.trimStart().startsWith('#') || !line.includes('wrangler deploy')) return;
      if (!/wrangler deploy -c \S/.test(line)) {
        problems.push(`${path}:${i + 1}: \`wrangler deploy\` must name its config (\`wrangler deploy -c <file>\`), not leave it to discovery`);
      }
    });
  }
  return problems;
}

export function trackedFiles(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean);
}

export function workflowTexts(root) {
  const dir = join(root, '.github', 'workflows');
  const texts = {};
  for (const name of readdirSync(dir)) {
    if (/\.ya?ml$/.test(name)) texts[`.github/workflows/${name}`] = readFileSync(join(dir, name), 'utf8');
  }
  return texts;
}

function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const problems = [...checkConfigPaths(trackedFiles(root)), ...checkDeployCommands(workflowTexts(root))];
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log('ok: Wrangler configs are only <worker>/wrangler*.jsonc and every workflow deploy names its config');
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
