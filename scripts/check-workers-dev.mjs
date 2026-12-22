#!/usr/bin/env node
// Every Worker answers only on its bikesiliconvalley.org Custom Domain (or nowhere, for a Worker
// with only crons and queues), never on `*.workers.dev` (#379). A workers.dev address skips the
// zone's WAF and custom rules, and with no domain `cf deploy` turns it on by default. So every mode
// of every `*/cloudflare.config.ts` must set `worker.workersDev: false` (each mode is a whole
// config: nothing is inherited from another).
//
// A mode that is only ever run locally is exempt on the same terms as check-preview-urls.mjs: it
// is listed in that script's LOCAL_ONLY, and nothing deploys it.
//
//   node scripts/check-workers-dev.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configLabel, loadAllConfigs } from './lib/cloudflare-config.mjs';
import { LOCAL_ONLY, loadDeploys } from './check-preview-urls.mjs';

// all: { [dir]: { [mode]: config } }; deploys: { [dir]: Set of modes something deploys }.
// Returns one message per problem.
export function checkWorkersDev(all, deploys = {}, localOnly = LOCAL_ONLY) {
  const problems = [];
  for (const [dir, modes] of Object.entries(all)) {
    for (const [mode, config] of Object.entries(modes)) {
      if (localOnly[dir]?.includes(mode)) {
        if (deploys[dir]?.has(mode)) problems.push(`${configLabel(dir, mode)}: is in LOCAL_ONLY but is deployed; set worker.workersDev: false and drop it from LOCAL_ONLY`);
        continue;
      }
      const value = config.worker?.workersDev;
      if (value === false) continue;
      const domains = config.worker?.domains ?? [];
      const why = value === true ? 'turns workers.dev on' : `leaves workers.dev to the default${domains.length === 0 ? ', which is on for a Worker with no Custom Domain' : ''}`;
      problems.push(`${configLabel(dir, mode)}: ${why}; set worker.workersDev: false and use a bikesiliconvalley.org Custom Domain (#379)`);
    }
  }
  return problems;
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const all = await loadAllConfigs(root);
  const problems = checkWorkersDev(all, loadDeploys(root, Object.keys(all)));
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log('ok: every deployable mode of every cloudflare.config.ts sets worker.workersDev: false');
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
