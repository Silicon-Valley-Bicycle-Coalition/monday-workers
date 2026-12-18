#!/usr/bin/env node
// Ends a person's member-portal access before it expires on its own: deletes their sessions
// (24 hours) and their unused sign-in and letter links (a letter link lives a week). Use it when
// staff removed or corrected an email in Monday, merged a contact, or an address was compromised.
// The member can sign in again with an address still on their People item. Runbook:
// member-portal/README.md, "Ending a person's sessions".
//
// Counts first; deletes only with --apply. Runs `cf d1 query` against the environment's D1 (its
// id from cloudflare.config.ts for that mode), so it uses cf's login (`pnpm exec cf auth
// login`).
//
//   node scripts/end-sessions.mjs --env sandbox --email member@example.org
//   node scripts/end-sessions.mjs --env production --person 1234567890 --apply
//
// --mode works as a synonym for --env.
//
// --email ends sessions opened by signing in with that address. --person ends every session and
// unused link that lists that People item id, whichever address opened it (a household's shared
// sign-in included, letter links, which carry no address, and an organization rep's work-email
// sign-in, which names the person only in its org grants).
// The SQL is src/auth/endSessions.ts (tested against D1); the address is hashed here and never
// sent or printed.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endSessionsSql } from '../src/auth/endSessions.ts';
import { loadConfig } from '../../scripts/lib/cloudflare-config.mjs';
import { cfD1QueryArgs, d1Database, d1Results, MODES } from './end-sessions-lib.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function argValue(flag) {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function fail(message) {
  console.error(`end-sessions: ${message}`);
  process.exit(1);
}

const envName = argValue('--env') ?? argValue('--mode');
if (!MODES.includes(envName)) fail('--env must be production or sandbox');
const { id: databaseId } = d1Database(await loadConfig(join(ROOT, 'cloudflare.config.ts'), envName));
const email = argValue('--email');
const person = argValue('--person');
if ((email === undefined) === (person === undefined)) fail('give exactly one of --email <address> or --person <People item id>');
const apply = process.argv.includes('--apply');

// Same hash the portal stores in sessions.email_hash (src/doors/emailLabels.ts signInEmailHash).
const target =
  email !== undefined
    ? { kind: 'email', emailHash: createHash('sha256').update(email.trim().toLowerCase()).digest('hex') }
    : { kind: 'person', personItemId: person };
let sql;
try {
  sql = endSessionsSql(target);
} catch (err) {
  fail(err.message);
}

function d1(command) {
  const out = execFileSync('pnpm', cfD1QueryArgs(databaseId, command, envName), {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return d1Results(out);
}

const label = email !== undefined ? 'that address' : `People item ${person}`;
const [{ results }] = d1(sql.count);
const { sessions, links } = results[0];
console.log(`${envName}: ${sessions} session(s) and ${links} unused sign-in or letter link(s) for ${label}`);
if (sessions === 0 && links === 0) process.exit(0);
if (!apply) {
  console.log('dry run; pass --apply to delete them');
  process.exit(0);
}
for (const statement of sql.deletes) d1(statement);
console.log('deleted; the member is signed out on their next request');
