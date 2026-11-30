#!/usr/bin/env node
// One-time seed of People's Member Emails Off checkbox (stewardship.columns.memberEmailsOff) for
// members who opted out of renewal reminders in Salesforce/Mailchimp: tagged `renewal-opt-out`
// (mailchimp.journeyInterests.renewalOptOutTag). The Renewal Reminders interest is deliberately
// not consulted: Mailchimp returns it on every member, false for nearly everyone who is not an
// active member, and renewal-opt-out.mjs tagged every Salesforce opt-out. Matched to People by Personal Email
// (stewardship.columns.email). The Worker's stewardship emails skip anyone with the box ticked
// and never consult Mailchimp, so run this once before turning `stewardship` on.
//
// Only ticks the box: never unticks one, never touches Mailchimp. An item already ticked is left
// alone, so it is safe to re-run. Mailchimp addresses with no People item are counted.
//
// DRY RUN BY DEFAULT. Output is counts and item ids only, never an address.
//
// Usage (from mailchimp-sync/):
//   MAILCHIMP_API_KEY=... MONDAY_API_TOKEN=... node scripts/seed-member-emails-off.mjs --config config/<env>.json [--apply]
import { readFileSync } from 'node:fs';
import { MondayGraphQL } from '../src/monday/graphql.ts';
import { optOutAddresses, planSeed, summarize } from './seed-member-emails-off-lib.mjs';

const argIdx = (name) => process.argv.indexOf(name);
const argValue = (name, dflt) => (argIdx(name) >= 0 ? process.argv[argIdx(name) + 1] : dflt);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function usage(message) {
  console.error(`${message}\nusage: node scripts/seed-member-emails-off.mjs --config config/<env>.json [--apply]`);
  process.exit(2);
}

async function readPeople(transport, boardId, columnIds) {
  const FIELDS = 'cursor items { id column_values(ids: $columnIds) { id text ... on EmailValue { email } } }';
  const flatten = (items) => items.map((item) => ({
    id: item.id,
    ...Object.fromEntries(item.column_values.map((cv) => [cv.id, (cv.email || cv.text || '').trim()])),
  }));
  const first = await transport.request(
    `query ($boardId: ID!, $columnIds: [String!]) { boards(ids: [$boardId]) { items_page(limit: 500) { ${FIELDS} } } }`,
    { boardId, columnIds },
  );
  let page = first.boards?.[0]?.items_page;
  if (!page) throw new Error(`board ${boardId} is not readable`);
  const items = flatten(page.items);
  while (page.cursor) {
    const next = await transport.request(
      `query ($cursor: String!, $columnIds: [String!]) { next_items_page(limit: 500, cursor: $cursor) { ${FIELDS} } }`,
      { cursor: page.cursor, columnIds },
    );
    page = next.next_items_page;
    items.push(...flatten(page.items));
  }
  return items;
}

// Every non-archived member with tags. A total that moves while paging means a
// member was added or removed mid-read; stop rather than plan on a shifted page.
async function readMembers({ apiBaseUrl, audienceId }, apiKey) {
  const auth = `Basic ${Buffer.from(`anystring:${apiKey}`).toString('base64')}`;
  const members = [];
  let total = null;
  for (let offset = 0; total === null || offset < total; offset += 1000) {
    const url = `${apiBaseUrl}/lists/${audienceId}/members?count=1000&offset=${offset}&fields=total_items,members.email_address,members.tags`;
    let res;
    for (let attempt = 1; ; attempt += 1) {
      res = await fetch(url, { headers: { Authorization: auth }, signal: AbortSignal.timeout(30_000) });
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        await sleep(Math.max(Number(res.headers.get('retry-after')) || 0, 2 ** attempt) * 1000);
        continue;
      }
      break;
    }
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
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const { stewardship, mailchimp, monday } = config;
  if (!stewardship) throw new Error('config has no stewardship block');
  const { memberEmailsOff, email } = stewardship.columns;
  if (!memberEmailsOff || memberEmailsOff.startsWith('REPLACE')) throw new Error('stewardship.columns.memberEmailsOff is not set; create the column and put its id in the config');
  if (!mailchimp.journeyInterests) throw new Error('mailchimp.journeyInterests is not configured');
  const { renewalOptOutTag } = mailchimp.journeyInterests;
  if (!renewalOptOutTag) throw new Error('mailchimp.journeyInterests.renewalOptOutTag is not configured');

  const members = await readMembers(mailchimp, process.env.MAILCHIMP_API_KEY);
  const optOuts = optOutAddresses(members, { tag: renewalOptOutTag });
  console.log(`Mailchimp audience ${mailchimp.audienceId}: ${members.length} members, ${optOuts.size} tagged ${renewalOptOutTag}`);

  const transport = new MondayGraphQL(monday.apiUrl, process.env.MONDAY_API_TOKEN);
  const items = await readPeople(transport, stewardship.boardId, [email, memberEmailsOff]);
  const plan = planSeed(optOuts, items, { emailColumn: email, offColumn: memberEmailsOff });
  const s = summarize(plan);
  console.log(`Board ${stewardship.boardId}: ${items.length} items`);
  console.log(`  ${s.noPeopleMatch} opted-out addresses with no People item (left alone)`);
  console.log(`  ${s.alreadyOff} items already have Member Emails Off ticked; ${s.toTick} to tick`);
  if (!apply) {
    console.log('\nDry run: nothing written. Re-run with --apply to write.');
    return;
  }

  let failed = 0;
  for (const id of plan.itemIds) {
    try {
      await transport.request(
        'mutation ($boardId: ID!, $itemId: ID!, $columnId: String!) { change_column_value(board_id: $boardId, item_id: $itemId, column_id: $columnId, value: "{\\"checked\\":\\"true\\"}") { id } }',
        { boardId: stewardship.boardId, itemId: id, columnId: memberEmailsOff },
      );
    } catch (err) {
      failed += 1;
      console.error(`  item ${id}: ${err?.message ?? err}`);
    }
  }
  console.log(`\nApplied: ${plan.itemIds.length - failed} items ticked, ${failed} failed. Re-run to retry.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`seed-member-emails-off: ${err?.name ?? 'Error'}: ${err?.message ?? err}`);
  process.exit(1);
});
