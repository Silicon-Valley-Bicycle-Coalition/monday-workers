#!/usr/bin/env node
// Every rate-limit binding's `namespace` must be unique across every mode of every
// `*/cloudflare.config.ts`. Bindings that share a namespace share per-IP counters even when their
// limits differ, so one Worker's traffic can 429 another's (GL#113: member-map's asset loads
// starving nearby-search). That holds between a Worker's own modes too: its production and sandbox
// bindings must differ, and two bindings in one mode must not share one.
//
//   node scripts/check-rate-limit-namespaces.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bindingsOfType, configLabel, loadAllConfigs } from './lib/cloudflare-config.mjs';

// all: { [dir]: { [mode]: config } }. Returns one message per duplicated namespace.
export function checkRateLimitNamespaces(all) {
  const seen = new Map(); // namespace -> locations
  const record = (id, where) => seen.set(String(id), [...(seen.get(String(id)) ?? []), where]);
  for (const [dir, modes] of Object.entries(all)) {
    for (const [mode, config] of Object.entries(modes)) {
      for (const [name, rl] of bindingsOfType(config, 'rate-limit')) record(rl.namespace, `${configLabel(dir, mode)} ${name}`);
    }
  }
  return [...seen]
    .filter(([, where]) => where.length > 1)
    .map(([id, where]) => `namespace ${id} is shared by: ${where.join('; ')}`);
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const problems = checkRateLimitNamespaces(await loadAllConfigs(root));
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log('ok: every rate-limit namespace is unique');
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
