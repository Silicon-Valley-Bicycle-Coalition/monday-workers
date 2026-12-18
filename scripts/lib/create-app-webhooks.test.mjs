import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allSpecs, planRows, columnFor, urlFor, createAll } from './create-app-webhooks.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const sandbox = (worker) => JSON.parse(readFileSync(join(ROOT, worker, 'config', 'sandbox.json'), 'utf8'));
const cfg = (col) => `{"columnId" => "${col}"}`;
const secrets = {
  DONATION_ROLLUPS_MONDAY_WEBHOOK_SECRET: 'r s',
  PROMOTE_WEBHOOK_SECRET: 'p',
  MAILCHIMP_SYNC_MONDAY_WEBHOOK_SECRET: 'm',
  BENEVITY_WEBHOOK_SECRET: 'b',
};

// The shape delete-app-webhooks saved for the sandbox on 2026-12-17: 16 webhooks.
function savedSandbox() {
  const rollups = sandbox('donation-rollups');
  const reclass = sandbox('people-reclassification');
  const mailchimp = sandbox('mailchimp-sync');
  const benevity = sandbox('benevity-import').benevityImport.uploadsBoard;
  const benevityBoard = String(sandbox('benevity-import').monday.boards.benevityUploads);
  const dtd = sandbox('dtd-sync').dtdSyncBoard;
  const rows = [];
  let id = 1;
  const add = (board, event, config = null) => rows.push({ board: String(board), workers: [], id: String(id++), event, config });
  const donations = rollups.donationRollups.donationBoards[0].boardId;
  for (const e of ['create_item', 'change_column_value', 'item_deleted', 'item_archived', 'item_restored']) add(donations, e);
  for (const e of ['create_item', 'change_column_value', 'item_deleted', 'item_restored']) add(rollups.affiliations.boardId, e);
  add(mailchimp.monday.donorsBoardId, 'create_item', '{}');
  add(mailchimp.monday.donorsBoardId, 'change_column_value', '{}');
  add(reclass.boards.live.boardId, 'change_specific_column_value', cfg('color_mm8s5aw9'));
  add(reclass.boards.historical.boardId, 'change_specific_column_value', cfg('color_mm8swha2'));
  add(benevityBoard, 'change_specific_column_value', cfg(benevity.fileColumn));
  add(benevityBoard, 'change_specific_column_value', cfg(benevity.retry.column));
  add(dtd.boardId, 'change_specific_column_value', cfg(dtd.fromDtd));
  return rows;
}

test('every saved sandbox webhook matches exactly one Worker', () => {
  const rows = savedSandbox();
  assert.equal(rows.length, 16);
  const { plan, errors } = planRows(rows, allSpecs(sandbox));
  assert.equal(errors, undefined);
  const counts = {};
  for (const { spec } of plan) counts[spec.worker] = (counts[spec.worker] ?? 0) + 1;
  assert.deepEqual(counts, { 'donation-rollups': 9, 'mailchimp-sync': 2, 'people-reclassification': 2, 'benevity-import': 2, 'dtd-sync': 1 });
});

test('a row that matches nothing stops the plan', () => {
  const rows = [...savedSandbox(), { board: '999', id: 'x', event: 'create_item', config: null }];
  const { plan, errors } = planRows(rows, allSpecs(sandbox));
  assert.equal(plan, undefined);
  assert.match(errors[0], /webhook x .* matches no Worker/);
});

test('a row that matches two specs stops the plan', () => {
  const specs = [
    { worker: 'a', board: '1', event: 'create_item', columnId: null },
    { worker: 'b', board: '1', event: 'create_item', columnId: null },
  ];
  const { errors } = planRows([{ board: '1', id: '7', event: 'create_item', config: null }], specs);
  assert.match(errors[0], /matches 2 specs \(a, b\)/);
});

test('URLs: secret in the query, benevity path per column, dtd-sync without a secret', () => {
  const { plan } = planRows(savedSandbox(), allSpecs(sandbox));
  const urls = plan.map((item) => urlFor(item, 'sandbox', secrets));
  assert.ok(urls.includes('https://rollups.workers.sandbox.bikesiliconvalley.org/webhooks/monday/donations?secret=r%20s'));
  assert.ok(urls.includes('https://reclassify.workers.sandbox.bikesiliconvalley.org/webhooks/monday/promote?secret=p'));
  assert.ok(urls.includes('https://email.sandbox.bikesiliconvalley.org/webhooks/monday/donors?secret=m'));
  assert.ok(urls.includes('https://benevity.workers.sandbox.bikesiliconvalley.org/webhooks/monday/benevity-upload?secret=b'));
  assert.ok(urls.includes('https://benevity.workers.sandbox.bikesiliconvalley.org/webhooks/monday/benevity-retry?secret=b'));
  assert.ok(urls.includes('https://svbc-dtd-sync-sandbox.svbc-account.workers.dev/webhooks/monday/dtd-export'));
});

test('a missing secret names its variable', () => {
  const { plan } = planRows(savedSandbox(), allSpecs(sandbox));
  const item = plan.find(({ spec }) => spec.worker === 'mailchimp-sync');
  assert.throws(() => urlFor(item, 'sandbox', {}), /MAILCHIMP_SYNC_MONDAY_WEBHOOK_SECRET/);
});

test('dtd-sync has no production host yet', () => {
  const { plan } = planRows(savedSandbox(), allSpecs(sandbox));
  const item = plan.find(({ spec }) => spec.worker === 'dtd-sync');
  assert.throws(() => urlFor(item, 'production', secrets), /no production host/);
});

test('columnFor keeps the saved column, and none for a board-wide event', () => {
  assert.equal(columnFor({ config: cfg('color_x') }, { columnId: '*' }), 'color_x');
  assert.equal(columnFor({ config: cfg('file_y') }, { columnId: 'file_y' }), 'file_y');
  assert.equal(columnFor({ config: '{}' }, { columnId: null }), null);
});

test('createAll creates what is missing and skips what is there', async () => {
  const { plan } = planRows(savedSandbox(), allSpecs(sandbox));
  const dtd = sandbox('dtd-sync').dtdSyncBoard;
  const made = [];
  const webhooks = {
    list: async (board) => (board === String(dtd.boardId) ? [{ id: '55', event: 'change_specific_column_value', config: cfg(dtd.fromDtd) }] : []),
    create: async (args) => {
      made.push(args);
      return { id: String(100 + made.length) };
    },
  };
  const lines = [];
  const result = await createAll(webhooks, plan, 'sandbox', secrets, { log: (l) => lines.push(l) });
  assert.deepEqual(result, { created: 15, skipped: 1 });
  const reclass = made.find((m) => m.url.includes('/promote') && m.board === String(sandbox('people-reclassification').boards.live.boardId));
  assert.deepEqual(reclass.config, { columnId: 'color_mm8s5aw9' });
  assert.equal(made.find((m) => m.event === 'item_archived').config, undefined);
  assert.ok(lines.every((l) => !l.includes('secret=')), 'no URL in the log');
});
