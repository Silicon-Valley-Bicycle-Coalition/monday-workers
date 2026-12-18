#!/usr/bin/env node
// Every Worker that talks to Monday reaches it through the monday-auth broker (a service binding,
// `bindings.worker`, named MONDAY_AUTH), and the entrypoint it binds (`exportName`) decides what
// the Worker may do: PortalToken for the member portal, SyncToken for staff sync Workers,
// ReadOnlyToken for read-only ones. Binding the wrong one silently grants too much (or too
// little) access, and a sandbox mode bound to the production broker would write sandbox traffic
// with the production token. This check pins the mapping from the design spec's apps table
// (docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md). It also loads every mode of
// every `*/cloudflare.config.ts` for any service binding to either broker, so a Worker missing
// from EXPECTED, a second binding under another name, or one in a mode other than the two
// compared, can't reach a token unchecked. Runs in `checks` and again inside deploy-sandbox-pr,
// which doesn't wait for `checks`.
//
//   node scripts/check-monday-auth-bindings.mjs
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_FILE, bindingsOfType, configLabel, loadAllConfigs } from './lib/cloudflare-config.mjs';

export const BROKER = 'svbc-monday-auth';
export const SANDBOX_BROKER = 'svbc-monday-auth-sandbox';

// Worker -> the broker entrypoint it must bind. member-portal-writer is the second Worker deployed
// from member-portal/ (its writer and writer-sandbox modes).
export const EXPECTED = {
  'member-portal': 'PortalToken',
  'member-portal-writer': 'SyncToken',
  'funraise-sync': 'SyncToken',
  'donation-rollups': 'SyncToken',
  'dtd-sync': 'SyncToken',
  'mailchimp-sync': 'SyncToken',
  'benevity-import': 'SyncToken',
  'eventbrite-sync': 'SyncToken',
  'people-reclassification': 'SyncToken',
  'contact-roles': 'SyncToken',
  'impact-attribution': 'SyncToken',
  'bp-feedback-notify': 'SyncToken',
  'quickbooks-sync': 'SyncToken',
  'sponsor-outreach': 'SyncToken',
  'monday-backup': 'ReadOnlyToken',
  'report-digests': 'ReadOnlyToken',
  'member-map': 'ReadOnlyToken',
  'attendance-report': 'ReadOnlyToken',
  'dashboard-feed': 'ReadOnlyToken',
  'sync-watchdog': 'ReadOnlyToken',
  'nearby-search': 'SyncToken',
  'zoom-phone-sync': 'SyncToken',
};

// Where each Worker's config lives, keyed like EXPECTED: its directory and the modes deployed as
// its production and sandbox Workers.
export function targetFor(worker) {
  return worker === 'member-portal-writer'
    ? { dir: 'member-portal', production: 'writer', sandbox: 'writer-sandbox' }
    : { dir: worker, production: 'production', sandbox: 'sandbox' };
}

// The MONDAY_AUTH service binding of one loaded config (null where unbound).
const bindingIn = (config) => bindingsOfType(config ?? {}, 'worker').find(([name]) => name === 'MONDAY_AUTH')?.[1] ?? null;

// all: { [dir]: { [mode]: loaded config } } (loadAllConfigs). Returns one message per problem.
export function checkBindings(all) {
  const problems = [];
  for (const [worker, entrypoint] of Object.entries(EXPECTED)) {
    const target = targetFor(worker);
    const modes = all[target.dir];
    if (modes === undefined) {
      problems.push(`${worker}: no ${CONFIG_FILE} found`);
      continue;
    }
    const scopes = [
      ['production', target.production, BROKER],
      ['sandbox', target.sandbox, SANDBOX_BROKER],
    ];
    for (const [label, mode, service] of scopes) {
      if (modes[mode] === undefined) {
        problems.push(`${worker} (${label}): ${target.dir}/${CONFIG_FILE} has no mode "${mode}"`);
        continue;
      }
      const binding = bindingIn(modes[mode]);
      if (binding === null) {
        problems.push(`${worker} (${label}): no MONDAY_AUTH service binding`);
        continue;
      }
      if (binding.worker !== service) {
        problems.push(`${worker} (${label}): MONDAY_AUTH binds service "${binding.worker}", expected "${service}"`);
      }
      if (binding.exportName !== entrypoint) {
        problems.push(`${worker} (${label}): MONDAY_AUTH binds entrypoint "${binding.exportName}", expected "${entrypoint}"`);
      }
    }
  }
  const listedDirs = new Set(Object.keys(EXPECTED).map((w) => targetFor(w).dir));
  for (const dir of Object.keys(all)) {
    if (!listedDirs.has(dir) && Object.values(all[dir]).some((c) => bindingIn(c) !== null)) {
      problems.push(`${dir}: binds MONDAY_AUTH but is not in EXPECTED; add it with its entrypoint`);
    }
  }
  return problems;
}

const BROKERS = new Set([BROKER, SANDBOX_BROKER]);

// all: { [dir]: { [mode]: loaded config } }. Flags every service binding to either broker that
// checkBindings doesn't cover: one in a Worker directory no EXPECTED entry deploys from, one under
// a name other than MONDAY_AUTH, or one in a mode no EXPECTED entry compares (such as a dev-only
// mode). A config's bindings are an object keyed by name, so a mode can't bind MONDAY_AUTH twice.
export function checkUnlistedBrokerServices(all) {
  const compared = new Map(); // dir -> modes checkBindings compares
  for (const worker of Object.keys(EXPECTED)) {
    const { dir, production, sandbox } = targetFor(worker);
    compared.set(dir, new Set([...(compared.get(dir) ?? []), production, sandbox]));
  }
  const problems = [];
  for (const [dir, modes] of Object.entries(all)) {
    for (const [mode, config] of Object.entries(modes)) {
      for (const [name, b] of bindingsOfType(config, 'worker')) {
        if (!BROKERS.has(b.worker)) continue;
        const what = `${configLabel(dir, mode)}: binds ${b.worker} (entrypoint "${b.exportName ?? '(default)'}") as ${name}`;
        if (!compared.has(dir)) problems.push(`${what} but is not in EXPECTED; add it with its entrypoint`);
        else if (name !== 'MONDAY_AUTH') problems.push(`${what}; only MONDAY_AUTH may bind the broker`);
        // checkBindings compares only the modes EXPECTED names, so a binding in any other mode
        // would be deployable with nothing having compared its service or entrypoint.
        else if (!compared.get(dir).has(mode)) problems.push(`${what}; only the modes in EXPECTED (${[...compared.get(dir)].join(', ')}) may bind the broker`);
      }
    }
  }
  return problems;
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const all = await loadAllConfigs(root);
  const problems = [...checkBindings(all), ...checkUnlistedBrokerServices(all)];
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log(`ok: ${Object.keys(EXPECTED).length} Workers bind the right monday-auth entrypoint`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
