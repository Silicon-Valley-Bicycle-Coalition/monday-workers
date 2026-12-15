# member-list

[Appendix A](../reference/member-list.md) lists this Worker's routes, crons, queues, storage and bindings.

Deployed as `svbc-member-list` (production) and `svbc-member-list-sandbox` (sandbox). It has no
custom hostname: a Monday webhook calls it on its `workers.dev` address. It reads Monday through the
`monday-auth` broker's `SyncToken` entrypoint (the Staff sync app) and reads the `membership_runs`
table in the `donation-rollups` D1 database. It never writes that database.

## What it does

Staff ask "who was a member on this date?" by adding an item to the **Member List Requests** board,
picking a date in **As of** and setting **Status** to **Build list**. The Worker answers on the same
item with the member count, the count with and without an email, and two CSV files:

- `members-<date>-election-runner.csv`: one row per member with an email, in the import format
  Election Runner takes (`name,voter_identifier,voter_key,email,vote_weight`; only name and email
  are filled), sorted by last name.
- `members-<date>-no-email.csv`: members with no email (`name,monday_item_id,member_until`), for a
  paper or phone follow-up.

If it stops, staff can't build a list; nothing else depends on it.

## Trigger and data flow

| Trigger | What it does |
|---|---|
| `POST /webhooks/monday/member-list` | Monday webhook on the requests board's Status column (`change_status_column_value`) |
| `GET /health` | Liveness |

1. A Status change on the requests board reaches the webhook. Monday's one-off `{"challenge": …}`
   is echoed. Every other delivery must carry a JWT signed with `MONDAY_SIGNING_SECRET`.
2. The route enqueues `{ itemId }` on `member-list-requests` only when the board, the column and the
   new label (**Build list**) all match config. Anything else gets 200 and is ignored.
3. The consumer (batch 1, one at a time) re-reads the item. It goes on only while Status reads
   **Build list** or **Building**, so a duplicate delivery or a staff edit in between does nothing.
4. It sets **Building**, reads all membership periods from D1 and every item on the People boards
   in config (about 17,000 items, 500 a page), and decides who was a member on the As of date:
   - a person with periods in `membership_runs` is a member if a period covers the date (an open end
     means Lifetime);
   - a person with no periods falls back to the board: Lifetime tier with Member Since empty or on
     or before the date, or Since ≤ date ≤ Until.
   Email is Personal Email, then Household Email. People marked Do Not Solicit are included, since
   this is a list of members, not a mailing.
5. If two members share an email, an email looks malformed or a member has no name, it sets
   **Failed** with the People item ids in Note and makes no files, because Election Runner would
   reject or merge those rows.
6. Otherwise it clears **Files**, uploads both CSVs, and writes the counts, **Built at** and a Note,
   then sets **Ready**.

A Monday or D1 error retries the message (up to 100 times, one minute apart). Because Files is
cleared before each upload, a retry never leaves duplicate files.

## Monday boards and columns

Ids live in `config/svbc.json` (production) and `config/sandbox.json` (CRM Sandbox v4).

| Board | Reads | Writes |
|---|---|---|
| Member List Requests | As of, Status | Status, Members, With email, Without email, Files, Built at, Note |
| People | First Name, Last Name, Personal Email, Household Email, Membership Tier, Member Since, Member Until | — |
| People (Historical) | The same columns | — |

The requests board's Status labels must be exactly `Build list`, `Building`, `Ready` and `Failed`;
Monday refuses a write with any other label. Production `requestsBoard` is `null` until the board is
made: with no board the Worker acknowledges and drops every message.

## Secrets

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `MONDAY_SIGNING_SECRET` | Verifies the JWT Monday signs each webhook delivery with; `MONDAY_WEBHOOK_JWT_REQUIRED` is `"true"` in both environments | The Staff sync app's Signing Secret, Monday developer center | Rotate in the app, then `pnpm exec wrangler secret put MONDAY_SIGNING_SECRET` (`--env sandbox`) |

No Monday token: access comes from the broker.

**Before the first deploy:** apply `donation-rollups` migration `0016_membership_runs` and run the
membership backfill so `membership_runs` is filled; create the queues `member-list-requests` and
`member-list-requests-dlq` (`-sandbox` in sandbox); set the secret; make the requests board and fill
its ids. `.github/workers.json` has a `sandbox` entry only.

## Write switch

Key `member-list:writes`. An unset key reads as `off`.

| Mode | Behavior |
|---|---|
| `on` | Live. |
| `off` | The request is built in memory and every would-be write is logged; nothing changes on the board and the request is dropped. Staff set Build list again after switching on. |
| `hold` / `unknown` | The request waits in the queue and retries until `on` (built) or `off` (dropped). |

A message that exhausts its retries goes to the dead-letter queue, where it is only logged. The item
still reads **Building**; staff set **Build list** again once the cause is fixed.

```sh
node scripts/flags.mjs member-list writes off --env sandbox
node scripts/flags.mjs member-list writes on --env sandbox
```

See [Operations](../07-operations.md).

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| Setting Build list does nothing | Webhook not subscribed, JWT rejected (`MONDAY_SIGNING_SECRET` wrong or unset), flag `off`, or `requestsBoard` null | Tail for `member-list webhook:`; check the secret and the flag |
| Failed: "Pick a date in As of" | As of is empty | Staff pick a date and set Build list again |
| Failed: "Membership periods are not loaded yet" | `membership_runs` is empty | Apply migration 0016 and run the donation-rollups membership backfill |
| Failed with People item ids | Shared or malformed email, or a member with no name | Fix those People items, then Build list again |
| Stuck at Building, log `member-list dlq:` | Every retry failed | Fix the cause named in the earlier `member-list: request item <id> failed` lines, then Build list again |
| Count differs from People's Active count for today | A migrated period with a wrong date, or a Lifetime member whose board dates disagree | Check the person's Membership Terms items; the Note says how many were decided from board dates |

## Operator scripts

None. The requests board is made by hand in Monday (see the plan in Further reading), and the
webhook is subscribed as the Staff sync app the same way as `dtd-sync`'s
`setup-webhook.mjs`, pointing at `/webhooks/monday/member-list` on the Worker's `workers.dev` address.

## Changing it

Key files:

- `src/index.ts`: fetch and queue dispatch.
- `src/webhook/route.ts`: the webhook and its filter.
- `src/consumer/buildList.ts`: one request, from Building to Ready, and the write-switch handling.
- `src/list/members.ts`: the membership rule, sorting and both CSV formats. Pure; most tests are here.
- `src/db/periods.ts`: the one D1 read.
- `src/monday/client.ts`: the requests board, People reads and the file upload.

Gotchas:

- `src/flags.ts`, `src/monday/graphql.ts`, `src/monday/outage.ts` and `src/mondayJwt.ts` are
  byte-identical copies; edit the canonical files (see [Development](../05-development.md)).
- The D1 binding shares `donation-rollups`' database and has no `migrations_dir`. Migrations belong to
  `donation-rollups`; tests apply them from there.
- Logs carry counts and item ids, never names or emails; `scripts/check-log-safety.mjs` runs in CI.
- Importing a CSV into an Election Runner voter list that already has voters adds duplicates. The
  Note on each Ready item says to import into an empty list.

Test and deploy from `member-list/`:

```sh
pnpm test
pnpm run typecheck
pnpm run deploy:sandbox
pnpm run deploy
```

See [CI and deploy](../06-ci-and-deploy.md).

## Further reading

- [donation-rollups](donation-rollups.md): fills `membership_runs` and the Membership Terms board.
- Core chapters: [Architecture](../02-architecture.md), [Operations](../07-operations.md),
  [Troubleshooting](../08-troubleshooting.md)
