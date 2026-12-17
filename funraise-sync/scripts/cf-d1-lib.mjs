// How the operator scripts (redrive-failed.mjs, replay-window.mjs, compare-donation-shape.mjs)
// read this Worker's D1: `pnpm exec cf d1 query <database id> --sql <SQL> [--mode sandbox]`, run
// from funraise-sync/ with the local cf login (`cf auth login`; cf keeps its own login and does not
// reuse a Wrangler one). The database id comes from cloudflare.config.ts for the chosen mode, the
// same file `cf deploy` reads, so the scripts can't drift from what is deployed.
//
// Everything here but loadDatabase is pure, so vitest covers it without cf or the network.

export const MODES = ['production', 'sandbox'];

// The mode a script was asked for: `--mode sandbox`, or the older `--env sandbox` the scripts took
// under Wrangler. Neither flag means production. Anything else throws (the caller prints it).
export function modeFromArgs(argv, script) {
  const valueOf = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };
  const mode = valueOf('--mode') ?? valueOf('--env') ?? 'production';
  if (!MODES.includes(mode)) throw new Error(`${script}: --mode must be sandbox (or omitted for production)`);
  return mode;
}

// The D1 binding (default DB) in a loaded config: { binding, name, id }.
export function d1Database(config, binding = 'DB') {
  const b = config?.worker?.env?.[binding];
  if (b?.type !== 'd1' || typeof b.id !== 'string' || b.id === '') {
    throw new Error(`cloudflare.config.ts has no d1 binding ${binding} with an id`);
  }
  return { binding, name: typeof b.name === 'string' ? b.name : b.id, id: b.id };
}

// Loads cloudflare.config.ts for `mode` and returns its D1 database. Imported lazily: the loader
// registers Node module hooks, which the Workers test pool has no use for.
export async function loadDatabase(workerDir, mode, binding = 'DB') {
  const { loadConfig } = await import('../../scripts/lib/cloudflare-config.mjs');
  const { join } = await import('node:path');
  return d1Database(await loadConfig(join(workerDir, 'cloudflare.config.ts'), mode), binding);
}

// The argv for `pnpm` that runs one read-only query. --mode only selects which config cf evaluates
// (the account); the database is named by id either way.
export function cfD1QueryArgs(databaseId, sql, mode = 'production') {
  const args = ['exec', 'cf', 'd1', 'query', databaseId, '--sql', sql];
  if (mode !== 'production') args.push('--mode', mode);
  return args;
}

// The rows of the first statement in `cf d1 query`'s output: the API's result, an array of
// { results, success, meta }, one per statement.
export function d1Rows(stdout) {
  const parsed = JSON.parse(stdout);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!first || !Array.isArray(first.results)) throw new Error('unexpected output from cf d1 query (no results array)');
  return first.results;
}

// A readable message for a failed cf call. execFileSync's own error says only "Command failed:
// <the whole command>"; cf's reason (not logged in, an unknown database, a bad --mode) is on its
// stderr — a rate limit as one JSON line ({ errors: [{ message }] }) — so surface that instead of
// a stack trace.
export function describeCfFailure(err) {
  const text = (v) => (typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : '');
  // eslint-disable-next-line no-control-regex
  const plain = (s) => s.replace(/\u001b\[[0-9;]*m/g, '').trim();
  const stderr = plain(text(err?.stderr));
  if (stderr !== '') {
    try {
      const messages = (JSON.parse(stderr.split('\n').at(-1))?.errors ?? []).map((e) => e?.message).filter(Boolean);
      if (messages.length > 0) return messages.join('; ');
    } catch {
      // not JSON: use the text
    }
    return stderr.split('\n').slice(-8).join('\n');
  }
  const stdout = plain(text(err?.stdout));
  if (stdout !== '') return stdout.slice(0, 500);
  return err instanceof Error ? err.message.split('\n')[0] : String(err);
}

// Runs one query and returns the first statement's rows. `exec` is execFileSync (injectable for
// tests); a failure throws an Error whose message is cf's own reason.
export function queryRows(exec, workerDir, databaseId, sql, mode = 'production') {
  let out;
  try {
    out = exec('pnpm', cfD1QueryArgs(databaseId, sql, mode), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: workerDir,
      env: { ...(globalThis.process?.env ?? {}), NO_COLOR: '1' },
    });
  } catch (err) {
    throw new Error(describeCfFailure(err));
  }
  return d1Rows(out);
}
