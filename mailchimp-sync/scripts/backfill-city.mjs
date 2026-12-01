#!/usr/bin/env node
// One-time backfill of the Mailchimp City field (mailchimp.mergeFields.city) from Monday's City
// column, for contacts the Worker hasn't synced since it started sending City: it writes a
// contact only on that person's next synced change. Matched by the address in the sync's email
// column on People, then on People (Historical) for addresses People doesn't hold.
//
// Writes that one merge field and nothing else, and only on a member that already exists (PATCH,
// never PUT), whatever its status. Skips a member whose field already matches, an address whose
// Monday items disagree about the city, and anyone with no city in Monday (their own answer from
// the signup form stays). Safe to re-run.
//
// DRY RUN BY DEFAULT. Output is counts only, never an address. --backup <file> saves each planned
// write's address, old value and new value before anything is written: it holds personal data, so
// keep it out of this repo (monday-migration/backup/ is gitignored).
//
// Usage (from mailchimp-sync/):
//   MAILCHIMP_API_KEY=... MONDAY_API_TOKEN=... node scripts/backfill-city.mjs --config config/<env>.json [--backup <file>] [--apply]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { mondayCities, planBackfill } from './backfill-city-lib.mjs';

const CONCURRENCY = 5;

const argIdx = (name) => process.argv.indexOf(name);
const argValue = (name, dflt) => (argIdx(name) >= 0 ? process.argv[argIdx(name) + 1] : dflt);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function usage(message) {
  console.error(`${message}\nusage: node scripts/backfill-city.mjs --config config/<env>.json [--backup <file>] [--apply]`);
  process.exit(2);
}

async function readBoard(transport, boardId, { email, city }) {
  const FIELDS = 'cursor items { column_values(ids: $columnIds) { id text ... on EmailValue { email } } }';
  const columnIds = [email, city];
  const flatten = (items) => items.map((item) => {
    const byId = Object.fromEntries(item.column_values.map((cv) => [cv.id, (cv.email || cv.text || '').trim()]));
    return { email: byId[email] ?? '', city: byId[city] ?? '' };
  });
  const first = await transport.request(
    `query ($boardId: ID!, $columnIds: [String!]) { boards(ids: [$boardId]) { items_page(limit: 500) { ${FIELDS} } } }`,
    { boardId, columnIds },
  );
  let page = first.boards?.[0]?.items_page;
  if (!page) throw new Error(`board ${boardId} is not readable`);
  const rows = flatten(page.items);
  while (page.cursor) {
    const next = await transport.request(
      `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: 500, cursor: $cursor) { ${FIELDS} } }`,
      { cursor: page.cursor, columnIds },
    );
    page = next.next_items_page;
    rows.push(...flatten(page.items));
  }
  return rows;
}

async function mailchimp(url, apiKey, init = {}) {
  const auth = `Basic ${Buffer.from(`anystring:${apiKey}`).toString('base64')}`;
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(url, { ...init, headers: { Authorization: auth, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000) });
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep(Math.max(Number(res.headers.get('retry-after')) || 0, 2 ** attempt) * 1000);
      continue;
    }
    return res;
  }
}

// Every non-archived member with the city field. A total that moves while paging means a member
// was added or removed mid-read; stop rather than plan on a shifted page.
async function readMembers({ apiBaseUrl, audienceId }, apiKey) {
  const members = [];
  let total = null;
  for (let offset = 0; total === null || offset < total; offset += 1000) {
    const res = await mailchimp(`${apiBaseUrl}/lists/${audienceId}/members?count=1000&offset=${offset}&fields=total_items,members.email_address,members.merge_fields`, apiKey);
    if (!res.ok) throw new Error(`list members: HTTP ${res.status} at offset ${offset}`);
    const page = await res.json();
    if (total !== null && page.total_items !== total) throw new Error(`audience changed while paging (${total} → ${page.total_items}); re-run`);
    total = page.total_items;
    members.push(...page.members);
    if (page.members.length === 0) break;
  }
  if (members.length !== total) throw new Error(`read ${members.length} of ${total} members; re-run`);
  return members;
}

async function main() {
  const configPath = argValue('--config');
  if (!configPath) usage('--config is required');
  for (const name of ['MAILCHIMP_API_KEY', 'MONDAY_API_TOKEN']) if (!process.env[name]) usage(`${name} is not set`);
  const apply = argIdx('--apply') >= 0;
  const { mailchimp: mc, monday } = JSON.parse(readFileSync(configPath, 'utf8'));
  const tag = mc.mergeFields.city;
  if (!tag) throw new Error('mailchimp.mergeFields.city is not set');

  const transport = new MondayGraphQL(monday.apiUrl, process.env.MONDAY_API_TOKEN);
  const people = await readBoard(transport, monday.donorsBoardId, monday.columns);
  const historical = monday.historical ? await readBoard(transport, monday.historical.boardId, monday.historical.columns) : [];
  const cities = mondayCities(people, historical);
  console.log(`Monday: ${people.length} People items, ${historical.length} Historical items, ${cities.size} addresses with a city`);

  const members = await readMembers(mc, process.env.MAILCHIMP_API_KEY);
  const { writes, counts } = planBackfill(members, cities, { tag });
  console.log(`Mailchimp audience ${mc.audienceId}: ${counts.members} members`);
  console.log(`  ${counts.noMondayCity} with no city in Monday (left alone)`);
  console.log(`  ${counts.ambiguous} whose Monday items disagree about the city (left alone)`);
  console.log(`  ${counts.same} already match`);
  console.log(`  ${writes.length} to write: ${counts.fill} blank, ${counts.caseOnly} differing only in capitals, ${counts.replace} holding a different city`);
  const backup = argValue('--backup');
  if (backup) {
    writeFileSync(backup, JSON.stringify({ audienceId: mc.audienceId, tag, writes }, null, 1), { flag: 'wx', mode: 0o600 });
    console.log(`  old and new values saved to ${backup}`);
  }
  if (!apply) {
    console.log('\nDry run: nothing written. Re-run with --apply to write.');
    return;
  }

  let done = 0;
  let failed = 0;
  const statuses = new Map();
  const queue = [...writes];
  const worker = async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const id = createHash('md5').update(next.email).digest('hex');
      try {
        // skip_merge_validation: the audience has required fields older contacts lack, and
        // Mailchimp validates them all on any PATCH (see src/mailchimp/client.ts).
        const res = await mailchimp(`${mc.apiBaseUrl}/lists/${mc.audienceId}/members/${id}?skip_merge_validation=true`, process.env.MAILCHIMP_API_KEY, {
          method: 'PATCH', body: JSON.stringify({ merge_fields: { [tag]: next.city } }),
        });
        if (res.ok) done += 1;
        else { failed += 1; statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1); }
      } catch {
        failed += 1;
        statuses.set('network', (statuses.get('network') ?? 0) + 1);
      }
      if ((done + failed) % 500 === 0) console.log(`  ${done + failed} of ${writes.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const why = [...statuses].map(([status, n]) => `${n} × ${status}`).join(', ');
  console.log(`\nApplied: ${done} written, ${failed} failed${why ? ` (${why})` : ''}. Re-run to retry.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`backfill-city: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
  process.exit(1);
});
