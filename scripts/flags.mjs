#!/usr/bin/env node
// Operator CLI for the write switch (docs/superpowers/specs/2026-10-26-write-switch-design.md).
//
//   node scripts/flags.mjs <worker|all> writes <on|hold|off> --env <production|sandbox>
//   node scripts/flags.mjs <worker|all> log <debug|normal>   --env <production|sandbox>
//   node scripts/flags.mjs status    --env <production|sandbox>
//   node scripts/flags.mjs retention --env <production|sandbox>
//
// Order matters: KV is written first, then the Worker's main queues are paused (hold) or resumed
// (on/off), so a consumer never sees a delivered message while KV still says `hold`. Before a
// resume for `on` it waits out the KV edge cache (RESUME_WAIT_MS), so a consumer reading a cached
// `hold` doesn't bounce the first resumed batch back into retries. DLQs are never paused. The FLAGS
// namespace ids are read from member-portal/cloudflare.config.ts (its production and sandbox
// modes); cf runs from member-portal/, so its pinned cf and that config's account are the ones
// used, with `--mode sandbox` for --env sandbox. cf's queue commands take a queue's id, not its
// name, so each run lists the account's queues once and looks the names up there.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_SCOPE, flagsIdIn } from './check-worker-flags.mjs';
import { CONFIG_FILE, loadConfig } from './lib/cloudflare-config.mjs';

const ENVS = ['production', 'sandbox'];
const MODES = ['on', 'hold', 'off'];
const LOG_LEVELS = ['debug', 'normal'];
const RETENTION_SECS = 1209600; // 14 days
const FLAGS_SOURCE = `member-portal/${CONFIG_FILE}`;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CF_CWD = join(ROOT, 'member-portal');
// Twice the FLAGS reads' cacheTtl (30 s): a flip has reached every warm location by then.
export const RESUME_WAIT_MS = 60_000;
export const CF_TIMEOUT_MS = 120_000;
export const QUEUES_PER_PAGE = 100;
const USAGE = `usage:
  flags.mjs <worker|all> writes <on|hold|off> --env <production|sandbox>
  flags.mjs <worker|all> log <debug|normal> --env <production|sandbox>
  flags.mjs status --env <production|sandbox>
  flags.mjs retention --env <production|sandbox>`;

// Main queues per Worker (production names).
export const QUEUES = {
  'benevity-import': ['benevity-import-writes'],
  'bp-feedback-notify': [],
  'contact-roles': [],
  'donation-rollups': ['donation-rollups-recompute'],
  'dtd-sync': ['dtd-sync-exports'],
  'eventbrite-sync': ['eventbrite-sync-writes'],
  'funraise-sync': ['funraise-sync-writes'],
  'impact-attribution': [], // cron-only: no queues to pause
  'mailchimp-sync': ['mailchimp-sync-outbound', 'mailchimp-sync-inbound'],
  'member-portal': ['member-portal-change-requests', 'member-portal-letter-emails'],
  'monday-backup': [],
  'nearby-search': ['nearby-search-writes'],
  'people-reclassification': [],
  'quickbooks-sync': ['quickbooks-sync-writes'],
  'report-digests': [],
  'sponsor-outreach': ['sponsor-outreach-builds'],
  'zoom-phone-sync': ['zoom-phone-sync-writes'],
};

export const queuesFor = (worker, env) =>
  (QUEUES[worker] ?? []).map((queue) => (env === 'sandbox' ? `${queue}-sandbox` : queue));
export const dlqsFor = (worker, env) => queuesFor(worker, env).map((queue) => `${queue}-dlq`);

// KV first, then pause (hold) or resume (on/off) every main queue.
export function planWrites(worker, mode, env) {
  const kind = mode === 'hold' ? 'pause' : 'resume';
  return [
    { kind: 'kv-put', target: `${worker}:writes`, value: mode },
    ...queuesFor(worker, env).map((queue) => ({ kind, target: queue })),
  ];
}

// Every main queue and DLQ, by name; each is set to RETENTION_SECS.
export function planRetention(workers, env) {
  return workers.flatMap((worker) => [...queuesFor(worker, env), ...dlqsFor(worker, env)]);
}

export function parseArgs(argv) {
  const args = [...argv];
  let env = null;
  const envAt = args.indexOf('--env');
  if (envAt !== -1) {
    env = args[envAt + 1] ?? null;
    args.splice(envAt, 2);
  }
  if (!ENVS.includes(env)) throw new Error(`--env is required and must be production or sandbox\n${USAGE}`);

  const [first, key, value, ...rest] = args;
  if ((first === 'status' || first === 'retention') && args.length === 1) return { command: first, env };
  if (rest.length > 0 || value === undefined) throw new Error(`usage error\n${USAGE}`);
  if (first !== 'all' && !IN_SCOPE.includes(first)) throw new Error(`unknown worker "${first}" (expected all or one of ${IN_SCOPE.join(', ')})`);
  if (key === 'writes' && !MODES.includes(value)) throw new Error('writes mode must be on|hold|off');
  if (key === 'log' && !LOG_LEVELS.includes(value)) throw new Error('log level must be debug|normal');
  if (key !== 'writes' && key !== 'log') throw new Error(`usage error\n${USAGE}`);
  return { command: 'set', workers: first === 'all' ? [...IN_SCOPE] : [first], key, value, env };
}

function namespaceId(ids, env) {
  const id = ids[env];
  if (!id || id.startsWith('REPLACE_WITH')) {
    throw new Error(`FLAGS namespace id for ${env} is a placeholder — create the namespace and fill it in ${FLAGS_SOURCE} first`);
  }
  return id;
}

// The FLAGS namespace id of each --env, from member-portal's production and sandbox modes.
export async function namespaceIds(root = ROOT) {
  const file = join(root, FLAGS_SOURCE);
  return {
    production: flagsIdIn(await loadConfig(file, 'production')),
    sandbox: flagsIdIn(await loadConfig(file, 'sandbox')),
  };
}

// cf picks the account from member-portal's cloudflare.config.ts; --env sandbox evaluates its sandbox mode.
export const modeArgs = (env) => (env === 'sandbox' ? ['--mode', 'sandbox'] : []);

export const kvPutArgs = (key, value, id, env) => ['kv', 'keys', 'put', key, '--namespace-id', id, '--body', value, ...modeArgs(env)];
export const kvGetArgs = (key, id, env) => ['kv', 'keys', 'get', key, '--namespace-id', id, '--text', ...modeArgs(env)];
export const deliveryArgs = (queueId, paused, env) => ['queues', 'edit', queueId, paused ? '--settings-delivery-paused' : '--settings-delivery-paused=false', ...modeArgs(env)];
export const retentionArgs = (queueId, env) => ['queues', 'edit', queueId, '--settings-message-retention-period', String(RETENTION_SECS), ...modeArgs(env)];

// cf prints a list's `result` array; an envelope ({ result, result_info }) is read too.
function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}
const resultOf = (body) => (body && typeof body === 'object' && !Array.isArray(body) && 'result' in body ? body.result : body);

/**
 * The account's queues by name, listed once per run (`cf queues list`, every page). Returns
 * `{ get(name) => Promise<queue | null> }`, where a queue is the API's object (queue_id,
 * queue_name, settings). A failed list rejects every lookup with the reason, and the next
 * lookup lists again.
 */
export function queueDirectory(runner, env) {
  let listing = null;
  const load = async () => {
    const queues = new Map();
    for (let page = 1; ; page++) {
      const result = await runner(['queues', 'list', '--per-page', String(QUEUES_PER_PAGE), '--page', String(page), ...modeArgs(env)]);
      if (result.code !== 0) throw new Error(`cf queues list failed: ${(result.stderr || result.stdout || '').trim()}`);
      const body = parseJson(result.stdout);
      const rows = resultOf(body);
      if (!Array.isArray(rows)) throw new Error('cf queues list printed no queue list');
      for (const q of rows) if (q?.queue_name) queues.set(q.queue_name, q);
      const pages = body?.result_info?.total_pages;
      if (rows.length < QUEUES_PER_PAGE || (pages !== undefined && page >= pages)) break;
    }
    return queues;
  };
  return {
    async get(name) {
      try {
        listing ??= load();
        return (await listing).get(name) ?? null;
      } catch (error) {
        listing = null;
        throw error;
      }
    },
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs a `set` command for every Worker in turn. A Worker whose step fails stops there (the rest of
 * its steps are not run), but the next Worker still runs; the result lists every failure. A queue
 * that isn't in the account is a failure, never a skip: the Worker's queues exist once it has been
 * deployed, and the runbook creates them before any key is set. Options: `sleep` and
 * `resumeWaitMs` (tests pass 0), `log` for the wait notice, and `queues` (a queueDirectory).
 */
export async function applyCommand({ workers, key, value, env }, ids, runner, { sleep = defaultSleep, resumeWaitMs = RESUME_WAIT_MS, log = console.log, queues = queueDirectory(runner, env) } = {}) {
  const id = namespaceId(ids, env);
  const done = [];
  const failures = [];
  for (const worker of workers) {
    const steps = key === 'writes'
      ? planWrites(worker, value, env)
      : [{ kind: 'kv-put', target: `${worker}:log`, value }];
    let kvWritten = false;
    let waited = false;
    let failed = false;
    for (const step of steps) {
      if (step.kind === 'resume' && value === 'on' && kvWritten && !waited) {
        log(`${worker}: waiting ${Math.round(resumeWaitMs / 1000)} s for ${worker}:writes on to reach every KV cache before resuming its queues`);
        await sleep(resumeWaitMs);
        waited = true;
      }
      let cause = null;
      if (step.kind === 'kv-put') {
        const result = await runner(kvPutArgs(step.target, step.value, id, env));
        if (result.code !== 0) cause = (result.stderr || result.stdout || '').trim();
      } else {
        let queue = null;
        try {
          queue = await queues.get(step.target);
          if (!queue) cause = `queue ${step.target} does not exist — create it (deploy the Worker) first`;
        } catch (error) {
          cause = error.message;
        }
        if (queue) {
          const result = await runner(deliveryArgs(queue.queue_id, step.kind === 'pause', env));
          if (result.code !== 0) cause = (result.stderr || result.stdout || '').trim();
        }
      }
      if (cause !== null) {
        const mismatch = kvWritten
          ? ` ${worker}:${key} is now ${value} but ${step.kind} of ${step.target} failed, so KV and the queue disagree — fix and rerun, then check \`flags.mjs status --env ${env}\`.`
          : '';
        failures.push({ worker, step: step.kind, target: step.target, message: `${worker}: ${step.kind} ${step.target} failed (${cause}).${mismatch}` });
        failed = true;
        break;
      }
      if (step.kind === 'kv-put') kvWritten = true;
    }
    if (!failed) done.push(worker);
  }
  if (failures.length === 0) return { ok: true, done, failures, message: `${key} ${value} applied to ${done.join(', ')} (${env})` };
  return {
    ok: false,
    done,
    failures,
    message: [
      `${failures.length} of ${workers.length} Worker${workers.length === 1 ? '' : 's'} failed:`,
      ...failures.map((f) => `  ${f.message}`),
      done.length ? `Applied: ${done.join(', ')}.` : 'Applied to none.',
    ].join('\n'),
  };
}

// Sets RETENTION_SECS on each queue; returns one line per queue and the failure count.
export async function applyRetention(names, env, runner, queues = queueDirectory(runner, env)) {
  const lines = [];
  let failed = 0;
  for (const name of names) {
    let cause = null;
    try {
      const queue = await queues.get(name);
      if (!queue) cause = 'does not exist — create it (deploy the Worker) first';
      else {
        const result = await runner(retentionArgs(queue.queue_id, env));
        if (result.code !== 0) cause = (result.stderr || result.stdout || '').trim();
      }
    } catch (error) {
      cause = error.message;
    }
    lines.push(cause === null ? `ok   ${name}` : `FAIL ${name} (${cause})`);
    if (cause !== null) failed++;
  }
  return { lines, failed };
}

// Queue state: paused is the queue's `settings.delivery_paused` from the queues list, backlog is
// `backlog_count` from `cf queues metrics get <queue id>`.

/**
 * Returns `(queueName) => Promise<{ paused, backlog, missing? }>` for one status run: one queues
 * list, one metrics call per queue. Anything it can't read comes back as null (`?`).
 */
export function cfQueueState({ runner, env, queues = queueDirectory(runner, env) }) {
  return async (name) => {
    let queue;
    try {
      queue = await queues.get(name);
    } catch {
      return { paused: null, backlog: null };
    }
    if (!queue) return { paused: null, backlog: null, missing: true };
    const paused = queue.settings?.delivery_paused === true;
    const result = await runner(['queues', 'metrics', 'get', queue.queue_id, ...modeArgs(env)]);
    const count = result.code === 0 ? resultOf(parseJson(result.stdout))?.backlog_count : undefined;
    return { paused, backlog: Number.isFinite(count) ? count : null };
  };
}

export async function readStatus(workers, ids, env, runner, queueState) {
  const id = namespaceId(ids, env);
  const getKey = async (key) => {
    const result = await runner(kvGetArgs(key, id, env));
    if (result.code === 0) return result.stdout.trim();
    return /not found/i.test(`${result.stdout} ${result.stderr}`) ? null : '?';
  };
  const rows = [];
  for (const worker of workers) {
    const raw = await getKey(`${worker}:writes`);
    const mode = raw === '?' ? '?' : MODES.includes(raw) ? raw : 'off';
    const rawLog = await getKey(`${worker}:log`);
    const log = rawLog === '?' ? '?' : rawLog === 'debug' ? 'debug' : 'normal';
    const queues = [];
    for (const queue of queuesFor(worker, env)) {
      queues.push({ queue, ...(await queueState(queue)) });
    }
    const mismatch = (mode === 'on' || mode === 'off') ? queues.some((q) => q.paused === true)
      : mode === 'hold' ? queues.some((q) => q.paused === false) : false;
    rows.push({ worker, mode, log, queues, mismatch });
  }
  return rows;
}

// True when every row agrees with its queues and every value was read: `status` exits non-zero
// on a MISMATCH or any `?`.
export function statusOk(rows) {
  return rows.every((row) => !row.mismatch && row.mode !== '?' && row.log !== '?'
    && row.queues.every((q) => q.paused !== null && q.backlog !== null));
}

export function formatStatus(rows) {
  const width = Math.max(...rows.map((r) => r.worker.length));
  return rows.map((row) => {
    const queues = row.queues
      .map((q) => `${q.queue} (${q.missing ? 'missing' : q.paused === null ? '?' : q.paused ? 'paused' : 'delivering'}, backlog ${q.backlog ?? '?'})`)
      .join('; ') || 'no queues';
    return `${row.worker.padEnd(width)}  writes=${row.mode.padEnd(4)}  log=${row.log.padEnd(6)}  ${queues}${row.mismatch ? '  MISMATCH' : ''}`;
  }).join('\n');
}

// Real runner: shells out to `pnpm exec cf …` from member-portal/ (its pinned cf and its
// cloudflare.config.ts) and never throws. A call that runs past `timeoutMs` is killed and reported
// as code 1, "timed out". `command` is for tests.
export function cfRunner(args, { cwd = CF_CWD, timeoutMs = CF_TIMEOUT_MS, command = ['pnpm', 'exec', 'cf'] } = {}) {
  return new Promise((resolve) => {
    const [bin, ...pre] = command;
    const child = spawn(bin, [...pre, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ code: 1, stdout, stderr: `${stderr}cf ${args.join(' ')} timed out after ${Math.round(timeoutMs / 1000)} s` });
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish({ code: 1, stdout, stderr: String(error) }));
    child.on('close', (code) => finish({ code: code ?? 1, stdout, stderr }));
  });
}

export async function main(argv, runner = cfRunner, options = {}) {
  const parsed = parseArgs(argv);
  const ids = options.ids ?? await namespaceIds();
  const queues = options.queues ?? queueDirectory(runner, parsed.env);

  if (parsed.command === 'retention') {
    const { lines, failed } = await applyRetention(planRetention(IN_SCOPE, parsed.env), parsed.env, runner, queues);
    for (const line of lines) console.log(line);
    return failed ? 1 : 0;
  }
  if (parsed.command === 'status') {
    const queueState = options.queueState ?? cfQueueState({ runner, env: parsed.env, queues });
    const rows = await readStatus(IN_SCOPE, ids, parsed.env, runner, queueState);
    console.log(formatStatus(rows));
    if (statusOk(rows)) return 0;
    console.error('status: a MISMATCH or an unread value (?) — see the rows above');
    return 1;
  }
  const result = await applyCommand(parsed, ids, runner, { ...options, queues });
  (result.ok ? console.log : console.error)(result.message);
  return result.ok ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error.message);
    process.exitCode = 2;
  });
}
