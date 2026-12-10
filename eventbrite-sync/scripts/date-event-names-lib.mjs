// The log line for a failed rename: the item id and the error's kind only. Never `err.message`:
// Monday's rejection of a mutation can echo the values sent, and here that is the item name.
export function failureLine(itemId, err) {
  const parts = [err?.name ?? 'Error'];
  if (err?.code !== undefined) parts.push(`code ${err.code}`);
  if (err?.httpStatus !== undefined) parts.push(`http ${err.httpStatus}`);
  return `item ${itemId} failed: ${parts.join(', ')}`;
}

// Pure planning for date-event-names.mjs: which Events items need the day put in front of their name.
import { datedName } from '../src/mapping/datedName.ts';
import { readArg } from './backfill-orders-lib.mjs';

export { datedName };

const DAY = /^\d{4}-\d{2}-\d{2}$/;

// Monday's Date column text can carry a time after the day, so only the first ten characters count.
// Skips an item that is not active, has no Eventbrite id, has no readable date, or is already dated
// (`datedName` returns the name unchanged), so a re-run plans nothing.
export function planRenames(items) {
  const renames = [];
  for (const { itemId, name, state, eventbriteId, date } of items) {
    if (state !== 'active' || !eventbriteId.trim()) continue;
    const day = date.trim().slice(0, 10);
    if (!DAY.test(day)) continue;
    const dated = datedName(name, day);
    if (dated !== name) renames.push({ itemId, name: dated });
  }
  return renames;
}

export const USAGE =
  'usage: node scripts/date-event-names.mjs [--apply] [--env production|sandbox] [--limit N] [--pause-ms N]';

const CONFIG_FILES = { production: 'svbc.json', sandbox: 'sandbox.json' };

// The command line, or `{ error }` with the usage line. A dry run unless --apply is given, and
// --dry-run (kept from before --apply existed) always wins, so a muddled command writes nothing.
export function parseArgs(argv) {
  try {
    const env = readArg(argv, '--env', 'production');
    const limit = Number(readArg(argv, '--limit', Infinity));
    const pauseMs = Number(readArg(argv, '--pause-ms', 100));
    if (!Object.hasOwn(CONFIG_FILES, env) || !(limit >= 0) || !(pauseMs >= 0)) return { error: USAGE };
    return { apply: argv.includes('--apply') && !argv.includes('--dry-run'), configFile: CONFIG_FILES[env], limit, pauseMs };
  } catch (err) {
    return { error: `${err.message}\n${USAGE}` };
  }
}
