// The cf side of scripts/end-sessions.mjs, split out so vitest covers it without cf or the network.
// The script reads D1 with `pnpm exec cf d1 query <database id> --sql <SQL> [--mode sandbox]`,
// with the database id taken from cloudflare.config.ts for that mode (the same file `cf deploy`
// reads), so it can't drift from what is deployed.

export const MODES = ['production', 'sandbox'];

// The DB binding in a cloudflare.config.ts loaded for one mode: { name, id }.
export function d1Database(config) {
  const b = config?.worker?.env?.DB;
  if (b?.type !== 'd1' || typeof b.id !== 'string' || b.id === '') {
    throw new Error('cloudflare.config.ts has no d1 binding DB with an id');
  }
  return { name: typeof b.name === 'string' ? b.name : b.id, id: b.id };
}

// The `pnpm` argv for one remote statement. --mode only selects which config cf evaluates; the
// database is named by id either way.
export function cfD1QueryArgs(databaseId, sql, mode = 'production') {
  return ['exec', 'cf', 'd1', 'query', databaseId, '--sql', sql, ...(mode === 'production' ? [] : ['--mode', mode])];
}

// cf prints the API's result: an array with one { results, success, meta } per statement.
export function d1Results(stdout) {
  const parsed = JSON.parse(stdout);
  const statements = Array.isArray(parsed) ? parsed : [parsed];
  if (!statements[0] || !Array.isArray(statements[0].results)) throw new Error('unexpected output from cf d1 query (no results array)');
  return statements;
}
