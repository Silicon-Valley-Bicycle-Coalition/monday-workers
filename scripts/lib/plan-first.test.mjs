import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PLANNED, applyRequested, operationName, planFirst, planSummary, planWebhooks } from './plan-first.mjs';

const recorder = () => {
  const calls = [];
  const graphql = async (query, variables) => {
    calls.push({ query, variables });
    return { boards: [{ columns: [{ id: 'c1', title: 'A' }] }] };
  };
  return { calls, graphql };
};

describe('applyRequested', () => {
  it('is true only with --apply', () => {
    assert.equal(applyRequested(['node', 'x.mjs', '123']), false);
    assert.equal(applyRequested(['node', 'x.mjs', '123', '--apply']), true);
    assert.equal(applyRequested(['node', 'x.mjs', '--apply-all']), false);
  });
});

describe('operationName', () => {
  it('names the first field, past variables and an alias', () => {
    assert.equal(operationName('mutation ($b: ID!) { create_column(board_id: $b) { id } }'), 'create_column');
    assert.equal(operationName('mutation { made: create_board(board_name: "x") { id } }'), 'create_board');
    assert.equal(operationName('query { boards { id } }'), 'boards');
  });
});

describe('planFirst', () => {
  it('sends reads and prints mutations without --apply', async () => {
    const { calls, graphql } = recorder();
    const lines = [];
    const g = planFirst(graphql, { apply: false, name: 'setup-x', log: (l) => lines.push(l) });
    const read = await g('query ($id: [ID!]) { boards(ids: $id) { columns { id title } } }', { id: ['1'] });
    assert.equal(read.boards[0].columns[0].id, 'c1');
    const made = await g('mutation ($board: ID!, $title: String!) { create_column(board_id: $board, title: $title) { id } }', { board: '1', title: 'Gift Size' });
    assert.equal(calls.length, 1);
    assert.equal(g.planned, 1);
    assert.deepEqual(lines, ['setup-x: would run create_column (board=1, title=Gift Size)']);
    assert.equal(`${made.create_column.id}`, PLANNED);
    assert.equal(JSON.stringify({ classification: { giftSize: made.create_column.id } }), `{"classification":{"giftSize":"${PLANNED}"}}`);
  });

  it('skips a read that depends on something a skipped mutation would have created', async () => {
    const { calls, graphql } = recorder();
    const g = planFirst(graphql, { apply: false, name: 'setup-x', log: () => {} });
    const board = await g('mutation { create_board(board_name: "x", board_kind: private) { id } }');
    const columns = await g('query ($id: [ID!]) { boards(ids: $id) { columns { id } } }', { id: [board.create_board.id] });
    const inline = await g(`query { boards(ids: [${board.create_board.id}]) { id } }`);
    assert.equal(calls.length, 0);
    assert.deepEqual([...columns.boards[0].columns], []);
    assert.equal(columns.boards.find((b) => b).name.length, 0);
    assert.equal(`${inline.boards[0].id}`, PLANNED);
  });

  it('cuts a long variable so the plan stays readable', async () => {
    const lines = [];
    const g = planFirst(async () => ({}), { apply: false, name: 'setup-x', log: (l) => lines.push(l) });
    await g('mutation ($d: JSON) { create_column(defaults: $d) { id } }', { d: 'x'.repeat(200) });
    assert.ok(lines[0].length < 140 && lines[0].endsWith('...)'));
  });

  it('sends everything with --apply', async () => {
    const { calls, graphql } = recorder();
    const g = planFirst(graphql, { apply: true, name: 'setup-x', log: () => assert.fail('nothing is planned') });
    await g('mutation { create_board(board_name: "x") { id } }');
    assert.equal(calls.length, 1);
    assert.equal(g.planned, 0);
  });
});

describe('planWebhooks', () => {
  const real = () => {
    const calls = [];
    return {
      calls,
      list: async (board) => { calls.push(['list', board]); return [{ id: '9', event: 'create_item' }]; },
      create: async (args) => { calls.push(['create', args]); return { id: '10' }; },
      remove: async (id) => { calls.push(['remove', id]); return { id }; },
    };
  };

  it('lists for real, and prints creates and deletes without the URL', async () => {
    const hooks = real();
    const lines = [];
    const planned = planWebhooks(hooks, { apply: false, name: 'setup-webhooks', log: (l) => lines.push(l) });
    assert.deepEqual(await planned.list('5'), [{ id: '9', event: 'create_item' }]);
    await planned.create({ board: '5', url: 'https://w.test/hook?secret=SHH', event: 'item_deleted' });
    await planned.remove('9', '(create_item) on board 5');
    assert.deepEqual(hooks.calls, [['list', '5']]);
    assert.equal(planned.planned, 2);
    assert.deepEqual(lines, ['setup-webhooks: would subscribe item_deleted on board 5', 'setup-webhooks: would delete webhook 9 (create_item) on board 5']);
    // A webhook the plan deleted is gone from later listings, as it would be after --apply.
    assert.deepEqual(await planned.list('5'), []);
    assert.ok(!lines.join('\n').includes('SHH'));
  });

  it('passes straight through with --apply', async () => {
    const hooks = real();
    const applied = planWebhooks(hooks, { apply: true, name: 'setup-webhooks' });
    await applied.remove('9');
    assert.deepEqual(hooks.calls, [['remove', '9']]);
  });
});

describe('planSummary', () => {
  it('says what to do next, and nothing after an apply', () => {
    const lines = [];
    const log = (l) => lines.push(l);
    planSummary('setup-x', false, 2, log);
    planSummary('setup-x', false, 1, log);
    planSummary('setup-x', false, 0, log);
    planSummary('setup-x', true, 0, log);
    assert.deepEqual(lines, [
      'setup-x: plan only, nothing was written. 2 changes above; re-run with --apply to make them.',
      'setup-x: plan only, nothing was written. 1 change above; re-run with --apply to make it.',
      'setup-x: nothing to change.',
    ]);
  });
});
