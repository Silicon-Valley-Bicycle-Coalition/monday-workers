#!/usr/bin/env node
// The only deploy config is the reviewed `<worker>/cloudflare.config.ts` (with the Wrangler
// bundler's settings in `<worker>/wrangler.config.ts`): those are the paths CODEOWNERS covers and
// the files the other config checks (monday-auth bindings, preview URLs, rate-limit namespaces,
// worker flags) load. cf builds with the Wrangler bundler, which still follows a
// `.wrangler/deploy/config.json` redirect, and a leftover wrangler.json/jsonc/toml would be a
// second, unchecked description of a Worker. So:
//
//   1. Paths. No `wrangler.json`, `wrangler*.jsonc` or `wrangler*.toml` anywhere (except the
//      WORKERS_BUILDS_WRANGLER_CONFIGS kept for Workers Builds until its deploy command moves to cf); nothing under
//      `.wrangler/` or `.cloudflare/` (cf's generated types and local state); and
//      `cloudflare.config.*` / `wrangler.config.*` only as `<worker>/cloudflare.config.ts` /
//      `<worker>/wrangler.config.ts`, directly inside a top-level directory. Tracked files and
//      untracked ones git doesn't ignore are both checked, so a local run sees a new file too.
//   2. Every top-level directory with a package.json that deploys (a script runs `cf deploy` or
//      `wrangler deploy`, or .github/workers.json gives it a sandbox or production entry) has a
//      cloudflare.config.ts.
//   3. Every mode of every config names its Worker (`worker.name`; without one cf names it from
//      package.json or the folder), and no two modes anywhere deploy the same name, unless the
//      name is in SHARED_NAMES with the reason.
//   4. Workflow deploys. Every `cf deploy` in .github/workflows/*.yml runs as `pnpm exec cf deploy`
//      (the Worker's pinned cf, from its lockfile), and no workflow runs `wrangler deploy`. A
//      literal `--mode <m>` must be a mode the target config defines (the step's or job's
//      working-directory; with none that can be read, every roster Worker's config). A mode from a
//      variable (`--mode "$MODE"`) comes from .github/workers.json, checked by rule 5.
//   5. .github/workers.json: a sandbox or production entry's optional `mode` (default `sandbox` /
//      production, i.e. no --mode) must be a mode of that directory's cloudflare.config.ts; a
//      sandbox entry may only name `sandbox` or a `*-sandbox` mode and a production entry neither,
//      so a job can't deploy the other environment's Worker with its token; the Wrangler-era
//      `config` field is refused.
//
// A sixth rule covers what a deploy job installs: a workflow job that reads CLOUDFLARE_API_TOKEN
// restores no dependency cache. Jobs without the token run install scripts and can write to the
// cache, so a job with the token installs from the registry against the lockfile instead.
//
//   node scripts/check-cloudflare-configs.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILD_CONFIG_FILE, CONFIG_FILE, configLabel, configModes, loadAllConfigs } from './lib/cloudflare-config.mjs';

const WRANGLER_CONFIG = /^wrangler(\.[^/]*)?\.(json|jsonc|toml)$/;

// Wrangler configs kept only until Workers Builds' deploy command for that Worker changes from
// `pnpm exec wrangler deploy` to `pnpm exec cf deploy` in the Cloudflare dashboard (dwk's step).
// Delete the file and its entry together, right after that change.
export const WORKERS_BUILDS_WRANGLER_CONFIGS = {
  'monday-backup/wrangler.jsonc': 'Workers Builds still runs `pnpm exec wrangler deploy`',
  'svbc-calendars/wrangler.jsonc': 'Workers Builds still runs `pnpm exec wrangler deploy`',
};

// Worker name -> why more than one mode may deploy it. Empty: every mode is its own Worker.
export const SHARED_NAMES = {};

// paths: repo-relative files. Returns one message per problem.
export function checkConfigPaths(paths) {
  const problems = [];
  for (const path of paths) {
    const parts = path.split('/');
    const name = parts.at(-1);
    if (parts.slice(0, -1).includes('.wrangler')) {
      problems.push(`${path}: nothing under .wrangler/ may be tracked (the Wrangler bundler cf uses follows a deploy redirect there)`);
    } else if (parts.slice(0, -1).includes('.cloudflare')) {
      problems.push(`${path}: nothing under .cloudflare/ may be tracked (cf writes generated types and local state there)`);
    } else if (WRANGLER_CONFIG.test(name) && !(path in WORKERS_BUILDS_WRANGLER_CONFIGS)) {
      problems.push(`${path}: Workers deploy from <worker>/${CONFIG_FILE}; delete this Wrangler config`);
    } else if (/^cloudflare\.config\./.test(name) && !(parts.length === 2 && name === CONFIG_FILE)) {
      problems.push(`${path}: a cf config must be <worker>/${CONFIG_FILE}, the only path the config checks and CODEOWNERS cover`);
    } else if (/^wrangler\.config\./.test(name) && !(parts.length === 2 && name === BUILD_CONFIG_FILE)) {
      problems.push(`${path}: the Wrangler bundler's settings must be <worker>/${BUILD_CONFIG_FILE}, the only path CODEOWNERS covers`);
    }
  }
  return problems;
}

// True when a package.json `scripts` object deploys.
export const scriptsDeploy = (scripts) => Object.values(scripts ?? {}).some((c) => /\b(cf|wrangler) deploy\b/.test(String(c)));

// workers: { [dir]: { scripts, hasConfig } } for each top-level directory with a package.json;
// roster: .github/workers.json. Returns one message per problem.
export function checkWorkerConfigs(workers, roster) {
  const rostered = new Set(roster.filter((e) => e.sandbox || e.production).map((e) => e.dir));
  const problems = [];
  for (const [dir, { scripts, hasConfig }] of Object.entries(workers)) {
    if (hasConfig || !(scriptsDeploy(scripts) || rostered.has(dir))) continue;
    problems.push(`${dir}: deploys (${rostered.has(dir) ? '.github/workers.json' : 'package.json scripts'}) but has no ${CONFIG_FILE}`);
  }
  for (const dir of rostered) {
    if (!(dir in workers)) problems.push(`.github/workers.json: ${dir} deploys but has no package.json`);
  }
  return problems;
}

// all: { [dir]: { [mode]: config } }. Returns one message per problem.
export function checkWorkerNames(all, shared = SHARED_NAMES) {
  const problems = [];
  const byName = new Map();
  for (const [dir, modes] of Object.entries(all)) {
    for (const [mode, config] of Object.entries(modes)) {
      const name = config.worker?.name;
      if (typeof name !== 'string' || name === '') {
        problems.push(`${configLabel(dir, mode)}: no worker.name (cf would name the Worker from package.json or the folder)`);
        continue;
      }
      byName.set(name, [...(byName.get(name) ?? []), configLabel(dir, mode)]);
    }
  }
  for (const [name, where] of byName) {
    if (where.length > 1 && !(name in shared)) problems.push(`Worker name ${name} is deployed by: ${where.join('; ')}`);
  }
  return problems;
}

const SAFE_MODE = /^[a-z0-9][a-z0-9-]*$/;
const isSandboxMode = (mode) => mode === 'sandbox' || mode.endsWith('-sandbox');

// roster: .github/workers.json; modesOf(dir) -> the modes of its cloudflare.config.ts, or null
// without one. Returns one message per problem.
export function checkRosterModes(roster, modesOf) {
  const problems = [];
  roster.forEach((entry, i) => {
    for (const kind of ['sandbox', 'production']) {
      const deploy = entry[kind];
      if (!deploy) continue;
      const at = `.github/workers.json[${i}] ${entry.dir} ${kind}`;
      if ('config' in deploy) problems.push(`${at}: \`config\` names a Wrangler file; name a ${CONFIG_FILE} mode with \`mode\` instead`);
      const mode = deploy.mode ?? kind;
      if (typeof mode !== 'string' || !SAFE_MODE.test(mode)) {
        problems.push(`${at}: mode ${JSON.stringify(mode)} must be lower-case letters, digits and hyphens`);
        continue;
      }
      if (kind === 'sandbox' && !isSandboxMode(mode)) problems.push(`${at}: mode "${mode}" isn't a sandbox mode (sandbox or *-sandbox), so this job would deploy it with the sandbox token`);
      if (kind === 'production' && isSandboxMode(mode)) problems.push(`${at}: mode "${mode}" is a sandbox mode, so this job would deploy it with the production token`);
      const modes = modesOf(entry.dir);
      if (modes === null) problems.push(`${at}: ${entry.dir}/${CONFIG_FILE} not found`);
      else if (!modes.includes(mode)) problems.push(`${at}: ${entry.dir}/${CONFIG_FILE} has no mode "${mode}" (it has ${modes.join(', ')})`);
    }
  });
  return problems;
}

const live = (line) => !line.trimStart().startsWith('#');
const indentOf = (line) => line.length - line.trimStart().length;
const literalDir = (value) => {
  const v = value.trim().replace(/^(['"])(.*)\1$/, '$2');
  return /^[\w.-]+$/.test(v) ? v : null;
};

// The working directory a workflow line runs in, when it is a literal: the step's own
// `working-directory:`, else the job's `defaults: run: working-directory:`. null otherwise.
export function workingDirAt(lines, at) {
  let start = at;
  while (start > 0 && !(lines[start].trimStart().startsWith('- ') && indentOf(lines[start]) < indentOf(lines[at]))) start--;
  const stepIndent = indentOf(lines[start]);
  let end = start + 1;
  while (end < lines.length && !(lines[end].trim() !== '' && indentOf(lines[end]) <= stepIndent)) end++;
  for (let i = start; i < end; i++) {
    const m = /^\s*(?:- )?working-directory:\s*(.+?)\s*(#.*)?$/.exec(lines[i]);
    if (m && live(lines[i])) return literalDir(m[1]);
  }
  // Job defaults: the nearest `defaults:` above the step at a smaller indent, inside the same job.
  for (let i = start; i >= 0; i--) {
    if (/^ {2}[\w-]+:\s*(#.*)?$/.test(lines[i])) break; // the job's own key
    if (/^\s*defaults:\s*$/.test(lines[i]) && indentOf(lines[i]) < stepIndent) {
      for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > indentOf(lines[i])); j++) {
        const m = /^\s*working-directory:\s*(.+?)\s*(#.*)?$/.exec(lines[j]);
        if (m) return literalDir(m[1]);
      }
    }
  }
  return null;
}

// workflows: { [repo-relative path]: file text }; modesOf(dir) -> modes or null; rosterDirs: the
// directories .github/workers.json deploys. Returns one message per problem.
export function checkDeployCommands(workflows, modesOf = () => null, rosterDirs = []) {
  const problems = [];
  for (const [path, text] of Object.entries(workflows)) {
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (!live(line)) return;
      const at = `${path}:${i + 1}`;
      if (/\bwrangler deploy\b/.test(line)) {
        problems.push(`${at}: deploy with \`pnpm exec cf deploy\` from the Worker's ${CONFIG_FILE}, not \`wrangler deploy\``);
        return;
      }
      for (const m of line.matchAll(/\bcf deploy\b([^;&|`]*)/g)) {
        if (!/(^|[\s`'"(])pnpm exec $/.test(line.slice(0, m.index))) {
          problems.push(`${at}: run \`cf deploy\` as \`pnpm exec cf deploy\`, so the Worker's pinned cf deploys it`);
          continue;
        }
        const flag = /(?:^|\s)(?:--mode|-m)(?:=|\s+)("[^"]*"|'[^']*'|[^\s"'`)\\]+)/.exec(m[1]);
        if (!flag) continue;
        const value = flag[1].replace(/^(['"])(.*)\1$/, '$2');
        if (value.includes('$')) continue; // from .github/workers.json: checkRosterModes
        const dir = workingDirAt(lines, i);
        const targets = dir ? [dir] : rosterDirs;
        for (const target of targets) {
          const modes = modesOf(target);
          if (modes === null) problems.push(`${at}: --mode ${value} deploys from ${target}, which has no ${CONFIG_FILE}`);
          else if (!modes.includes(value)) problems.push(`${at}: ${target}/${CONFIG_FILE} has no mode "${value}" (it has ${modes.join(', ')})`);
        }
      }
    });
  }
  return problems;
}

const TOKEN = 'secrets.CLOUDFLARE_API_TOKEN';

// workflows: { [repo-relative path]: file text }. Returns one message per problem.
export function checkDeployJobCaches(workflows) {
  const problems = [];
  for (const [path, text] of Object.entries(workflows)) {
    const lines = text.split('\n');
    const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
    if (jobsAt < 0) continue;
    // Each job: [name, first line index, end index), from the two-space keys under `jobs:`.
    const starts = [];
    for (let i = jobsAt + 1; i < lines.length; i++) {
      if (/^\S/.test(lines[i])) break;
      const m = /^ {2}([\w-]+):\s*(#.*)?$/.exec(lines[i]);
      if (m) starts.push([m[1], i]);
    }
    starts.forEach(([job, from], n) => {
      const to = starts[n + 1]?.[1] ?? lines.length;
      const range = Array.from({ length: to - from }, (_, k) => from + k).filter((i) => live(lines[i]));
      if (!range.some((i) => lines[i].includes(TOKEN))) return;
      const at = (i) => `${path}:${i + 1}: job "${job}" reads CLOUDFLARE_API_TOKEN`;
      for (const i of range) {
        if (/^\s*cache:\s*\S/.test(lines[i])) problems.push(`${at(i)}, so it must not restore a dependency cache (\`cache:\`)`);
        if (/uses:\s*actions\/cache(\/|@)/.test(lines[i])) problems.push(`${at(i)}, so it must not use actions/cache`);
        if (/uses:\s*actions\/setup-node@/.test(lines[i])) {
          // The step runs to the next list item at the same indent, or the end of the job.
          const indent = lines[i].indexOf('-');
          let end = i + 1;
          while (end < to && !(lines[end].indexOf('-') === indent && lines[end].trimStart().startsWith('- '))) end++;
          const off = lines.slice(i, end).some((l) => /^\s*package-manager-cache:\s*false\s*(#.*)?$/.test(l));
          if (!off) problems.push(`${at(i)}, so its setup-node step must set \`package-manager-cache: false\``);
        }
      }
    });
  }
  return problems;
}

// Tracked files, and untracked ones git doesn't ignore, that are on disk.
export function repoFiles(root) {
  return execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter((p) => p && existsSync(join(root, p)));
}

export function workflowTexts(root) {
  const dir = join(root, '.github', 'workflows');
  const texts = {};
  for (const name of readdirSync(dir)) {
    if (/\.ya?ml$/.test(name)) texts[`.github/workflows/${name}`] = readFileSync(join(dir, name), 'utf8');
  }
  return texts;
}

export function readRoster(root) {
  return JSON.parse(readFileSync(join(root, '.github', 'workers.json'), 'utf8'));
}

// { [dir]: { scripts, hasConfig } } for each top-level directory with a package.json.
export function workerDirs(root) {
  const out = {};
  for (const d of readdirSync(root, { withFileTypes: true })) {
    if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
    const pkg = join(root, d.name, 'package.json');
    if (!existsSync(pkg)) continue;
    out[d.name] = { scripts: JSON.parse(readFileSync(pkg, 'utf8')).scripts ?? {}, hasConfig: existsSync(join(root, d.name, CONFIG_FILE)) };
  }
  return out;
}

export const modesIn = (root) => (dir) => {
  const file = join(root, dir, CONFIG_FILE);
  return existsSync(file) ? configModes(file) : null;
};

export async function checkRepo(root) {
  const workflows = workflowTexts(root);
  const roster = readRoster(root);
  const modesOf = modesIn(root);
  const deployed = [...new Set(roster.filter((e) => e.sandbox || e.production).map((e) => e.dir))];
  return [
    ...checkConfigPaths(repoFiles(root)),
    ...checkWorkerConfigs(workerDirs(root), roster),
    ...checkWorkerNames(await loadAllConfigs(root)),
    ...checkDeployCommands(workflows, modesOf, deployed),
    ...checkRosterModes(roster, modesOf),
    ...checkDeployJobCaches(workflows),
  ];
}

async function main() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const problems = await checkRepo(root);
  for (const line of problems) console.log(`FAIL: ${line}`);
  if (problems.length === 0) console.log(`ok: Workers deploy only from <worker>/${CONFIG_FILE} with unique names, every workflow deploy is \`pnpm exec cf deploy\` with a defined mode, and no job with the deploy token restores a cache`);
  process.exit(problems.length > 0 ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
