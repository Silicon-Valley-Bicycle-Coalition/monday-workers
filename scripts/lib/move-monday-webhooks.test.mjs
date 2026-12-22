import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ANY_COLUMN, WORKERS, columnOf, matching, moveOne, newUrl } from './move-monday-webhooks.mjs';
import { CONFIG_FILE, bindingsOfType, loadConfig } from './cloudflare-config.mjs';
import { allWorkers } from './create-app-webhooks.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readConfig = (worker, file) => JSON.parse(readFileSync(join(ROOT, worker, 'config', file), 'utf8'));

function fakeWebhooks(initial, { removeReturns = (id) => ({ id }) } = {}) {
  const hooks = [...initial];
  const calls = [];
  let next = 1000;
  return {
    calls,
    hooks,
    async list(board) {
      calls.push(['list', board]);
      return hooks.filter((w) => w.board_id === board);
    },
    async create(args) {
      calls.push(['create', args]);
      const w = { id: String(next++), board_id: args.board, event: args.event, config: args.config ? `{"columnId" => "${args.config.columnId}"}` : null };
      hooks.push(w);
      return { id: w.id };
    },
    async remove(id) {
      calls.push(['remove', String(id)]);
      return removeReturns(String(id));
    },
  };
}

test('matching: by event and quoted column id', () => {
  const hooks = [
    { id: '1', event: 'change_specific_column_value', config: '{"columnId" => "color_a"}' },
    { id: '2', event: 'change_specific_column_value', config: '{"columnId" => "color_ab"}' },
    { id: '3', event: 'create_item', config: null },
    { id: '4', event: 'create_item', config: '{"columnId" => "x"}' },
  ];
  assert.deepEqual(matching(hooks, { event: 'change_specific_column_value', columnId: 'color_a' }).map((w) => w.id), ['1']);
  assert.deepEqual(matching(hooks, { event: 'create_item', columnId: null }).map((w) => w.id), ['3']);
});

test('columnOf: reads Monday\'s config text and JSON', () => {
  assert.equal(columnOf('{"columnId" => "color_a"}'), 'color_a');
  assert.equal(columnOf('{"columnId":"file_b"}'), 'file_b');
  assert.equal(columnOf(null), null);
});

test('moveOne: any column keeps the old webhook\'s column', async () => {
  const fake = fakeWebhooks([
    { id: '7', board_id: '5', event: 'change_specific_column_value', config: '{"columnId" => "color_p"}' },
    { id: '8', board_id: '5', event: 'create_item', config: null },
  ]);
  const result = await moveOne(fake, { label: 'b', board: '5', event: 'change_specific_column_value', columnId: ANY_COLUMN }, 'https://new/x');
  assert.equal(result.status, 'moved');
  assert.deepEqual(fake.calls[1][1].config, { columnId: 'color_p' });
  assert.deepEqual(fake.calls[2], ['remove', '7']);
});

test('newUrl: joins host and path and encodes the secret', () => {
  assert.equal(newUrl('https://h.example/', '/webhooks/x', 'a&b'), 'https://h.example/webhooks/x?secret=a%26b');
});

test('moveOne: creates the new webhook before deleting the old one', async () => {
  const fake = fakeWebhooks([{ id: '7', board_id: '5', event: 'create_item', config: null }]);
  const result = await moveOne(fake, { label: 'b', board: '5', event: 'create_item', columnId: null }, 'https://new/x?secret=s');
  assert.equal(result.status, 'moved');
  assert.deepEqual(fake.calls.map((c) => c[0]), ['list', 'create', 'remove']);
  assert.equal(fake.calls[1][1].url, 'https://new/x?secret=s');
  assert.equal(fake.calls[1][1].config, undefined);
  assert.deepEqual(fake.calls[2], ['remove', '7']);
});

test('moveOne: passes the column as config', async () => {
  const fake = fakeWebhooks([{ id: '7', board_id: '5', event: 'change_specific_column_value', config: '{"columnId" => "file_x"}' }]);
  await moveOne(fake, { label: 'b', board: '5', event: 'change_specific_column_value', columnId: 'file_x' }, 'https://new/x');
  assert.deepEqual(fake.calls[1][1].config, { columnId: 'file_x' });
});

test('moveOne: creates nothing when no webhook is there', async () => {
  const fake = fakeWebhooks([]);
  const result = await moveOne(fake, { label: 'b', board: '5', event: 'create_item', columnId: null }, 'https://new/x');
  assert.equal(result.status, 'none');
  assert.deepEqual(fake.calls.map((c) => c[0]), ['list']);
});

test('moveOne: stops when more than one webhook matches', async () => {
  const fake = fakeWebhooks([
    { id: '7', board_id: '5', event: 'create_item', config: null },
    { id: '8', board_id: '5', event: 'create_item', config: null },
  ]);
  const result = await moveOne(fake, { label: 'b', board: '5', event: 'create_item', columnId: null }, 'https://new/x');
  assert.deepEqual(result, { status: 'ambiguous', ids: ['7', '8'] });
  assert.deepEqual(fake.calls.map((c) => c[0]), ['list']);
});

test('moveOne: reports an old webhook Monday would not delete', async () => {
  const fake = fakeWebhooks([{ id: '7', board_id: '5', event: 'create_item', config: null }], { removeReturns: () => null });
  const result = await moveOne(fake, { label: 'b', board: '5', event: 'create_item', columnId: null }, 'https://new/x');
  assert.equal(result.status, 'old-left');
  assert.equal(result.old, '7');
});

test('moveOne: a failed create leaves the old webhook alone', async () => {
  const fake = fakeWebhooks([{ id: '7', board_id: '5', event: 'create_item', config: null }]);
  fake.create = async () => {
    throw new Error('challenge failed');
  };
  await assert.rejects(moveOne(fake, { label: 'b', board: '5', event: 'create_item', columnId: null }, 'https://new/x'));
  assert.equal(fake.calls.some((c) => c[0] === 'remove'), false);
});

test('WORKERS: every spec reads real ids from both configs', () => {
  for (const [worker, def] of Object.entries(WORKERS)) {
    for (const file of ['sandbox.json', 'svbc.json']) {
      const specs = def.specs(readConfig(worker, file));
      assert.ok(specs.length > 0, `${worker} ${file}`);
      for (const spec of specs) {
        assert.match(spec.board, /^\d+$/, `${worker} ${file} ${spec.label}`);
        assert.ok(spec.path ?? def.path, `${worker} ${spec.label} has a path`);
        if (spec.event === 'change_specific_column_value' && spec.columnId !== ANY_COLUMN) assert.match(spec.columnId, /^[a-z]+_\w+$/, `${worker} ${file} ${spec.label}`);
      }
    }
  }
});

// --env production deploys the config's default mode; --env sandbox its sandbox mode.
const modeOf = (env) => (env === 'sandbox' ? 'sandbox' : 'production');
const configOf = (worker, env) => loadConfig(join(ROOT, worker, CONFIG_FILE), modeOf(env));

// allWorkers(): WORKERS and dtd-sync, every Worker scripts/move-monday-webhooks.mjs can move.
test('WORKERS: each default host is a Custom Domain of that Worker\'s cloudflare.config.ts in its mode', async () => {
  for (const [worker, def] of Object.entries(allWorkers())) {
    for (const [env, host] of Object.entries(def.hosts)) {
      const domains = (await configOf(worker, env)).worker.domains ?? [];
      assert.ok(domains.includes(new URL(host).host), `${worker}: ${host} not in ${worker}/${CONFIG_FILE} --mode ${modeOf(env)} worker.domains`);
    }
  }
});

test('WORKERS: every default host is under the broker\'s WEBHOOK_URL_PREFIXES for its environment', async () => {
  const prefixesFor = async (env) => {
    const binding = bindingsOfType(await configOf('monday-auth', env), 'text').find(([name]) => name === 'WEBHOOK_URL_PREFIXES');
    assert.ok(binding, `monday-auth/${CONFIG_FILE} --mode ${modeOf(env)}: no WEBHOOK_URL_PREFIXES text binding`);
    return binding[1].value.split(',');
  };
  for (const env of ['production', 'sandbox']) {
    const prefixes = await prefixesFor(env);
    for (const [worker, def] of Object.entries(allWorkers())) {
      const host = def.hosts[env];
      assert.ok(prefixes.some((p) => p.startsWith(`${host}/webhooks/monday/`)), `${worker}: ${host} not in ${env} WEBHOOK_URL_PREFIXES`);
    }
  }
});
