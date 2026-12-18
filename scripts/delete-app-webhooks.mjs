#!/usr/bin/env node
// Deletes the Monday webhooks that the broker's current Staff sync app owns on the boards of the
// webhook Workers, before the broker moves to another app (docs/runbooks/sandbox-integration-sso.md,
// step 4). Monday lets only a webhook's creator delete it, so after the move nobody can.
//
//   MONDAY_AUTH_URL=https://auth.workers.sandbox.bikesiliconvalley.org START_KEY=... \
//     node scripts/delete-app-webhooks.mjs --env sandbox [--apply]
//
// Without --apply it only lists each board's webhooks and writes the list to
// delete-app-webhooks.<env>.json in the current directory, to keep for re-creating them.
// With --apply it deletes each one. A webhook another user or app made comes back as not deleted
// and is left alone. The broker's /oauth/webhooks must be on for that deploy (monday-auth/README.md,
// "Re-registering webhooks").

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brokerWebhooks } from './lib/broker-webhooks.mjs';
import { WORKERS } from './lib/move-monday-webhooks.mjs';

const NAME = 'delete-app-webhooks';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argOf = (flag) => (process.argv.includes(flag) ? process.argv[process.argv.indexOf(flag) + 1] : null);
const log = (line) => console.error(`${NAME}: ${line}`);
const fail = (message) => {
  log(message);
  process.exit(1);
};

const env = argOf('--env');
if (env !== 'sandbox' && env !== 'production') fail('--env must be sandbox or production');
const apply = process.argv.includes('--apply');
const { MONDAY_AUTH_URL, START_KEY } = process.env;
if (!MONDAY_AUTH_URL || !START_KEY) fail('set MONDAY_AUTH_URL and START_KEY');
if (new URL(MONDAY_AUTH_URL).host.includes('sandbox') !== (env === 'sandbox')) fail('MONDAY_AUTH_URL is for the other environment');

const configFile = env === 'sandbox' ? 'sandbox.json' : 'svbc.json';
const readConfig = (worker) => JSON.parse(readFileSync(join(ROOT, worker, 'config', configFile), 'utf8'));

// Every board a webhook Worker subscribes to, with the Workers that use it.
export function boardsFor(readConfigFn) {
  const boards = new Map();
  const add = (board, worker) => {
    const id = String(board);
    if (!/^[1-9]\d*$/.test(id)) return;
    boards.set(id, [...new Set([...(boards.get(id) ?? []), worker])]);
  };
  for (const [worker, def] of Object.entries(WORKERS)) {
    for (const spec of def.specs(readConfigFn(worker))) add(spec.board, worker);
  }
  add(readConfigFn('dtd-sync').dtdSyncBoard?.boardId, 'dtd-sync');
  return boards;
}

const boards = boardsFor(readConfig);
const webhooks = brokerWebhooks({ brokerUrl: MONDAY_AUTH_URL, key: START_KEY, log });
const found = [];
for (const [board, workers] of boards) {
  const list = await webhooks.list(board);
  log(`board ${board} (${workers.join(', ')}): ${list.length} webhook${list.length === 1 ? '' : 's'}`);
  for (const w of list) {
    console.log(`${board}\t${w.id}\t${w.event}\t${w.config ?? ''}`);
    found.push({ board, workers, id: String(w.id), event: w.event, config: w.config ?? null });
  }
}
const record = `delete-app-webhooks.${env}.json`;
writeFileSync(record, `${JSON.stringify(found, null, 2)}\n`);
log(`${found.length} webhooks listed; saved to ${record}`);

if (!apply) {
  log('dry run: nothing deleted. Run again with --apply to delete them.');
} else {
  let deleted = 0;
  const left = [];
  for (const w of found) {
    try {
      const result = await webhooks.remove(w.id);
      if (result?.id) deleted++;
      else left.push(w.id);
    } catch (err) {
      log(`webhook ${w.id}: ${err.message}`);
      left.push(w.id);
    }
  }
  log(`${deleted} deleted, ${left.length} left (made by another user or app)${left.length ? `: ${left.join(', ')}` : ''}`);
}
