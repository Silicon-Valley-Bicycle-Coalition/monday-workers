#!/usr/bin/env node
// Preview URLs default to on. A `cf workers versions create`, or a non-main branch build, would put
// code that isn't on `main` on a public URL running with the production D1, queues, MONDAY_AUTH
// binding and secrets (GL#108). So every mode of every `*/cloudflare.config.ts` must set
// `worker.previewUrls: false` (each mode is a whole config: nothing is inherited from another).
//
// A mode that is only ever run locally (`cf dev --mode <m>`) is exempt when it is listed in
// LOCAL_ONLY, and only while nothing deploys it: no package.json script runs `cf deploy` with
// that mode and no .github/workers.json entry names it.
//
//   node scripts/check-preview-urls.mjs
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configLabel, loadAllConfigs } from './lib/cloudflare-config.mjs';

// dir -> modes that are local previews, never deployed.
export const LOCAL_ONLY = {
  // `pnpm run dev:local`: dummy data, src/index.local.ts (member-portal README, "Local preview with
  // dummy data"). It had no preview_urls under Wrangler either (wrangler.local.jsonc).
  'member-portal': ['local'],
};

// The --mode values `cf deploy` is run with in a package.json `scripts` object ('production' for
// none).
export function deployedModes(scripts) {
  const modes = new Set();
  for (const command of Object.values(scripts ?? {})) {
    for (const m of String(command).matchAll(/\bcf deploy\b([^&|;]*)/g)) {
      const flag = /(?:--mode|-m)(?:=|\s+)["']?([\w-]+)/.exec(m[1]);
      modes.add(flag ? flag[1] : 'production');
    }
  }
  return modes;
}

// all: { [dir]: { [mode]: config } }; deploys: { [dir]: Set of modes something deploys }.
// Returns one message per problem.
export function checkPreviewUrls(all, deploys = {}, localOnly = LOCAL_ONLY) {
  const problems = [];
  for (const [dir, modes] of Object.entries(all)) {
    for (const [mode, config] of Object.entries(modes)) {
      if (localOnly[dir]?.includes(mode)) {
        if (deploys[dir]?.has(mode)) problems.push(`${configLabel(dir, mode)}: is in LOCAL_ONLY but is deployed; set worker.previewUrls: false and drop it from LOCAL_ONLY`);
        continue;
      }
      if (config.worker?.previewUrls !== false) problems.push(`${configLabel(dir, mode)}: worker.previewUrls must be false`);
    }
  }
  return problems;
}

// { [dir]: Set of deployed modes } from each Worker's package.json and .github/workers.json.
export function loadDeploys(root, dirs) {
  const deploys = {};
  for (const dir of dirs) {
    const pkg = join(root, dir, 'package.json');
    deploys[dir] = existsSync(pkg) ? deployedModes(JSON.parse(readFileSync(pkg, 'utf8')).scripts) : new Set();
  }
  const roster = join(root, '.github', 'workers.json');
  if (existsSync(roster)) {
    for (const entry of JSON.parse(readFileSync(roster, 'utf8'))) {
      deploys[entry.dir] ??= new Set();
      if (entry.sandbox) deploys[entry.dir].add(entry.sandbox.mode ?? 'sandbox');
      if (entry.production) deploys[entry.dir].add(entry.production.mode ?? 'production');
    }
  }
  return deploys;
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const all = await loadAllConfigs(root);
  const problems = checkPreviewUrls(all, loadDeploys(root, Object.keys(all)));
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log('ok: every deployable mode of every cloudflare.config.ts sets worker.previewUrls: false');
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
