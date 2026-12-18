#!/usr/bin/env node
// Prints the SQL that seeds (or re-seeds) qb_oauth_tokens with an already-encrypted pair. The
// Worker refuses a plaintext row, so a pair from Intuit's OAuth Playground is encrypted here, with
// the same cipher and the same binding (environment, realm id, column) the Worker reads it with.
//
// The four values come from the environment, never from arguments (arguments land in shell
// history): QB_TOKEN_ENCRYPTION_KEY (the same value the Worker secret holds), QB_REALM_ID,
// QB_ACCESS_TOKEN, QB_REFRESH_TOKEN. The output holds ciphertext only.
//
//   node scripts/seed-token-sql.mjs --env sandbox > seed.sql
//   pnpm exec cf d1 query <sandbox database id> --sql "$(cat seed.sql)" && rm seed.sql
//
// (The --env here is this script's own: it names the environment the ciphertext is bound to. The
// database id is the DB binding's in cloudflare.config.ts, sandbox mode's for the sandbox.)
//
// The expiry is written in the past so the Worker's first call refreshes the pair at once.
import { fileURLToPath } from 'node:url';
import { TokenCipher } from '../src/quickbooks/tokenCipher.ts';

const ENVIRONMENTS = ['production', 'sandbox'];
const quote = (text) => `'${text.replaceAll("'", "''")}'`;

// env: the four values above. Returns the one SQL statement.
export async function seedSql({ environment, key, realmId, accessToken, refreshToken }) {
  if (!ENVIRONMENTS.includes(environment)) throw new Error(`--env must be one of: ${ENVIRONMENTS.join(', ')}`);
  for (const [name, value] of Object.entries({ QB_REALM_ID: realmId, QB_ACCESS_TOKEN: accessToken, QB_REFRESH_TOKEN: refreshToken })) {
    if (!value) throw new Error(`${name} is not set`);
  }
  const cipher = await TokenCipher.load(key);
  const access = await cipher.encrypt(accessToken, { environment, realmId, column: 'access_token' });
  const refresh = await cipher.encrypt(refreshToken, { environment, realmId, column: 'refresh_token' });
  return `INSERT INTO qb_oauth_tokens (id, realm_id, access_token, refresh_token, access_token_expires_at, updated_at)
  VALUES (1, ${quote(realmId)}, ${quote(access)}, ${quote(refresh)}, '1970-01-01T00:00:00.000Z', datetime('now'))
  ON CONFLICT (id) DO UPDATE SET realm_id = excluded.realm_id, access_token = excluded.access_token,
    refresh_token = excluded.refresh_token, access_token_expires_at = excluded.access_token_expires_at,
    updated_at = excluded.updated_at, version = version + 1,
    refresh_lease_token = NULL, refresh_lease_until = NULL;`;
}

async function main() {
  const at = process.argv.indexOf('--env');
  const environment = at === -1 ? undefined : process.argv[at + 1];
  try {
    console.log(
      await seedSql({
        environment,
        key: process.env.QB_TOKEN_ENCRYPTION_KEY,
        realmId: process.env.QB_REALM_ID,
        accessToken: process.env.QB_ACCESS_TOKEN,
        refreshToken: process.env.QB_REFRESH_TOKEN,
      })
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : 'failed');
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
