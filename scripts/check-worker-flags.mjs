#!/usr/bin/env node
// Drift check for the write-switch module. member-portal/src/flags.ts is canonical; every in-scope
// Worker carries a byte-identical copy at <worker>/src/flags.ts, and the same FLAGS KV namespace
// ids (production and sandbox) in <worker>/cloudflare.config.ts.
//
//   node scripts/check-worker-flags.mjs            a Worker without the copy or binding is "pending"
//   node scripts/check-worker-flags.mjs --strict   ...and that is a failure too
//
// A copy that exists but differs, or ids that disagree, always fails. The ids are read per pair
// of modes: production with sandbox, and any other mode `X` with `X-sandbox` (member-portal's
// writer and writer-sandbox, a second Worker deployed from the same directory, sharing its
// FLAGS). A mode with no `-sandbox` partner (member-portal's local preview) isn't deployed and
// isn't checked.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, bindingsOfType, configModes, loadConfig } from './lib/cloudflare-config.mjs';

export const IN_SCOPE = [
  'benevity-import', 'bp-feedback-notify', 'contact-roles', 'donation-rollups', 'dtd-sync', 'eventbrite-sync',
  'funraise-sync', 'impact-attribution', 'mailchimp-sync', 'member-portal', 'monday-backup', 'nearby-search',
  'people-reclassification', 'quickbooks-sync', 'report-digests', 'sponsor-outreach', 'zoom-phone-sync',
];
const CANONICAL = 'member-portal/src/flags.ts';

// Paths (keys of `copies`) whose text differs from the canonical text.
export function findDrift(canonical, copies) {
  return Object.keys(copies).filter((path) => copies[path] !== canonical);
}

// The FLAGS KV namespace id a loaded config binds (null where unbound).
export function flagsIdIn(config) {
  return bindingsOfType(config ?? {}, 'kv').find(([name]) => name === 'FLAGS')?.[1].id ?? null;
}

// Workers whose ids differ from the first Worker that has a binding. Unbound Workers are skipped.
export function checkIds(list) {
  const bound = list.filter((entry) => entry.production !== null || entry.sandbox !== null);
  if (bound.length === 0) return [];
  const [first] = bound;
  return bound.slice(1)
    .filter((entry) => entry.production !== first.production || entry.sandbox !== first.sandbox)
    .map((entry) => entry.worker);
}

// The (production, sandbox) mode pairs a config defines: production with sandbox, always, and
// `X` with `X-sandbox` for every other mode that has one.
export function modePairs(modes) {
  const pairs = [{ production: 'production', sandbox: 'sandbox' }];
  for (const mode of modes) {
    if (mode === 'production' || mode === 'sandbox' || mode.endsWith('-sandbox')) continue;
    if (modes.includes(`${mode}-sandbox`)) pairs.push({ production: mode, sandbox: `${mode}-sandbox` });
  }
  return pairs;
}

// A pair's label in messages: the file, plus `--mode X` for a pair other than production's.
export const pairLabel = (worker, pair) => `${worker}/${CONFIG_FILE}${pair.production === 'production' ? '' : ` --mode ${pair.production}`}`;

// [{ worker: label, production: id|null, sandbox: id|null }] for one Worker directory; a Worker
// without a cloudflare.config.ts reads as unbound.
export async function flagsIds(worker, root) {
  const file = join(root, worker, CONFIG_FILE);
  if (!existsSync(file)) return [{ worker: `${worker}/${CONFIG_FILE}`, production: null, sandbox: null }];
  const modes = configModes(file);
  const idIn = async (mode) => (modes.includes(mode) ? flagsIdIn(await loadConfig(file, mode)) : null);
  const out = [];
  for (const pair of modePairs(modes)) {
    out.push({ worker: pairLabel(worker, pair), production: await idIn(pair.production), sandbox: await idIn(pair.sandbox) });
  }
  return out;
}

async function main() {
  const strict = process.argv.includes('--strict');
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const canonical = readFileSync(join(root, CANONICAL), 'utf8');
  const failures = [];
  const pending = [];

  const copies = {};
  const ids = [];
  for (const worker of IN_SCOPE) {
    const flagsPath = `${worker}/src/flags.ts`;
    if (existsSync(join(root, flagsPath))) copies[flagsPath] = readFileSync(join(root, flagsPath), 'utf8');
    else pending.push(`${flagsPath} missing`);

    for (const found of await flagsIds(worker, root)) {
      if (found.production === null || found.sandbox === null) pending.push(`${found.worker} has no FLAGS binding${found.production === null && found.sandbox === null ? '' : ' in one mode'}`);
      ids.push(found);
    }
  }

  for (const path of findDrift(canonical, copies)) failures.push(`${path} differs from ${CANONICAL}`);
  for (const worker of checkIds(ids)) failures.push(`${worker} FLAGS ids differ from the other Workers'`);
  if (strict) failures.push(...pending);

  for (const line of pending) console.log(`${strict ? 'FAIL' : 'pending'}: ${line}`);
  for (const line of failures.filter((f) => !strict || !pending.includes(f))) console.log(`FAIL: ${line}`);
  process.exit(failures.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
