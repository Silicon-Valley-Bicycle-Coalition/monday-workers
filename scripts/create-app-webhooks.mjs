#!/usr/bin/env node
// Re-creates, through the broker's current Staff sync app, the webhooks that
// scripts/delete-app-webhooks.mjs saved in delete-app-webhooks.<env>.json before the broker moved
// to another app (docs/runbooks/sandbox-integration-sso.md, step 7).
//
//   MONDAY_AUTH_URL=https://svbc-monday-auth-sandbox.svbc-account.workers.dev \
//     node scripts/keychain-env.mjs run --env sandbox -- \
//     node scripts/create-app-webhooks.mjs --env sandbox [--record <file>] [--apply]
//
// Needs START_KEY and each Worker's webhook secret, under the keychain's names:
// DONATION_ROLLUPS_MONDAY_WEBHOOK_SECRET, PROMOTE_WEBHOOK_SECRET,
// MAILCHIMP_SYNC_MONDAY_WEBHOOK_SECRET and BENEVITY_WEBHOOK_SECRET (dtd-sync takes none).
// Each must be the secret that Worker has deployed, or its deliveries are refused.
//
// Every saved row must match exactly one Worker's webhook, or nothing is created. A webhook the
// board already has (from an earlier run) is skipped, so a second run is safe. Without --apply it
// only prints what it would create. The broker's /oauth/webhooks must be on for that deploy
// (monday-auth/README.md, "Re-registering webhooks"), and each Worker must already have the new
// app's MONDAY_SIGNING_SECRET, or its first delivery is refused and Monday turns the webhook off.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerWebhooks } from './lib/broker-webhooks.mjs';
import { applyRequested, planSummary, planWebhooks } from './lib/plan-first.mjs';
import { allSpecs, planRows, urlFor, createAll } from './lib/create-app-webhooks.mjs';

const NAME = 'create-app-webhooks';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argOf = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null);
const log = (line) => console.error(`${NAME}: ${line}`);
const fail = (message) => {
  log(message);
  process.exit(1);
};

const env = argOf('--env');
if (env !== 'sandbox' && env !== 'production') fail('--env must be sandbox or production');
const apply = applyRequested();
const { MONDAY_AUTH_URL, START_KEY } = process.env;
if (!MONDAY_AUTH_URL || !START_KEY) fail('set MONDAY_AUTH_URL and START_KEY');
if (new URL(MONDAY_AUTH_URL).host.includes('sandbox') !== (env === 'sandbox')) fail('MONDAY_AUTH_URL is for the other environment');

const record = argOf('--record') ?? `delete-app-webhooks.${env}.json`;
let rows;
try {
  rows = JSON.parse(readFileSync(record, 'utf8'));
} catch (err) {
  fail(`can't read ${record}: ${err.message}`);
}

const configFile = env === 'sandbox' ? 'sandbox.json' : 'svbc.json';
const readConfig = (worker) => JSON.parse(readFileSync(join(ROOT, worker, 'config', configFile), 'utf8'));
const { plan, errors } = planRows(rows, allSpecs(readConfig));
if (errors) fail(`stopped, nothing created:\n  ${errors.join('\n  ')}`);

// Every URL first, so a missing secret stops the run before anything is created.
for (const item of plan) {
  try {
    urlFor(item, env, process.env);
  } catch (err) {
    fail(`stopped, nothing created: ${err.message}`);
  }
}

const webhooks = planWebhooks(brokerWebhooks({ brokerUrl: MONDAY_AUTH_URL, key: START_KEY, log }), { apply, name: NAME, log: (line) => console.error(line) });
const { created, skipped } = await createAll(webhooks, plan, env, process.env, { apply, log });
log(`${rows.length} saved: ${apply ? `${created} created` : `${created} to create`}, ${skipped} already there`);
planSummary(NAME, apply, webhooks.planned);
