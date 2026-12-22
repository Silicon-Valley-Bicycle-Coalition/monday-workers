#!/usr/bin/env node
// Moves one Worker's Monday webhooks to its bikesiliconvalley.org Custom Domain (#379).
// For each webhook it creates one at the new URL, then deletes the old one. It never creates a
// webhook that isn't there yet, and it stops on a board where more than one webhook matches.
//
//   MONDAY_AUTH_URL=https://auth.workers.sandbox.bikesiliconvalley.org START_KEY=... WEBHOOK_SECRET=... \
//     node scripts/move-monday-webhooks.mjs --worker donation-rollups --env sandbox [--host <url>] [--apply]
//   MONDAY_AUTH_URL=https://auth.workers.sandbox.bikesiliconvalley.org START_KEY=... \
//     node scripts/move-monday-webhooks.mjs --worker dtd-sync --env sandbox [--apply]
//
// --worker   donation-rollups, people-reclassification, mailchimp-sync, benevity-import or dtd-sync
// --env      sandbox or production: picks <worker>/config/<env>.json and the default host
// --host     the new address; defaults to the Worker's Custom Domain in that environment
// --apply    without it, only prints what it would create and delete
//
// WEBHOOK_SECRET is that Worker's Monday webhook secret, the one in its current URL's ?secret=:
// MONDAY_WEBHOOK_SECRET (donation-rollups, mailchimp-sync), PROMOTE_WEBHOOK_SECRET
// (people-reclassification) or BENEVITY_WEBHOOK_SECRET (benevity-import). dtd-sync takes no
// secret: it checks only the signed JWT, so its URL has no ?secret= and WEBHOOK_SECRET is not used.
//
// Only through the monday-auth broker, so the Staff sync app owns the new webhooks and Monday
// signs their deliveries: these Workers require the signed JWT. The broker's /oauth/webhooks must
// be on for that deploy (monday-auth/README.md, "Re-registering webhooks"), and its
// WEBHOOK_URL_PREFIXES must list the new host. Monday sends a challenge to the new URL before it
// creates the webhook, so the Worker must already answer there.

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerWebhooks } from './lib/broker-webhooks.mjs';
import { applyRequested, planSummary, planWebhooks } from './lib/plan-first.mjs';
import { moveOne, newUrl } from './lib/move-monday-webhooks.mjs';
import { SECRET_VARS, allWorkers } from './lib/create-app-webhooks.mjs';

const NAME = 'move-monday-webhooks';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argOf = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null);
const fail = (message) => {
  console.error(`${NAME}: ${message}`);
  process.exit(1);
};

const WORKERS = allWorkers();
const worker = argOf('--worker');
const env = argOf('--env');
if (!WORKERS[worker]) fail(`--worker must be one of ${Object.keys(WORKERS).join(', ')}`);
if (env !== 'sandbox' && env !== 'production') fail('--env must be sandbox or production');
const { MONDAY_AUTH_URL, START_KEY, WEBHOOK_SECRET } = process.env;
if (!MONDAY_AUTH_URL || !START_KEY) fail('set MONDAY_AUTH_URL and START_KEY: the new webhooks must be owned by the Staff sync app');
const takesSecret = SECRET_VARS[worker] !== null;
if (takesSecret && !WEBHOOK_SECRET) fail('set WEBHOOK_SECRET to the Worker\'s Monday webhook secret');
const expectedBroker = env === 'sandbox' ? 'https://auth.workers.sandbox.bikesiliconvalley.org' : 'https://auth.workers.bikesiliconvalley.org';
if (new URL(MONDAY_AUTH_URL).host.includes('sandbox') !== (env === 'sandbox')) fail(`MONDAY_AUTH_URL is for the other environment; use ${expectedBroker}`);

const host = argOf('--host') ?? WORKERS[worker].hosts[env];
if (new URL(host).protocol !== 'https:') fail('--host must be https');
const config = JSON.parse(readFileSync(join(ROOT, worker, 'config', `${env === 'sandbox' ? 'sandbox' : 'svbc'}.json`), 'utf8'));
const specs = WORKERS[worker].specs(config);

const apply = applyRequested();
const log = (line) => console.error(`${NAME}: ${line}`);
const webhooks = planWebhooks(brokerWebhooks({ brokerUrl: MONDAY_AUTH_URL, key: START_KEY, log }), { apply, name: NAME });
log(`${apply ? 'moving' : 'planning'} ${worker} (${env}) to ${host}, ${specs.length} webhook${specs.length === 1 ? '' : 's'} to check`);

const results = [];
for (const spec of specs) {
  const path = spec.path ?? WORKERS[worker].path;
  const url = takesSecret ? newUrl(host, path, WEBHOOK_SECRET) : `${host.replace(/\/$/, '')}${path}`;
  results.push(await moveOne(webhooks, spec, url, { apply, log }));
}

const count = (status) => results.filter((r) => r.status === status).length;
log(`${count('moved')} ${apply ? 'moved' : 'to move'}, ${count('none')} not there, ${count('ambiguous')} stopped (more than one match), ${count('old-left')} with the old webhook left in place`);
planSummary(NAME, apply, webhooks.planned);
if (count('ambiguous') > 0 || count('old-left') > 0) process.exitCode = 2;
