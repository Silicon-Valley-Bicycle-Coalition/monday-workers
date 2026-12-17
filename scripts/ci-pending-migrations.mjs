#!/usr/bin/env node
// Refuses a production deploy while one of the Worker's D1 databases has migrations the repo holds
// but the remote database hasn't applied. Code that expects a new table or column fails at runtime
// against the old schema, and applying a migration stays a human step (docs/manual/06-ci-and-deploy.md,
// "Deploying a Worker by hand"). Read-only: one SELECT on each database's migrations table through
// `cf d1 query`, so the deploy token needs D1 Read, not Edit. (`cf d1 migrations list` makes the
// same comparison, but like `wrangler d1 migrations list` before it, it may create a missing
// migrations table, which is a write.)
//
//   cd <worker> && node ../scripts/ci-pending-migrations.mjs [--mode <mode>]
//
// Loads ./cloudflare.config.ts in <mode> (no --mode, or an empty one, is production, as for
// `cf deploy`) and checks each D1 binding against the `migrations` directory beside it, where
// `cf d1 migrations apply` looks by default, and the `d1_migrations` table it records applied
// files in. Runs `pnpm exec cf d1 query <database id> --sql ...` with the same --mode, so cf takes
// the account from the config; CLOUDFLARE_API_TOKEN authenticates it. Exits 1, naming each pending
// file and the command to apply it, when anything is pending or a database can't be read.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { optionValue } from './ci-changed-workers.mjs';
import { CONFIG_FILE, bindingsOfType, configModes, loadConfig } from './lib/cloudflare-config.mjs';

export const MIGRATIONS_DIR = 'migrations';
export const MIGRATIONS_TABLE = 'd1_migrations';

// The databases worth checking: { binding, name, id, dir, table } for each D1 binding of one mode.
export function migrationTargets(config) {
  return bindingsOfType(config, 'd1').map(([binding, d]) => ({
    binding,
    name: d.name ?? binding,
    id: d.id,
    dir: MIGRATIONS_DIR,
    table: MIGRATIONS_TABLE,
  }));
}

// local: migration file names in the repo; applied: names in the remote table.
export function pending(local, applied) {
  const done = new Set(applied);
  return local.filter((f) => !done.has(f)).sort();
}

// `cf d1 query` prints the API's result, [{ results: [...], success, meta }], the shape
// `wrangler d1 execute --json` printed; an envelope with that array as `result` is read too.
// Returns the `name` column.
export function appliedNames(stdout) {
  const parsed = JSON.parse(stdout);
  const result = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.result) ? parsed.result : [parsed];
  const first = result[0];
  if (!first?.success) throw new Error(`query failed: ${stdout.slice(0, 500)}`);
  return (first.results ?? []).map((r) => r.name);
}

const SAFE = /^[A-Za-z0-9_]+$/;
const DATABASE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `--mode <m>` for cf, or nothing for production.
export const modeArgs = (mode) => (mode === 'production' ? [] : ['--mode', mode]);

const defaultExec = (args) =>
  execFileSync('pnpm', ['exec', 'cf', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Returns { problems: string[] }. exec is injectable for tests: (args) => stdout.
export async function check({ cwd, mode = 'production', exec = defaultExec }) {
  const file = join(cwd, CONFIG_FILE);
  if (!existsSync(file)) return { problems: [`no ${CONFIG_FILE} in ${cwd}`] };
  const modes = configModes(file);
  if (!modes.includes(mode)) return { problems: [`${CONFIG_FILE} has no mode "${mode}" (it has ${modes.join(', ')})`] };
  const config = await loadConfig(file, mode);
  const problems = [];
  for (const t of migrationTargets(config)) {
    const dir = join(cwd, t.dir);
    if (!existsSync(dir)) continue;
    const local = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    if (!local.length) continue;
    if (!SAFE.test(t.table)) {
      problems.push(`${t.name}: migrations table ${JSON.stringify(t.table)} isn't a plain identifier`);
      continue;
    }
    if (!DATABASE_ID.test(String(t.id))) {
      problems.push(`${t.name}: database id ${JSON.stringify(t.id)} isn't a D1 database id`);
      continue;
    }
    let applied;
    try {
      applied = appliedNames(exec(['d1', 'query', t.id, '--sql', `SELECT name FROM ${t.table}`, ...modeArgs(mode)]));
    } catch (err) {
      problems.push(`${t.name}: couldn't read ${t.table} (${String(err.message ?? err).split('\n')[0]})`);
      continue;
    }
    for (const f of pending(local, applied)) problems.push(`${t.name}: ${t.dir}/${f} is not applied`);
  }
  return { problems };
}

// The command that applies them by hand, for the step summary.
export const applyCommand = (mode) => `pnpm exec cf d1 migrations apply <database id>${mode === 'production' ? '' : ` --mode ${mode}`}`;

// --mode's value, with none or an empty one meaning production.
export const modeOption = (argv) => optionValue(argv, '--mode', '') || 'production';

async function main(argv) {
  const mode = modeOption(argv);
  const { problems } = await check({ cwd: process.cwd(), mode });
  if (!problems.length) {
    console.log('No pending D1 migrations.');
    return 0;
  }
  for (const p of problems) console.log(`::error::${p}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '### Not deployed to production: D1 migrations pending',
        '',
        ...problems.map((p) => `- ${p}`),
        '',
        `Apply them by hand from this Worker's directory (\`${applyCommand(mode)}\`), then re-run this job.`,
        '',
      ].join('\n'),
    );
  }
  return 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
