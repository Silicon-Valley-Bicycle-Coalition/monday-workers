// Re-creates the Monday webhooks that scripts/delete-app-webhooks.mjs listed and deleted, through
// the broker's new Staff sync app (docs/runbooks/sandbox-integration-sso.md, step 7). Used by
// scripts/create-app-webhooks.mjs.
//
// The saved list holds board, event and config for each webhook, never its URL (Monday doesn't
// return it). So each row is matched to exactly one Worker spec, the same specs
// move-monday-webhooks uses, and the URL is built from that Worker's host and path. A row that
// matches no spec, or more than one, stops the run before anything is created.

import { ANY_COLUMN, WORKERS, columnOf, matching, newUrl } from './move-monday-webhooks.mjs';

// dtd-sync's one webhook. It checks only the signed JWT, so its URL carries no ?secret=.
// The sandbox host is workers.dev; production uses its Custom Domain.
export const DTD_SYNC = {
  path: '/webhooks/monday/dtd-export',
  hosts: { sandbox: 'https://svbc-dtd-sync-sandbox.svbc-account.workers.dev', production: 'https://dtd.workers.bikesiliconvalley.org' },
  specs(config) {
    const board = config.dtdSyncBoard;
    return [{ label: 'DTD Sync From DTD column', board: String(board.boardId), event: 'change_specific_column_value', columnId: board.fromDtd }];
  },
};

// The environment variable that holds each Worker's webhook secret, as the keychain names it.
// null: the Worker takes no ?secret=.
export const SECRET_VARS = {
  'donation-rollups': 'DONATION_ROLLUPS_MONDAY_WEBHOOK_SECRET',
  'people-reclassification': 'PROMOTE_WEBHOOK_SECRET',
  'mailchimp-sync': 'MAILCHIMP_SYNC_MONDAY_WEBHOOK_SECRET',
  'benevity-import': 'BENEVITY_WEBHOOK_SECRET',
  'dtd-sync': null,
};

export function allWorkers() {
  return { ...WORKERS, 'dtd-sync': DTD_SYNC };
}

// Every spec of every Worker, tagged with its Worker.
export function allSpecs(readConfigFn) {
  const out = [];
  for (const [worker, def] of Object.entries(allWorkers())) {
    for (const spec of def.specs(readConfigFn(worker))) out.push({ ...spec, worker });
  }
  return out;
}

// The specs one saved row stands for: same board, and the event and config match.
export function specsFor(row, specs) {
  return specs.filter((spec) => spec.board === String(row.board) && matching([row], spec).length === 1);
}

// Pairs each saved row with its one spec. Returns { plan } or { errors }.
export function planRows(rows, specs) {
  const plan = [];
  const errors = [];
  for (const row of rows) {
    const found = specsFor(row, specs);
    const what = `webhook ${row.id} (${row.event} on board ${row.board}${columnOf(row.config) ? `, column ${columnOf(row.config)}` : ''})`;
    if (found.length === 1) plan.push({ row, spec: found[0] });
    else if (found.length === 0) errors.push(`${what} matches no Worker`);
    else errors.push(`${what} matches ${found.length} specs (${found.map((s) => s.worker).join(', ')})`);
  }
  return errors.length ? { errors } : { plan };
}

// The column the new webhook watches: the saved one, so an ANY_COLUMN spec keeps its column.
export function columnFor(row, spec) {
  if (spec.columnId === ANY_COLUMN || spec.columnId) return columnOf(row.config);
  return null;
}

// The URL for one planned row, or throws naming what's missing.
export function urlFor({ row, spec }, env, secrets) {
  const def = allWorkers()[spec.worker];
  const host = def.hosts[env];
  if (!host) throw new Error(`${spec.worker} has no ${env} host`);
  const path = spec.path ?? def.path;
  const name = SECRET_VARS[spec.worker];
  if (name === null) return `${host.replace(/\/$/, '')}${path}`;
  if (!secrets[name]) throw new Error(`set ${name} for ${spec.worker} (webhook ${row.id})`);
  return newUrl(host, path, secrets[name]);
}

// Creates each planned webhook unless the board already has one like it (from an earlier run).
// Returns counts. Never logs a URL: it holds the Worker's secret.
export async function createAll(webhooks, plan, env, secrets, { apply = true, log = () => {} } = {}) {
  const lists = new Map();
  const listOf = async (board) => {
    if (!lists.has(board)) lists.set(board, await webhooks.list(board));
    return lists.get(board);
  };
  let created = 0;
  let skipped = 0;
  for (const item of plan) {
    const { row, spec } = item;
    const column = columnFor(row, spec);
    const what = `${row.event}${column ? ` on column ${column}` : ''} (${spec.worker}, ${spec.label} ${spec.board})`;
    const have = matching(await listOf(spec.board), { event: row.event, columnId: column ?? null });
    if (have.length > 0) {
      log(`${what}: already there (webhook ${have.map((w) => w.id).join(', ')})`);
      skipped++;
      continue;
    }
    const result = await webhooks.create({ board: spec.board, url: urlFor(item, env, secrets), event: row.event, config: column ? { columnId: column } : undefined });
    if (apply) log(`${what}: created ${result?.id ?? '(no id)'}`);
    created++;
  }
  return { created, skipped };
}
