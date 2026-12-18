import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IN_SCOPE } from './check-worker-flags.mjs';
import {
  QUEUES, queuesFor, dlqsFor, planWrites, parseArgs, applyCommand, applyRetention, readStatus, formatStatus, planRetention, statusOk,
  cfRunner, CF_CWD, RESUME_WAIT_MS, QUEUES_PER_PAGE, cfQueueState, queueDirectory, namespaceIds,
} from './flags.mjs';

const IDS = { production: 'prod-id', sandbox: 'sbx-id' };
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

// Every in-scope queue and DLQ in both envs, as `cf queues list` prints them: id `id-<name>`.
const ALL_QUEUES = IN_SCOPE.flatMap((w) => ['production', 'sandbox'].flatMap((env) => [...queuesFor(w, env), ...dlqsFor(w, env)]))
  .map((name) => ({ queue_id: `id-${name}`, queue_name: name, settings: { delivery_paused: false } }));
const listReply = (queues = ALL_QUEUES) => (args) => {
  const page = Number(args[args.indexOf('--page') + 1]);
  return ok(JSON.stringify(queues.slice((page - 1) * QUEUES_PER_PAGE, page * QUEUES_PER_PAGE)));
};
const isList = (args) => args[0] === 'queues' && args[1] === 'list';

// applyCommand's options for tests: no real wait, and the wait notice captured.
function noWait() {
  const notices = [];
  const sleeps = [];
  return { notices, sleeps, options: { sleep: async (ms) => { sleeps.push(ms); }, resumeWaitMs: 0, log: (line) => notices.push(line) } };
}
const NO_WAIT = noWait().options;

// Records every cf call but the queue list (answered from ALL_QUEUES unless `replies` answers it).
function recorder(fail = () => false, replies = (args) => (isList(args) ? listReply()(args) : ok())) {
  const calls = [];
  const runner = async (args) => {
    if (!isList(args)) calls.push(args.join(' '));
    return fail(args) ? { code: 1, stdout: '', stderr: 'boom' } : replies(args);
  };
  return { calls, runner };
}

describe('queue maps', () => {
  it('maps the production and sandbox queue names', () => {
    assert.deepEqual(queuesFor('mailchimp-sync', 'production'), ['mailchimp-sync-outbound', 'mailchimp-sync-inbound']);
    assert.deepEqual(queuesFor('funraise-sync', 'sandbox'), ['funraise-sync-writes-sandbox']);
    assert.deepEqual(dlqsFor('funraise-sync', 'sandbox'), ['funraise-sync-writes-sandbox-dlq']);
    assert.deepEqual(dlqsFor('funraise-sync', 'production'), ['funraise-sync-writes-dlq']);
    assert.deepEqual(queuesFor('bp-feedback-notify', 'production'), []);
    assert.deepEqual(queuesFor('report-digests', 'production'), []);
  });
  it('impact-attribution has no queues to pause', () => {
    assert.deepEqual(QUEUES['impact-attribution'], []);
  });
  it('covers every in-scope worker, and only those', () => {
    for (const worker of IN_SCOPE) assert.ok(Object.hasOwn(QUEUES, worker), worker);
    assert.deepEqual(Object.keys(QUEUES).sort(), [...IN_SCOPE].sort());
  });
});

describe('planWrites', () => {
  it('orders KV before pause and before resume', () => {
    assert.deepEqual(planWrites('funraise-sync', 'hold', 'production').map((s) => s.kind), ['kv-put', 'pause']);
    assert.deepEqual(planWrites('funraise-sync', 'on', 'production').map((s) => s.kind), ['kv-put', 'resume']);
    assert.deepEqual(planWrites('funraise-sync', 'off', 'production').map((s) => s.kind), ['kv-put', 'resume']);
  });
  it('writes the key and value, and touches every main queue', () => {
    const steps = planWrites('mailchimp-sync', 'hold', 'sandbox');
    assert.deepEqual(steps[0], { kind: 'kv-put', target: 'mailchimp-sync:writes', value: 'hold' });
    assert.deepEqual(steps.slice(1).map((s) => s.target), ['mailchimp-sync-outbound-sandbox', 'mailchimp-sync-inbound-sandbox']);
  });
  it('is just the KV write for a worker with no queues', () => {
    assert.deepEqual(planWrites('bp-feedback-notify', 'hold', 'production').map((s) => s.kind), ['kv-put']);
  });
});

describe('parseArgs', () => {
  it('parses writes, log, status and retention', () => {
    assert.deepEqual(parseArgs(['funraise-sync', 'writes', 'hold', '--env', 'production']), { command: 'set', workers: ['funraise-sync'], key: 'writes', value: 'hold', env: 'production' });
    assert.deepEqual(parseArgs(['funraise-sync', 'log', 'debug', '--env', 'sandbox']), { command: 'set', workers: ['funraise-sync'], key: 'log', value: 'debug', env: 'sandbox' });
    assert.deepEqual(parseArgs(['status', '--env', 'sandbox']), { command: 'status', env: 'sandbox' });
    assert.deepEqual(parseArgs(['retention', '--env', 'production']), { command: 'retention', env: 'production' });
  });
  it('expands all to every in-scope worker in order', () => {
    assert.deepEqual(parseArgs(['all', 'writes', 'on', '--env', 'production']).workers, IN_SCOPE);
  });
  it('rejects a missing or unknown --env', () => {
    assert.throws(() => parseArgs(['funraise-sync', 'writes', 'on']), /--env/);
    assert.throws(() => parseArgs(['funraise-sync', 'writes', 'on', '--env', 'staging']), /--env/);
    assert.throws(() => parseArgs(['status']), /--env/);
  });
  it('rejects an unknown worker, mode and log level', () => {
    assert.throws(() => parseArgs(['nope', 'writes', 'on', '--env', 'production']), /unknown worker/i);
    assert.throws(() => parseArgs(['funraise-sync', 'writes', 'maybe', '--env', 'production']), /on\|hold\|off/);
    assert.throws(() => parseArgs(['funraise-sync', 'log', 'loud', '--env', 'production']), /debug\|normal/);
    assert.throws(() => parseArgs(['funraise-sync', 'frob', 'on', '--env', 'production']), /usage/i);
  });
});

describe('applyCommand', () => {
  it('runs the KV put then the pause, with the namespace id', async () => {
    const { calls, runner } = recorder();
    const result = await applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'hold', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [
      'kv keys put funraise-sync:writes --namespace-id prod-id --body hold',
      'queues edit id-funraise-sync-writes --settings-delivery-paused',
    ]);
  });
  it('uses the sandbox namespace and mode for sandbox', async () => {
    const { calls, runner } = recorder();
    await applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'sandbox' }, IDS, runner, NO_WAIT);
    assert.deepEqual(calls, [
      'kv keys put funraise-sync:writes --namespace-id sbx-id --body on --mode sandbox',
      'queues edit id-funraise-sync-writes-sandbox --settings-delivery-paused=false --mode sandbox',
    ]);
  });
  it('log debug writes debug and normal writes normal, touching no queues', async () => {
    const { calls, runner } = recorder();
    await applyCommand({ workers: ['funraise-sync'], key: 'log', value: 'debug', env: 'production' }, IDS, runner, NO_WAIT);
    await applyCommand({ workers: ['funraise-sync'], key: 'log', value: 'normal', env: 'production' }, IDS, runner, NO_WAIT);
    assert.deepEqual(calls, [
      'kv keys put funraise-sync:log --namespace-id prod-id --body debug',
      'kv keys put funraise-sync:log --namespace-id prod-id --body normal',
    ]);
  });
  it('a failed step after a successful kv-put fails and names the mismatch', async () => {
    const { runner } = recorder((args) => args[1] === 'edit');
    const result = await applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.match(result.message, /funraise-sync:writes is now on/);
    assert.match(result.message, /funraise-sync-writes/);
    assert.match(result.message, /status/);
  });
  it('a failed kv-put fails without touching queues', async () => {
    const { calls, runner } = recorder((args) => args[0] === 'kv');
    const result = await applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.equal(calls.length, 1);
  });
  it('all runs every Worker past a failure, then reports each failure and the Workers done', async () => {
    const { calls, runner } = recorder((args) => args.some((a) => a.startsWith('donation-rollups:')));
    const result = await applyCommand({ workers: IN_SCOPE, key: 'writes', value: 'hold', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.deepEqual(result.done, IN_SCOPE.filter((w) => w !== 'donation-rollups'));
    assert.deepEqual(result.failures.map((f) => [f.worker, f.step]), [['donation-rollups', 'kv-put']]);
    // The failed Worker's queue was left alone (its KV write failed); every later Worker still ran.
    assert.ok(!calls.includes('queues edit id-donation-rollups-recompute --settings-delivery-paused'));
    assert.ok(calls.includes('queues edit id-eventbrite-sync-writes --settings-delivery-paused'));
    assert.ok(calls.includes('kv keys put report-digests:writes --namespace-id prod-id --body hold'));
    assert.match(result.message, /^1 of 16 Workers failed:/);
    assert.match(result.message, /donation-rollups: kv-put donation-rollups:writes failed \(boom\)/);
  });
  it('all reports a mid-worker queue failure with its KV/queue mismatch, and keeps going', async () => {
    const { calls, runner } = recorder((args) => args[2] === 'id-mailchimp-sync-outbound' || args[2] === 'id-quickbooks-sync-writes');
    const result = await applyCommand({ workers: IN_SCOPE, key: 'writes', value: 'hold', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map((f) => [f.worker, f.step, f.target]), [
      ['mailchimp-sync', 'pause', 'mailchimp-sync-outbound'],
      ['quickbooks-sync', 'pause', 'quickbooks-sync-writes'],
    ]);
    // mailchimp-sync stopped at its first queue; member-portal and later Workers still ran.
    assert.ok(!calls.includes('queues edit id-mailchimp-sync-inbound --settings-delivery-paused'));
    assert.ok(calls.includes('queues edit id-member-portal-letter-emails --settings-delivery-paused'));
    assert.ok(!result.done.includes('mailchimp-sync') && result.done.includes('report-digests'));
    assert.match(result.message, /mailchimp-sync:writes is now hold but pause of mailchimp-sync-outbound failed, so KV and the queue disagree/);
    assert.match(result.message, /quickbooks-sync:writes is now hold but pause of quickbooks-sync-writes failed/);
  });
  it('a queue that is not in the account is a failure for that Worker, not a skip', async () => {
    const others = ALL_QUEUES.filter((q) => q.queue_name !== 'funraise-sync-writes');
    const { calls, runner } = recorder(() => false, (args) => (isList(args) ? listReply(others)(args) : ok()));
    const result = await applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'hold', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.match(result.message, /queue funraise-sync-writes does not exist — create it \(deploy the Worker\) first/);
    assert.match(result.message, /KV and the queue disagree/);
    assert.equal(calls.length, 1, 'no edit is sent for a queue it could not find');
  });
  it('a failed queue list is a failure for that Worker, and the next Worker lists again', async () => {
    let lists = 0;
    const { runner } = recorder(() => false, (args) => {
      if (!isList(args)) return ok();
      lists++;
      return lists === 1 ? { code: 1, stdout: '', stderr: 'Authentication error' } : listReply()(args);
    });
    const result = await applyCommand({ workers: ['eventbrite-sync', 'funraise-sync'], key: 'writes', value: 'on', env: 'sandbox' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures.map((f) => f.target), ['eventbrite-sync-writes-sandbox']);
    assert.match(result.message, /cf queues list failed: Authentication error/);
    assert.deepEqual(result.done, ['funraise-sync']);
  });
  it('lists the queues once for a run of every Worker', async () => {
    let lists = 0;
    const { runner } = recorder(() => false, (args) => { if (isList(args)) { lists++; return listReply()(args); } return ok(); });
    const result = await applyCommand({ workers: IN_SCOPE, key: 'writes', value: 'hold', env: 'production' }, IDS, runner, NO_WAIT);
    assert.equal(result.ok, true);
    assert.equal(lists, Math.ceil(ALL_QUEUES.length / QUEUES_PER_PAGE));
  });
  it('on: waits after the KV put, before the first resume, and says so', async () => {
    const { calls, runner } = recorder();
    const wait = noWait();
    const order = [];
    const options = { ...wait.options, resumeWaitMs: 60_000, sleep: async (ms) => { order.push(`sleep ${ms}`); } };
    const result = await applyCommand({ workers: ['mailchimp-sync'], key: 'writes', value: 'on', env: 'production' }, IDS, async (args) => { if (!isList(args)) order.push(args.slice(0, 3).join(' ')); return runner(args); }, options);
    assert.equal(result.ok, true);
    assert.deepEqual(order, [
      'kv keys put',
      'sleep 60000',
      'queues edit id-mailchimp-sync-outbound',
      'queues edit id-mailchimp-sync-inbound',
    ]);
    assert.equal(calls.length, 3);
    assert.deepEqual(wait.notices, ['mailchimp-sync: waiting 60 s for mailchimp-sync:writes on to reach every KV cache before resuming its queues']);
    assert.equal(RESUME_WAIT_MS, 60_000);
  });
  it('does not wait for hold, off, log, a Worker with no queues, or after a failed KV put', async () => {
    const cases = [
      [{ workers: ['funraise-sync'], key: 'writes', value: 'hold', env: 'production' }, () => false],
      [{ workers: ['funraise-sync'], key: 'writes', value: 'off', env: 'production' }, () => false],
      [{ workers: ['funraise-sync'], key: 'log', value: 'debug', env: 'production' }, () => false],
      [{ workers: ['bp-feedback-notify'], key: 'writes', value: 'on', env: 'production' }, () => false],
      [{ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'production' }, (args) => args[0] === 'kv'],
    ];
    for (const [command, fail] of cases) {
      const wait = noWait();
      await applyCommand(command, IDS, recorder(fail).runner, wait.options);
      assert.deepEqual(wait.sleeps, [], JSON.stringify(command));
      assert.deepEqual(wait.notices, []);
    }
  });
  it('refuses placeholder namespace ids before running anything', async () => {
    const { calls, runner } = recorder();
    const ids = { production: 'REPLACE_WITH_FLAGS_KV_ID', sandbox: 'sbx-id' };
    await assert.rejects(
      applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'production' }, ids, runner, NO_WAIT),
      /FLAGS namespace id for production is a placeholder — create the namespace and fill it in member-portal\/cloudflare\.config\.ts first/,
    );
    assert.equal(calls.length, 0);
  });
  it('refuses a missing namespace id', async () => {
    const { runner } = recorder();
    await assert.rejects(
      applyCommand({ workers: ['funraise-sync'], key: 'writes', value: 'on', env: 'sandbox' }, { production: 'p', sandbox: null }, runner, NO_WAIT),
      /sandbox/,
    );
  });
});

describe('status', () => {
  const replies = (args) => {
    const key = args[3];
    if (key === 'funraise-sync:writes') return ok('on\n');
    if (key === 'funraise-sync:log') return ok('debug');
    if (key === 'mailchimp-sync:writes') return ok('hold');
    return { code: 1, stdout: '', stderr: 'Value not found' };
  };
  const states = {
    'funraise-sync-writes': { paused: true, backlog: 12 },
    'mailchimp-sync-outbound': { paused: true, backlog: 3 },
    'mailchimp-sync-inbound': { paused: null, backlog: null },
  };
  const queueState = (map = states, fallback = { paused: false, backlog: 0 }) => async (queue) => map[queue] ?? fallback;

  it('never writes, and marks an on-but-paused queue as a MISMATCH', async () => {
    const { calls, runner } = recorder(() => false, replies);
    const rows = await readStatus(['funraise-sync', 'mailchimp-sync'], IDS, 'production', runner, queueState());
    assert.ok(calls.every((c) => /^kv keys get \S+ --namespace-id prod-id --text$/.test(c)), calls.join('\n'));
    const funraise = rows[0];
    assert.equal(funraise.mode, 'on');
    assert.equal(funraise.log, 'debug');
    assert.deepEqual(funraise.queues, [{ queue: 'funraise-sync-writes', paused: true, backlog: 12 }]);
    assert.equal(funraise.mismatch, true);
    const mailchimp = rows[1];
    assert.equal(mailchimp.mode, 'hold');
    assert.equal(mailchimp.mismatch, false);
    assert.deepEqual(mailchimp.queues[1], { queue: 'mailchimp-sync-inbound', paused: null, backlog: null });
  });
  it('hold with a delivering queue is a mismatch; a missing key reads as off, log as normal', async () => {
    const { runner } = recorder(() => false, (args) => (args[3].endsWith(':writes') ? ok('hold') : { code: 1, stdout: '', stderr: 'Value not found' }));
    const [row] = await readStatus(['funraise-sync'], IDS, 'production', runner, queueState({}));
    assert.equal(row.mismatch, true);
    assert.equal(row.log, 'normal');
    const [unset] = await readStatus(['funraise-sync'], IDS, 'production', recorder(() => false, () => ({ code: 1, stdout: '', stderr: 'Value not found' })).runner, queueState({}));
    assert.equal(unset.mode, 'off');
    assert.equal(unset.mismatch, false);
  });
  it('shows ? for a log key that could not be read, not normal', async () => {
    const { runner } = recorder(() => false, (args) => (args[3].endsWith(':writes') ? ok('on') : { code: 1, stdout: '', stderr: 'Authentication error' }));
    const [row] = await readStatus(['funraise-sync'], IDS, 'production', runner, queueState({}));
    assert.equal(row.log, '?');
    assert.equal(statusOk([row]), false);
  });
  it('statusOk: false on any MISMATCH or ?, true when every value was read and agrees', () => {
    const good = { worker: 'a', mode: 'on', log: 'normal', queues: [{ queue: 'a-q', paused: false, backlog: 0 }], mismatch: false };
    assert.equal(statusOk([good, { ...good, worker: 'b', queues: [] }]), true);
    assert.equal(statusOk([{ ...good, mismatch: true }]), false);
    assert.equal(statusOk([{ ...good, mode: '?' }]), false);
    assert.equal(statusOk([{ ...good, log: '?' }]), false);
    assert.equal(statusOk([{ ...good, queues: [{ queue: 'a-q', paused: null, backlog: 0 }] }]), false);
    assert.equal(statusOk([{ ...good, queues: [{ queue: 'a-q', paused: false, backlog: null }] }]), false);
  });
  it('shows ?, missing and MISMATCH in the table', () => {
    const text = formatStatus([
      { worker: 'a', mode: 'on', log: 'normal', queues: [{ queue: 'a-q', paused: null, backlog: null }], mismatch: false },
      { worker: 'b', mode: 'on', log: 'debug', queues: [{ queue: 'b-q', paused: true, backlog: 2 }], mismatch: true },
      { worker: 'c', mode: 'off', log: 'normal', queues: [{ queue: 'c-q', paused: false, backlog: 0 }, { queue: 'c-r', paused: null, backlog: null, missing: true }], mismatch: false },
    ]);
    assert.match(text, /a-q \(\?, backlog \?\)/);
    assert.match(text, /b-q \(paused, backlog 2\)/);
    assert.match(text, /c-q \(delivering, backlog 0\)/);
    assert.match(text, /c-r \(missing, backlog \?\)/);
    assert.match(text, /b .*MISMATCH/);
    assert.doesNotMatch(text, /a .*MISMATCH/);
  });
});

describe('queueDirectory', () => {
  it('follows every page, and stops at a short page', async () => {
    const queues = Array.from({ length: 150 }, (_, i) => ({ queue_id: `id-${i}`, queue_name: `q-${i}`, settings: {} }));
    const calls = [];
    const runner = async (args) => { calls.push(args.join(' ')); return listReply(queues)(args); };
    const directory = queueDirectory(runner, 'sandbox');
    assert.equal((await directory.get('q-149')).queue_id, 'id-149');
    assert.equal(await directory.get('nope'), null);
    assert.deepEqual(calls, ['queues list --per-page 100 --page 1 --mode sandbox', 'queues list --per-page 100 --page 2 --mode sandbox']);
  });
  it('reads an envelope with result_info too', async () => {
    const runner = async () => ok(JSON.stringify({ success: true, result: [{ queue_id: 'a', queue_name: 'qa' }], result_info: { total_pages: 1 } }));
    assert.equal((await queueDirectory(runner, 'production').get('qa')).queue_id, 'a');
  });
  it('rejects a lookup when the list fails or prints no list, and lists again next time', async () => {
    let n = 0;
    const runner = async () => (++n === 1 ? { code: 1, stdout: '', stderr: 'denied' } : n === 2 ? ok('not json') : ok('[]'));
    const directory = queueDirectory(runner, 'production');
    await assert.rejects(directory.get('q'), /cf queues list failed: denied/);
    await assert.rejects(directory.get('q'), /printed no queue list/);
    assert.equal(await directory.get('q'), null);
  });
});

describe('cfQueueState', () => {
  const queues = [
    { queue_id: 'id-a', queue_name: 'q-a', settings: { delivery_paused: true } },
    { queue_id: 'id-b', queue_name: 'q-b', settings: {} },
  ];
  it('reads paused from the list and backlog_count from the metrics', async () => {
    const calls = [];
    const runner = async (args) => {
      calls.push(args.join(' '));
      if (isList(args)) return listReply(queues)(args);
      return ok(JSON.stringify(args[3] === 'id-a' ? { backlog_count: 7, backlog_bytes: 70 } : { result: { backlog_count: 0 } }));
    };
    const state = cfQueueState({ runner, env: 'sandbox' });
    assert.deepEqual(await state('q-a'), { paused: true, backlog: 7 });
    assert.deepEqual(await state('q-b'), { paused: false, backlog: 0 });
    assert.deepEqual(calls, ['queues list --per-page 100 --page 1 --mode sandbox', 'queues metrics get id-a --mode sandbox', 'queues metrics get id-b --mode sandbox']);
  });
  it('a queue that is not in the account reads as missing', async () => {
    const state = cfQueueState({ runner: async (args) => listReply(queues)(args), env: 'production' });
    assert.deepEqual(await state('nope'), { paused: null, backlog: null, missing: true });
  });
  it('a failed metrics call leaves the backlog unread (?), keeping paused', async () => {
    const runner = async (args) => (isList(args) ? listReply(queues)(args) : { code: 1, stdout: '', stderr: 'boom' });
    assert.deepEqual(await cfQueueState({ runner, env: 'production' })('q-a'), { paused: true, backlog: null });
  });
  it('a failed list reads as ? rather than throwing', async () => {
    const state = cfQueueState({ runner: async () => ({ code: 1, stdout: '', stderr: 'not logged in' }), env: 'production' });
    assert.deepEqual(await state('q-a'), { paused: null, backlog: null });
  });
});

describe('namespaceIds', () => {
  it('reads the FLAGS ids from member-portal/cloudflare.config.ts production and sandbox modes', async () => {
    const ids = await namespaceIds();
    assert.match(ids.production, /^[0-9a-f]{32}$/);
    assert.match(ids.sandbox, /^[0-9a-f]{32}$/);
    assert.notEqual(ids.production, ids.sandbox);
  });
});

describe('retention', () => {
  it('plans every main queue and DLQ', () => {
    assert.deepEqual(planRetention(['funraise-sync', 'bp-feedback-notify'], 'sandbox'), ['funraise-sync-writes-sandbox', 'funraise-sync-writes-sandbox-dlq']);
  });
  it('sets 14 days on each queue by id, and reports a missing queue', async () => {
    const { calls, runner } = recorder(() => false, (args) => (isList(args) ? listReply(ALL_QUEUES.filter((q) => q.queue_name !== 'funraise-sync-writes-sandbox-dlq'))(args) : ok()));
    const { lines, failed } = await applyRetention(planRetention(['funraise-sync'], 'sandbox'), 'sandbox', runner);
    assert.deepEqual(calls, ['queues edit id-funraise-sync-writes-sandbox --settings-message-retention-period 1209600 --mode sandbox']);
    assert.deepEqual(lines, ['ok   funraise-sync-writes-sandbox', 'FAIL funraise-sync-writes-sandbox-dlq (does not exist — create it (deploy the Worker) first)']);
    assert.equal(failed, 1);
  });
});

describe('cfRunner', () => {
  it('runs from member-portal/, so its pinned cf and cloudflare.config.ts are used', async () => {
    const result = await cfRunner([], { command: [process.execPath, '-e', 'process.stdout.write(process.cwd())'] });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, CF_CWD);
    assert.match(CF_CWD, /member-portal$/);
  });
  it('kills a call that runs past the timeout and reports code 1, timed out', async () => {
    const started = Date.now();
    const result = await cfRunner(['queues', 'list'], { timeoutMs: 100, command: [process.execPath, '-e', 'setTimeout(() => {}, 10000)'] });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /cf queues list timed out/);
    assert.ok(Date.now() - started < 5000);
  });
});
