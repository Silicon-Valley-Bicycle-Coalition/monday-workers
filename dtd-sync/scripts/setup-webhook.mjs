#!/usr/bin/env node
// Subscribes Monday's "file column changed" webhook on the DTD Sync board's From DTD column to the
// Worker's POST /webhooks/monday/dtd-export route, as the Staff sync app (through the monday-auth
// broker) so every delivery carries the app's signed JWT, which the Worker requires. Idempotent: it
// subscribes only when the board has no webhook for that column. Run it after the Worker is
// deployed, since Monday won't subscribe a URL that doesn't answer its challenge.
//
//   MONDAY_AUTH_URL=https://<broker> START_KEY=... node dtd-sync/scripts/setup-webhook.mjs \
//     --config dtd-sync/config/<env>.json --worker-url https://<worker>.workers.dev [--apply]
//
// Deliberately environment-agnostic: it acts on whichever config and broker you point it at, and is
// guarded by plan-first (nothing is written without --apply) and by the broker's own URL allow-list.
// Without --apply it only prints what it would subscribe. The broker must allow the Worker's URL
// (its WEBHOOK_URL_PREFIXES) and have WEBHOOKS_ENABLED set; see monday-auth/README.md.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { webhooksFromEnv } from '../../scripts/lib/broker-webhooks.mjs';
import { applyRequested, planSummary, planWebhooks } from '../../scripts/lib/plan-first.mjs';

export const ROUTE = '/webhooks/monday/dtd-export';
export const EVENT = 'change_specific_column_value';

// The webhooks on the board that already watch `columnId`.
export function existingFor(webhooks, columnId) {
  return webhooks.filter((w) => w.event === EVENT && (w.config ?? '').includes(`"${columnId}"`));
}

export function webhookUrl(workerUrl) {
  return `${workerUrl.replace(/\/$/, '')}${ROUTE}`;
}

async function main() {
  const argOf = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
  const configPath = argOf('--config');
  const workerUrl = argOf('--worker-url');
  if (!configPath || !workerUrl) {
    console.error('usage: MONDAY_AUTH_URL=... START_KEY=... node dtd-sync/scripts/setup-webhook.mjs --config dtd-sync/config/<env>.json --worker-url <url> [--apply]');
    process.exit(1);
  }
  // Only the broker signs deliveries, and the Worker refuses an unsigned one, so a personal token is no use here.
  if (!process.env.MONDAY_AUTH_URL) {
    console.error('setup-webhook: MONDAY_AUTH_URL and START_KEY are required (the Worker accepts only signed deliveries)');
    process.exit(1);
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const { boardId, fromDtd } = config.dtdSyncBoard;
  if (!boardId || String(fromDtd).startsWith('REPLACE')) {
    console.error('setup-webhook: dtdSyncBoard in the config is not filled in; run setup-columns.mjs and paste its ids first');
    process.exit(1);
  }
  const apply = applyRequested();
  const chosen = webhooksFromEnv(process.env, undefined, { log: (m) => console.error(m) });
  if (chosen.error) {
    console.error(chosen.error);
    process.exit(1);
  }
  const webhooks = planWebhooks(chosen.webhooks, { apply, name: 'setup-webhook' });
  const have = existingFor(await webhooks.list(boardId), fromDtd);
  if (have.length > 0) {
    console.log(`board ${boardId}: already subscribed on column ${fromDtd} (webhook ${have.map((w) => w.id).join(', ')})`);
  } else {
    await webhooks.create({ board: boardId, url: webhookUrl(workerUrl), event: EVENT, config: { columnId: fromDtd } });
    if (apply) console.log(`board ${boardId}: subscribed ${ROUTE} on column ${fromDtd} as the Staff sync app`);
  }
  planSummary('setup-webhook', apply, webhooks.planned);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
