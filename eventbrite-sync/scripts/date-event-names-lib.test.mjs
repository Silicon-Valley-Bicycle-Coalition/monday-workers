import assert from 'node:assert/strict';
import { test } from 'vitest';
import { failureLine, planRenames } from './date-event-names-lib.mjs';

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
