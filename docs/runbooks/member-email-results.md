# Member Email Results board

A Monday board, one row per member email per month, filled once a day by `mailchimp-sync`: sent,
bounced, spam reports, unsubscribed, renewed, gave a gift, attended an event, gift total, and a
Google Analytics link. Design: `docs/superpowers/specs/2026-12-08-member-email-results-board-design.md`.
Worker side: `mailchimp-sync/README.md`, "Member email results". Code: `mailchimp-sync/src/stewardship/results/`.

The Worker creates the month groups and the items. The setup script creates only the board, its
columns, the two formula columns and the description. Everything here is an operator step after the
code merges; none of it is part of the pull request.

Tools, from `mailchimp-sync/`: `node scripts/email-results-board.mjs --workspace <id> [--board <id>] [--apply]`
(dry run until `--apply`; token `MONDAY_API_TOKEN` from the shell, never committed; it refuses `--apply`
without `--workspace` and refuses a `--board` that is in another workspace).

## 1. Migration first

`0015_create_email_results_items.sql` makes the table that maps a (stage, month) row to its board item.
Apply it to both D1s **before** merging the pull request: once it is on `main`, CI's production deploy
job fails at `scripts/ci-pending-migrations.mjs` while production D1 has an unapplied migration, which
holds every `mailchimp-sync` production deploy. The new table is harmless to the code that is running
now. (If the PR merged first, apply 0015 and re-run the failed deploy job.)

```sh
cd mailchimp-sync
pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
```

## 2. Build the sandbox board (CRM Sandbox v4, workspace 18210301)

```sh
export MONDAY_API_TOKEN=...      # the Sandbox Integration token, from the operator keychain
node scripts/email-results-board.mjs --workspace 18210301            # dry run: lists the columns
node scripts/email-results-board.mjs --workspace 18210301 --apply
```

It prints a JSON block of the board id and column ids. Then, by hand:

- **Check the formula columns exist** (Bounce rate, Unsubscribe rate). The script tries `create_column`
  with a formula and, if Monday refuses, says which to add by hand. Add them in the UI if missing:
  `IF({Sent}>0,ROUND({Bounced}/{Sent}*100,1),"")` and `IF({Sent}>0,ROUND({Unsubscribed}/{Sent}*100,1),"")`.
- Delete the sample item and "Group Title" group Monday adds to a new board (the Worker makes its own groups).
- Re-running with `--board <id>` is safe: it adds only what is missing, and reports a column whose
  title matches but whose type is wrong instead of duplicating it.

## 3. Paste the `results` block

Both configs currently hold `"results": null`. Replace that value in `config/sandbox.json` with the block
below. The script prints `{ "boardId": ..., "columns": { ... } }`: copy its `boardId` and its whole
`columns` object over the `0` and empty-string placeholders; everything else is fixed text.

Sandbox (`config/sandbox.json`, under `stewardship`):

```json
"results": {
  "boardId": 0,
  "columns": { "stage": "", "month": "", "sent": "", "bounced": "", "spam": "", "unsubscribed": "",
    "renewed": "", "gave": "", "giftTotal": "", "registered": "", "analytics": "", "updated": "" },
  "windowDays": 30,
  "recomputeMonths": 6,
  "gaUrlTemplate": null,
  "donations": {
    "boardId": 18437342657,
    "columns": { "donor": "board_relation_mm8hhdk7", "date": "date_mm8hfsvm", "amount": "numeric_mm8hn1b2",
      "status": "color_mm8hshet", "giftType": "color_mm9arcwx", "recurringGift": "board_relation_mm8h60g2" },
    "receivedValue": "Received",
    "excludedGiftTypes": [
      "Event Ticket",
      "Sponsorship",
      "In Kind Donation / Sponsorship",
      "Matching Donation",
      "Grants",
      "Contracts",
      "Government Grant",
      "Public Contract",
      "Contract Income",
      "Taxable Sales",
      "Auction",
      "Auction Taxable",
      "Program Administration",
      "Bequests"
    ]
  },
  "registrations": {
    "boardId": 18437342649,
    "columns": { "person": "board_relation_mm8hntry", "attendance": "color_mm8hbkcq", "role": "color_mm8h1vf4" },
    "excludedAttendance": ["Canceled"],
    "excludedRoles": ["Volunteer"]
  }
}
```

(`boardId: 0` and the empty column ids are the placeholders to overwrite from the script's output. The
sandbox `gaUrlTemplate` stays `null`: sandbox sends go to a sink.)

Production (`config/svbc.json`, through a pull request) is the same shape with the production board and
its own script output, after the production build in step 5:

```json
"results": {
  "boardId": 0,
  "columns": { "stage": "", "month": "", "sent": "", "bounced": "", "spam": "", "unsubscribed": "",
    "renewed": "", "gave": "", "giftTotal": "", "registered": "", "analytics": "", "updated": "" },
  "windowDays": 30,
  "recomputeMonths": 6,
  "gaUrlTemplate": "https://analytics.google.com/analytics/web/#/a28826003p317791713/reports/explorer?params=_u..nav%3Dmaui%26_u.date00%3D{start}%26_u.date01%3D{end}%26_r.explorerCard..seldim%3D%5B%22sessionCampaignName%22%5D%26_r.explorerCard..filterTerm%3D{campaign}&r=lifecycle-traffic-acquisition-v2",
  "donations": {
    "boardId": 18437909794,
    "columns": { "donor": "board_relation_mm8n97wj", "date": "date_mm8nty3x", "amount": "numeric_mm8nsb7t",
      "status": "color_mm8nspep", "giftType": "color_mm9afjhr", "recurringGift": "board_relation_mm8nn9n9" },
    "receivedValue": "Received",
    "excludedGiftTypes": [
      "Event Ticket",
      "Sponsorship",
      "In Kind Donation / Sponsorship",
      "Matching Donation",
      "Grants",
      "Contracts",
      "Government Grant",
      "Public Contract",
      "Contract Income",
      "Taxable Sales",
      "Auction",
      "Auction Taxable",
      "Program Administration",
      "Bequests"
    ]
  },
  "registrations": {
    "boardId": 18437909792,
    "columns": { "person": "board_relation_mm8nbcw7", "attendance": "color_mm8nkvhy", "role": "color_mm8n69m6" },
    "excludedAttendance": ["Canceled"],
    "excludedRoles": ["Volunteer"]
  }
}
```

The production `gaUrlTemplate` must stay an `https://` URL containing `{campaign}`, `{start}` and `{end}`.

**Where the excluded labels come from (as of 2026-12).** `excludedGiftTypes` is the same list as
`member-portal`'s `letters.excludedGiftTypes` (identical in `config/svbc.json` and `config/sandbox.json`):
"Gave a gift" counts gifts from members, so it leaves out event tickets, sponsorships, in-kind, matching
gifts, grants and contracts, sales and auctions, program administration and bequests (David, 2026-12-08).
`excludedAttendance` and `excludedRoles` use the only values
`eventbrite-sync` writes (`src/mapping/attendee.ts`): attendance Registered, Attended, Canceled (one L) and
No-show; role Participant and Volunteer. An entry that matches no label excludes nothing, so recheck
against the boards if those Workers change. "Attended an event" counts people whose registration was made within the window and who were checked in:
`eventbrite-sync` links the person to the registration only once Attendance is Attended.

## 4. Deploy and check the sandbox

```sh
cd mailchimp-sync
pnpm run typecheck && pnpm test
pnpm run deploy:sandbox
node ../scripts/flags.mjs mailchimp-sync writes on --env sandbox    # if it is not already on
```

Sandbox crons are off (no scheduled triggers in the sandbox mode), so fire the daily cron by hand, against the **remote** sandbox D1
and KV (without `--remote`, `cf dev` uses empty local copies and nothing below would match):

```sh
pnpm exec cf dev --mode sandbox -- --remote --test-scheduled
curl 'http://localhost:8787/__scheduled?cron=0+15+*+*+*'
```

This runs the **whole** daily cron in the sandbox, not just the results step: the stewardship run goes
first (its sends go to the sink address) and then the board. Needs `mailchimp-sync:writes on` in
`sandbox-FLAGS` to write.
Then, on the board, check:

- Groups are named like "December 2026" and the **newest month is on top**.
- When a new month first appears it is placed **above** the old top group (check by running after a
  month boundary, or by deleting the newest group and its D1 mapping rows and re-running).
- The Google Analytics link is **blank in the sandbox** (`gaUrlTemplate` null). The set case (non-null
  template) can only be seen on the production board; the unit tests cover the Worker's set and clear
  logic, but a manual run cannot show a link being set and then cleared in the sandbox.
- **The numbers match D1.** For one row, query the ledger and compare, for example:
  `pnpm exec cf d1 query 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox --sql "SELECT stage, substr(datetime(sent_at,'-8 hours'),1,7) AS month, COUNT(DISTINCT item_id) FROM stewardship_sends WHERE state IN ('sent','written') GROUP BY 1,2"`
  Sent should equal that count. `sent_at` is UTC and the board's months are SVBC time, so the query
  shifts by 8 hours (Pacific standard time; use `-7 hours` for sends between March and November's
  clock changes). Grouping on the raw UTC date moves every send made after 4 pm Pacific on the last
  day of a month into the next one: the first sandbox run (2026-12-08) looked wrong that way until
  shifted, and then all nine rows matched.
- Under `writes off` the run logs `email-results-would-write` and writes nothing; under `hold` it skips.

## 5. Production (workspace 18201685)

Same steps with the production token and `--workspace 18201685`. Order matters: the write switch is read
by the deployed build, so set it **before** deploying, or the Worker defaults to `off`.

Run from `mailchimp-sync/`:

```sh
node scripts/email-results-board.mjs --workspace 18201685 --apply
# 1. write the flag first, so the build that merges reads `on` (skip if it already is):
node ../scripts/flags.mjs mailchimp-sync writes on
# 2. paste the block into config/svbc.json through a pull request (step 3) and merge it
```

Merging runs the CI production deploy from `main` (`.github/workers.json` lists `mailchimp-sync` with a
`production` entry); don't run `pnpm run deploy` by hand.

With the switch `off` (or missing) the daily run computes the board and logs `email-results-would-write`
without writing; under `hold` or `unknown` it skips the results step entirely, with no catch-up needed
since the next `on` run recomputes the last six months.

Sends started 2026-12-01 in production, so the first row is December 2026.

## 6. Mark the columns read-only

From `mailchimp-sync/`, with the matching environment's `MONDAY_API_TOKEN`; dry run first, then add `--apply`:

```sh
node ../scripts/mark-read-only-columns.mjs --workspace 18210301    # sandbox
node ../scripts/mark-read-only-columns.mjs --workspace 18201685    # production
```

No `--suffix`: the setup script names the board plain "Member Email Results" in both workspaces, and
`--suffix " (Sandbox)"` is only for workspaces whose boards carry that suffix.

`MARKED_COLUMNS['Member Email Results']` marks every Worker-written column 🔒 (the two rate formulas are
Monday's and stay unmarked). Do this after the Worker's first run on the board; the Worker matches
columns by id, so the rename doesn't affect it.

## 7. Guard

`mailchimp-sync/config/split.test.ts` fails if the sandbox and production configs share a board id.
Once both configs have a filled `results`, check its board-id test **runs**, not skipped:
`pnpm test -- config/split.test.ts` should show it passing.

## Duplicate rows

The Worker finds an item by the D1 table `email_results_items (stage, month, item_id)`, not by name. A
crash between creating an item and writing that mapping can leave a second row for the same email and
month. Spot it by two items with the same Email and Month in one group. List the mapped ids:

```sh
pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT stage, month, item_id FROM email_results_items ORDER BY month DESC"
```

Delete the copy whose id is **not** in that list. The Worker never sees an unmapped row, and the next
run rewrites the mapped one. (A staff-deleted mapped item is simply recreated and remapped.)

## Notes

- Counts are per email and not exclusive: a person can count under two emails, so never add a column up
  across emails. The board's description says so.
- No address or name is on the board, in D1 or in the logs.
