#!/usr/bin/env node
// Operator secrets in a macOS keychain instead of plaintext `.env.*` files (macOS only).
//
//   node scripts/keychain-env.mjs setup                          # once: create the keychain
//   node scripts/keychain-env.mjs import .env.sandbox --env sandbox
//   node scripts/keychain-env.mjs run --env sandbox -- node scripts/check-monday-token-scope.mjs --workspace <id>
//   node scripts/keychain-env.mjs edit --env sandbox             # $EDITOR on a temporary copy
//   node scripts/keychain-env.mjs names --env sandbox            # variable names, never values
//   node scripts/keychain-env.mjs lock
//
// Why a keychain of its own: an item in the login keychain is readable by any process running as
// you through `security find-generic-password -w`, with no prompt, whatever its access list says
// (checked 2026-12-01). A separate keychain that is locked makes macOS ask for its password in a
// prompt before anything reads it. Every action unlocks it with a password prompt on the terminal
// and locks it again as soon as it is done, so every use asks, and nothing (an AI agent included)
// can read it unseen in between. Without a terminal the script refuses. The keychain also locks on
// sleep and after LOCK_AFTER_SECONDS, in case something unlocks it another way.
//
// Each environment is one item (service SERVICE, account = the environment name) holding the
// whole dotenv file, base64-encoded so it survives `security -i`'s line-based input. Values go to
// `security` on stdin, never on its command line, where `ps` would show them.
//
// `run` behaves like `node --env-file`: a variable already set in your shell wins over the stored
// one. Runbook: docs/manual/05-development.md, "Secrets on your laptop".
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

export const SERVICE = 'svbc-monday-workers-env';
export const KEYCHAIN = join(homedir(), 'Library', 'Keychains', 'svbc-monday-workers.keychain-db');
export const LOCK_AFTER_SECONDS = 600;
const ENV_NAME = /^[a-z][a-z0-9-]*$/;
const USAGE = `usage:
  keychain-env.mjs setup
  keychain-env.mjs import <file> --env <name>
  keychain-env.mjs run --env <name> -- <command> [args...]
  keychain-env.mjs edit --env <name>
  keychain-env.mjs names --env <name>
  keychain-env.mjs lock`;

export function parseArgs(argv) {
  const dashes = argv.indexOf('--');
  const own = dashes === -1 ? argv : argv.slice(0, dashes);
  const command = dashes === -1 ? [] : argv.slice(dashes + 1);
  const [action, ...rest] = own;
  let env;
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--env') env = rest[++i];
    else if (rest[i].startsWith('--env=')) env = rest[i].slice('--env='.length);
    else positional.push(rest[i]);
  }
  const fail = (message) => { throw new Error(`${message}\n${USAGE}`); };
  if (!['setup', 'import', 'run', 'edit', 'names', 'lock'].includes(action)) fail(`unknown action: ${action ?? '(none)'}`);
  const needsEnv = ['import', 'run', 'edit', 'names'].includes(action);
  if (needsEnv && !env) fail(`${action} needs --env <name>`);
  if (env !== undefined && !ENV_NAME.test(env)) fail(`bad --env: ${env} (lowercase letters, digits, hyphens)`);
  if (action === 'import' && positional.length !== 1) fail('import needs exactly one file');
  if (action !== 'import' && positional.length > 0) fail(`unexpected argument: ${positional[0]}`);
  if (action === 'run' && command.length === 0) fail('run needs a command after --');
  if (action !== 'run' && dashes !== -1) fail('only run takes a command after --');
  return { action, env, file: positional[0], command };
}

export const encode = (text) => Buffer.from(text, 'utf8').toString('base64');
export const decode = (stored) => Buffer.from(stored.trim(), 'base64').toString('utf8');

// The process environment for `run`: stored values, then the shell's on top (shell wins).
export const mergeEnv = (stored, shell) => ({ ...stored, ...shell });

// The `security -i` line that creates or updates an environment's item. Every token is plain
// [A-Za-z0-9+/=-] or a quoted path without quotes in it, so no escaping is needed.
export function addCommand(env, text, keychain = KEYCHAIN) {
  if (!ENV_NAME.test(env)) throw new Error(`bad env name: ${env}`);
  if (keychain.includes('"')) throw new Error('keychain path must not contain a double quote');
  return `add-generic-password -U -s ${SERVICE} -a ${env} -l ${SERVICE}-${env} -w ${encode(text)} "${keychain}"\n`;
}

// Runs `security` with the given arguments. stdio 'inherit' lets it prompt on the terminal.
export function securityRunner({ args, input, inherit = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn('security', args, { stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    if (!inherit) {
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.stdin.end(input ?? '');
    }
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function writeEnv(security, env, text, keychain = KEYCHAIN) {
  parseEnv(text); // throws on a file Node itself couldn't load
  const result = await security({ args: ['-i'], input: addCommand(env, text, keychain) });
  // `security -i` exits 0 even when a command inside it fails; the failure is on stderr.
  if (result.code !== 0 || result.stderr.trim()) throw new Error(`could not store ${env}: ${result.stderr.trim()}`);
}

// Unlocks the keychain (`security` asks for its password on the terminal), runs fn, and locks it
// again whatever happened. Without a terminal there is no one to ask, so it refuses: a locked
// keychain read over pipes fails rather than showing a dialog, and an agent has no terminal.
export async function withUnlocked(security, fn, { keychain = KEYCHAIN, tty = process.stdin.isTTY } = {}) {
  if (!tty) throw new Error('needs a terminal to ask for the keychain password; run it yourself');
  const unlocked = await security({ args: ['unlock-keychain', keychain], inherit: true });
  try {
    if (unlocked.code !== 0) throw new Error(`could not unlock ${keychain} (exit ${unlocked.code})`);
    return await fn();
  } finally {
    await security({ args: ['lock-keychain', keychain] });
  }
}

// An environment's dotenv text, from an unlocked keychain.
export async function readEnvText(security, env, keychain = KEYCHAIN) {
  const result = await security({ args: ['find-generic-password', '-s', SERVICE, '-a', env, '-w', keychain] });
  if (result.code === 44) throw new Error(`no stored environment "${env}"; import it first`);
  if (result.code !== 0) throw new Error(`could not read ${env}: ${result.stderr.trim()}`);
  return decode(result.stdout);
}

export const readEnv = async (security, env, keychain = KEYCHAIN) => ({ ...parseEnv(await readEnvText(security, env, keychain)) });

function runCommand([cmd, ...args], env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env });
    // The terminal sends Ctrl-C to the child too; let it decide, and report its exit.
    const ignore = () => {};
    process.on('SIGINT', ignore);
    child.on('error', reject);
    child.on('close', (code, signal) => {
      process.off('SIGINT', ignore);
      resolve(code ?? (signal ? 128 + 2 : 1));
    });
  });
}

async function edit(security, env) {
  let text = '';
  try {
    text = await withUnlocked(security, () => readEnvText(security, env));
  } catch (error) {
    if (!String(error.message).startsWith('no stored environment')) throw error;
  }
  const dir = mkdtempSync(join(tmpdir(), 'keychain-env-'));
  const file = join(dir, `.env.${env}`);
  try {
    writeFileSync(file, text, { mode: 0o600 });
    const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
    const code = await runCommand(['sh', '-c', `${editor} "$1"`, 'sh', file], process.env);
    if (code !== 0) throw new Error(`editor exited ${code}; nothing saved`);
    const edited = readFileSync(file, 'utf8');
    if (edited === text) return 'unchanged';
    await withUnlocked(security, () => writeEnv(security, env, edited));
    return 'saved';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(argv, security = securityRunner) {
  const { action, env, file, command } = parseArgs(argv);
  if (process.platform !== 'darwin') throw new Error('keychain-env.mjs needs macOS');
  switch (action) {
    case 'setup': {
      // No -p: `security` asks for the new keychain's password on the terminal.
      if (!process.stdin.isTTY) throw new Error('setup needs a terminal to ask for the new password');
      const created = await security({ args: ['create-keychain', KEYCHAIN], inherit: true });
      if (created.code !== 0) throw new Error(`create-keychain failed (exit ${created.code})`);
      const settings = await security({ args: ['set-keychain-settings', '-l', '-u', '-t', String(LOCK_AFTER_SECONDS), KEYCHAIN] });
      if (settings.code !== 0) throw new Error(`set-keychain-settings failed: ${settings.stderr.trim()}`);
      await security({ args: ['lock-keychain', KEYCHAIN] });
      console.log(`Created ${KEYCHAIN}. Save its password where you keep the others.`);
      return 0;
    }
    case 'import': {
      const text = readFileSync(file, 'utf8');
      await withUnlocked(security, () => writeEnv(security, env, text));
      console.log(`Stored ${file} as "${env}". Check with \`names --env ${env}\`, then delete ${file}.`);
      return 0;
    }
    case 'names': {
      console.log(Object.keys(await withUnlocked(security, () => readEnv(security, env))).join('\n'));
      return 0;
    }
    case 'edit': {
      console.log(`${env}: ${await edit(security, env)}`);
      return 0;
    }
    case 'lock': {
      await security({ args: ['lock-keychain', KEYCHAIN] });
      return 0;
    }
    case 'run':
      return runCommand(command, mergeEnv(await withUnlocked(security, () => readEnv(security, env)), process.env));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => { console.error(error.message); process.exit(1); },
  );
}
