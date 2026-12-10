import assert from 'node:assert/strict';
import { test } from 'vitest';
import { failureLine, parseArgs, planRenames } from './date-event-names-lib.mjs';

const item = (over = {}) => ({ itemId: '1', name: 'Bike Safety 101', state: 'active', eventbriteId: '9001', date: '2026-12-12', ...over });

test('renames an active Eventbrite item that has a date', () => {
  assert.deepEqual(planRenames([item()]), [{ itemId: '1', name: '2026-12-12 Bike Safety 101' }]);
});

test('uses the day of a date that carries a time', () => {
  assert.deepEqual(planRenames([item({ date: '2026-12-12 09:30:00' })]), [{ itemId: '1', name: '2026-12-12 Bike Safety 101' }]);
});

test('skips items with no Eventbrite id, no date, an unreadable date, or that are not active', () => {
  assert.deepEqual(planRenames([
    item({ itemId: '1', eventbriteId: '' }),
    item({ itemId: '2', eventbriteId: '  ' }),
    item({ itemId: '3', date: '' }),
    item({ itemId: '4', date: 'soon' }),
    item({ itemId: '5', state: 'archived' }),
    item({ itemId: '6', state: 'deleted' }),
  ]), []);
});

test('the failure line names the item and error kind, never the message', () => {
  const err = Object.assign(new Error('Cannot rename to "2026-12-12 Secret Name"'), { name: 'MondayApiError', code: 'ColumnValueException', httpStatus: 200 });
  const line = failureLine('42', err);
  assert.equal(line, 'item 42 failed: MondayApiError, code ColumnValueException, http 200');
  assert.ok(!line.includes('Secret'));
  assert.equal(failureLine('7', new Error('x')), 'item 7 failed: Error');
});

test('skips an already-dated name, so a re-run plans nothing', () => {
  assert.deepEqual(planRenames([item({ name: '2026-12-12 Bike Safety 101' })]), []);
  const [first] = planRenames([item()]);
  assert.deepEqual(planRenames([item({ name: first.name })]), []);
});

test('parseArgs: a dry run against production unless told otherwise', () => {
  assert.deepEqual(parseArgs([]), { apply: false, configFile: 'svbc.json', limit: Infinity, pauseMs: 100 });
  assert.equal(parseArgs(['--dry-run']).apply, false);
});

test('parseArgs: writes only with --apply, and never when --dry-run is also given', () => {
  assert.equal(parseArgs(['--apply']).apply, true);
  assert.equal(parseArgs(['--apply', '--dry-run']).apply, false);
});

test('parseArgs: --env takes production or sandbox only', () => {
  assert.equal(parseArgs(['--env', 'production']).configFile, 'svbc.json');
  assert.equal(parseArgs(['--env', 'sandbox', '--limit', '5', '--pause-ms', '0']).configFile, 'sandbox.json');
  assert.deepEqual(parseArgs(['--env', 'sandbox', '--limit', '5', '--pause-ms', '0']), { apply: false, configFile: 'sandbox.json', limit: 5, pauseMs: 0 });
  assert.match(parseArgs(['--env', 'prod']).error, /^usage: /);
  assert.match(parseArgs(['--env', 'Sandbox']).error, /^usage: /);
  assert.match(parseArgs(['--env']).error, /--env needs a value/);
});

test('parseArgs: rejects a limit or pause that is not a number', () => {
  assert.match(parseArgs(['--limit', 'lots']).error, /^usage: /);
  assert.match(parseArgs(['--pause-ms', '-1']).error, /^usage: /);
});
