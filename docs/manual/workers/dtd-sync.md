# dtd-sync

[Appendix A](../reference/dtd-sync.md) lists this Worker's routes, crons, queues, storage and bindings.

Configured as `svbc-dtd-sync` (production) and `svbc-dtd-sync-sandbox` (sandbox). It has one HTTP
route, `POST /webhooks/monday/dtd-export`, on its workers.dev hostname (no custom domain in either
environment), plus three crons and an export queue. It gets Monday access from the `monday-auth`
broker's `SyncToken` entrypoint (the Staff sync app). It is built but not yet deployed:
`config/svbc.json` still holds `REPLACE_WITH_COLUMN_ID` placeholders, which config validation
rejects, so a deployed build reads and writes nothing until they are filled. See the root README's
[Status at a glance](../../../README.md#status-at-a-glance).

## What it does

It connects Monday to Double the Donation (DTD, also called 360MatchPro), the service that finds a
donor's employer and prompts them to request a matching gift. Each week it builds the file of gifts
that didn't come through Funraise for staff to import into DTD, and reads the Donations export staff
bring back, writing DTD's match status and employer onto Donations and People. It also pairs each
Matching Donation with the gift it matched, and keeps a per-year summary on the Matching Gift
Program board. Without it, donors who give outside Funraise get no matching-gift prompt, and staff
must log into DTD to see match status.

**Why files and not the API.** On 2026-12-01 DTD told SVBC that API access needs a paid account
upgrade. SVBC is not buying it. The Worker makes no DTD calls; a person moves two CSV files a week
(about ten minutes). Staff steps: [DTD weekly sync runbook](../../runbooks/dtd-weekly-sync.md).

## Trigger and data flow

| Trigger | What happens |
|---|---|
| Cron `0 15 * * 1` (Mondays, UTC) | **weekly:** creates the `DTD sync <YYYY-MM-DD>` item on the DTD Sync board, assigned to the owner (`dtdSyncBoard.ownerUserId`, Felicia Ward in production), attaches the **To DTD** import CSV and sets Status `Ready to upload` (or `Nothing to send` with no file). An update on the item carries the row count, any left-out count and `expired unconfirmed: N` (exported gifts DTD never confirmed that just passed 90 days past their gift date). Then it removes the files from items older than 8 weeks |
| Monday webhook on the **From DTD** file column | Verifies Monday's JWT, records the file in D1 `uploads` (once per asset id) and enqueues it |
| Queue `svbc-dtd-sync-exports` | Downloads the file (10 MB cap), parses it by header name, applies it, sets Status `Done` or `Needs review`, and posts an update with counts |
| Cron `15 * * * *` (hourly) | pairing; with `outreach` in email mode (off), then the post-gift email |
| Cron `0 10 * * *` (nightly) | summary, including **DTD data from** (the earliest DTD record held) |

Each cron job has its own try/catch, so one failing job is logged by name and the run continues.

**The weekly file.** Gifts that pass the send rules (Gift Type `Donation`, `Event Ticket` or `Board
Donations`; Status `Received`; Amount > 0; donor is a Person with a plain email; no Funraise ID or
Benevity Transaction ID; not anonymous; within `push.windowDays` (45)), minus gifts DTD has already
confirmed. A gift stays in each week's file until DTD's export shows its `monday-<itemId>`
Identifier, or it is 90 days past its gift date. Columns follow DTD's sample import header.

**Applying an export.** Each row resolves to a Donations item by Funraise ID, else Salesforce ID,
else `monday-<id>` (only if the D1 `pushes` ledger shows a file contained it). Then the **ownership
check**: the row's email must equal the donor's People personal or household email, and amounts must
agree within 1%. Passing rows write Match Status, DTD Status (raw) and Match Company on Donations and
DTD Company on People (donors on People only), and set Sent to DTD for our own rows. Rows that don't
resolve (pre-migration gifts, donors on Organizations or People (Historical)) are counted and kept in
D1 for the next file, never written and never a reason for Needs review.

**Needs review** means: a required header is missing, a quote is left open, rows are malformed, one
of our own `monday-<id>` rows failed the ownership check, the file is over 10 MB, or the file is not
in that item's From DTD column.

**Pairing:** links each Matching Donation to the gift it matched (Matches gift) and records how
(Match pairing):

- Same Benevity row (`<id>-match` → `<id>`): written as `Auto`.
- `Auto`: exactly one gift from the same company within 18 months before, with amount at least the
  match × 0.99.
- `Needs review`: anything else. Re-evaluated once a day.
- `Staff`: a hand link, never overwritten.

A paired gift gets Match Status `Matched`, and applying an export stops overwriting it.

**Summary:** recomputes one row per fiscal year (current and previous) on the Matching Gift Program
board from scratch. DTD counts lag by up to a week, since they come from the latest imported file.

**Prompt (off):** with `outreach.mode` set to `email` in config, the hourly run is pairing and then one
matching-gift email per eligible gift. Both configs ship `outreach: null`, so no email has ever been
sent. It sends through the `EMAIL` binding; in the sandbox every recipient is rewritten to
`sandbox@bikesiliconvalley.org`. How to turn it on is in the [README](../../../dtd-sync/README.md),
"Post-gift email". The weekly job doesn't check `outreach`, so decide whether DTD or this email
prompts donors before turning it on.

D1 tables: `dtd_records` (rows not yet resolved), `pushes` (the export ledger), `uploads` (accepted
files), `prompts` (post-gift emails), `sync_state` (pairing review sweep). Migrations `0001` to
`0006`.

## Monday boards and columns

Ids live in `config/svbc.json` (production) and `config/sandbox.json` (CRM Sandbox v4).

| Board | Reads | Writes |
|---|---|---|
| DTD Sync (private) | The From DTD file | The weekly item: Owner, To DTD, Status; updates with counts |
| Donations | Amount, Date, Status, Gift Type, Funraise ID, Salesforce ID, Benevity Transaction ID, Anonymous Donor, Donor, Matched By | Match Status, DTD Status (raw), Match Company, Matches gift, Match pairing, Sent to DTD |
| People | Personal Email, Household Email, Phone, First Name, Last Name | DTD Company |
| People (Historical) | — | — (DTD Company must exist here too; see below) |
| Organizations | Board id in config (`boards.organizations`); donors here get no DTD status | — |
| Matching Gift Program | — | One row per fiscal year, with DTD data from |

The DTD Sync board's Status labels must be exactly `Ready to upload`, `Nothing to send`, `Done` and
`Needs review`; Monday refuses a write with any other. `statusLabels` in config maps DTD's Matching
Gift Stage to Match Status labels; an unknown stage is stored verbatim in DTD Status (raw) and shown
as `Other`.

**People → Employer is never written.** `benevity-import` matches people by exact name plus
Employer, and DTD's company names wouldn't match Benevity's.

**DTD Company must exist on both People boards** with the same title and type.
`people-reclassification` moves nobody while a value-bearing column is on only one of them.

## Secrets

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `MONDAY_SIGNING_SECRET` | Verifies the JWT Monday signs each webhook delivery with; `MONDAY_WEBHOOK_JWT_REQUIRED` is `"true"` in both environments, so an unsigned delivery is refused | The Staff sync app's Signing Secret, Monday developer center | Rotate in the app, then `pnpm exec wrangler secret put MONDAY_SIGNING_SECRET` (`--env sandbox`); the webhook keeps working because the app owns it |

There is no DTD secret. (The old `DTD_PRIVATE_KEY` was exposed on 2026-11-03; delete any leftover
copy from the Worker and rotate the key in DTD's dashboard.) No Monday secret: access comes from the
broker.

**Decided 2026-12-02 (David): email mode, no DTD API.** DTD's API needs a paid add-on (about $5k a year, offered at half that), SVBC isn't renewing DTD after July 2028, and the manual CSV export covers DTD's own records meanwhile. So `dtd-sync` runs with `outreach.mode: "email"` and no `DTD_PRIVATE_KEY`: it pairs matches and emails non-Funraise donors itself, and never calls DTD. Leave `DTD_PRIVATE_KEY` unset; the key exposed on 2026-11-03 still needs rotating in DTD only
if DTD mode is ever revived. Before the first deploy: the email-mode sign-offs in the Worker README,
"Post-gift email (off)".

**Before the first deploy:** create the queues, apply D1 migrations `0005` and `0006`, set the secret
and fill the config ids. `.github/workers.json` has a `sandbox` entry only, so a merge to `main`
deploys the sandbox; the sandbox deploy fails without its queues (create them before merging) and
has no migrations check. The go-live change adds `"production": {}`; until migrations are applied
`scripts/ci-pending-migrations.mjs` would refuse that deploy. A production build deployed with the
placeholder config throws at load in every handler and writes nothing.

## Write switch

Key `dtd-sync:writes`. An unset key reads as `off`, so a new deployment starts as a dry run.

| Mode | Behavior |
|---|---|
| `on` | Live. |
| `off` | The weekly item and file are still made (staff can use them) but no export is recorded and nothing on Donations or People is written; hourly and nightly jobs log one line per would-be write. **An upload is dropped**; staff upload again after switching on. |
| `hold` / `unknown` | Crons are skipped. An upload is recorded and queued and retries until `on` (applied) or `off` (dropped). |

A message that exhausts its retries (about four days) goes to the dead-letter queue, where it is only
logged; staff upload the file again.

```sh
node scripts/flags.mjs dtd-sync writes off --env sandbox
node scripts/flags.mjs dtd-sync writes on --env sandbox
```

On a weekly item reaching `Done`, the Worker also writes `dtd-sync:weekly-done` (an ISO time) to the
`FLAGS` namespace. `sync-watchdog` reads it as a heartbeat and alerts when it is older than 192 hours.
The production watchdog config leaves the heartbeat out while `dtd-sync` is `notLive`; add
`{ "subject": "dtd-sync:weekly", "key": "dtd-sync:weekly-done", "maxAgeHours": 192 }` in the same change
that makes it live.

See [Operations](../07-operations.md).

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| No `DTD sync` item on a Monday | Flag `hold`/unknown, `dtdSyncBoard.boardId` still 0 (log `weekly skipped`), or the cron failed | Check the flag and the config; tail for `dtd-sync: weekly` |
| Item has no file and Status `Nothing to send` | No gift passes the rules, or DTD confirmed them all | Expected. The update gives any left-out count |
| Dropped file, nothing happens | Webhook not subscribed, JWT rejected (`MONDAY_SIGNING_SECRET` wrong or unset), or flag `off` (upload dropped) | `setup-webhook.mjs` (plan) lists subscriptions; check the secret; switch to `on` and re-upload |
| Status `Needs review` | See the update on the item: missing header, open quote, malformed rows, an export of ours failing the ownership check, over 10 MB, or the wrong column | Staff fix the file or the donor's email and upload again |
| Log `dtd-sync: apply item <id> skipped: donor mismatch` | A DTD row's email or amount doesn't match the Monday donor | Usually correct. If it's a real gift, fix the donor's email on People |
| Update says many rows not matched to a gift | Pre-migration gifts, gifts not in Monday, organization donors; Salesforce-era rows may use a 15-character Id where Monday holds the 18-character one | Expected in numbers; investigate only if recent Funraise gifts are in it |
| Gift never gets Sent to DTD | In the file but not in DTD's export: not imported, Send Emails not clicked, or Identifier changed | Compare with DTD's Import History |
| Log `dtd-sync: <job> item <id> failed <message>` | One item's write failed; the job continues | Retried next run (pairing next day); check the column or label named |
| No DTD status on a gift by an Organization or Historical donor | Those donors can't be ownership-checked | Expected |
| Match Status stops changing on a gift | Gift is paired (`Matched`) | Expected |
| Matching Donation left at Needs review | No single candidate, or match has no Amount | Staff set Matches gift by hand and Match pairing to `Staff` |
| Log `dtd-sync: prompt item <id> may have been sent`, then `stuck` each run | The send's outcome is unknown, or a run died between the claim and the result | Never retried. If the sending log shows it didn't go, delete that row from `prompts` |
| Log `dtd-sync: prompt stopped E_…` | A sender, quota or account error: nothing can send | Fix it in Cloudflare Email Sending. No gift lost an attempt; the next run continues |
| Log `dtd-sync: prompt item <id> gave up after 3 attempts` | That address was rejected three times | Fix the donor's email on People and delete the row from `prompts` |
| Prompted and matched stays near 0 | In email mode pairing can't link matches to prompted gifts by itself | Staff link them by hand (README, "Post-gift email") |
| `people-reclassification` stops moving people after setup | DTD Company landed on People but not People (Historical) | Re-run `setup-columns.mjs` until it finishes (idempotent) |
| Worker throws at load | Config placeholder left in `config/svbc.json` | Fill every id from `setup-columns.mjs` output |

DTD has no endpoint to update a match stage, so "match paid" is not written back to DTD.

## Operator scripts

- **`setup-columns.mjs`** creates the columns, the Matching Gift Program board (with DTD data from),
  the **DTD Sync** board and the "Matching gifts to follow up" view, idempotently by title, and
  prints a config-ready JSON block including `dtdSyncBoard`. Run once per environment, from the repo
  root:

  ```sh
  MONDAY_API_TOKEN=... node dtd-sync/scripts/setup-columns.mjs --donations <id> --people <id> \
    --people-historical <id> --workspace <id> --config dtd-sync/config/svbc.json [--apply]
  ```

  Without `--apply` it prints what it would create and writes nothing. It stops, naming the missing
  labels, if the new board's Status column has Monday's default labels: edit them by hand to the four
  above and re-run. The People (Historical) id is `boards.historical.boardId` in
  `people-reclassification/config/svbc.json`. Afterwards run
  `MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace <id>` to preview the 🔒
  renames, then again with `--apply`. Read the preview: it renames anything else unmarked too.

- **`setup-webhook.mjs`** subscribes the From DTD webhook as the Staff sync app, through the broker
  (`MONDAY_AUTH_URL`, `START_KEY`), so deliveries are signed. Plan first; `--apply` makes it.

  ```sh
  MONDAY_AUTH_URL=... START_KEY=... node dtd-sync/scripts/setup-webhook.mjs \
    --config dtd-sync/config/svbc.json --worker-url https://<worker>.workers.dev [--apply]
  ```

- **One-time history load:** before the first weekly run, export DTD's Donations for all dates
  (records start 2026-07-11; about 155 KB) and drop the file on a `DTD backfill` item on the DTD Sync
  board. It is not a weekly item, so it doesn't set the watchdog heartbeat.

- **Sandbox cleanup:** DTD has no sandbox account, so a sandbox file imported into DTD lands in the
  real account. Import it under the `SVBC Sandbox Test` campaign, then undo it in Import History.

## Changing it

Key files:

- `src/index.ts`: cron and queue dispatch, and the write-switch disposition.
- `src/jobs/weekly.ts`: the weekly item and file. `src/manual/outbound.ts`: which gifts go in it
  and DTD's import CSV. `src/manual/exportCsv.ts`: parsing DTD's export.
- `src/webhook/route.ts`, `src/consumer/ingestExport.ts`, `src/jobs/applyRecords.ts`: an upload,
  from webhook to writes.
- `src/jobs/pairing.ts`, `summary.ts`: the nightly and hourly jobs.
- `src/mapping/eligibility.ts`: send rules. `src/mapping/status.ts`: status labels.
- `src/pairing/pair.ts`: pairing rules.
- `src/monday/syncBoard.ts`: the DTD Sync board client.
- `src/db/`, `migrations/`: D1 (`0006_uploads.sql` is the latest).

Gotchas:

- `src/flags.ts`, `src/monday/graphql.ts`, `src/monday/outage.ts` and `src/mondayJwt.ts` are
  byte-identical copies; edit the canonical files (see [Development](../05-development.md)).
- Logs scrub emails. Keep it that way; `scripts/check-log-safety.mjs` runs in CI.
- CPU limit is 30 seconds, since the crons walk whole boards; the webhook route only records and enqueues.

Test and deploy from `dtd-sync/`:

```sh
pnpm test
pnpm run typecheck
pnpm exec wrangler d1 migrations apply svbc-dtd-sync-sandbox --remote --env sandbox
pnpm exec wrangler d1 migrations apply svbc-dtd-sync --remote
pnpm run deploy:sandbox
pnpm run deploy
```

First deploy order, per environment: create the board and fill the config ids, create the queues,
apply migrations, set `MONDAY_SIGNING_SECRET`, deploy, subscribe the webhook, set writes `on`, then
run the UAT (and, in production, the one-time history load). The README's "Operator setup" has the
full checklist. See [CI and deploy](../06-ci-and-deploy.md).

## Further reading

- [dtd-sync/README.md](../../../dtd-sync/README.md): file formats, send rules, pairing rules, operator setup.
- [DTD weekly sync runbook](../../runbooks/dtd-weekly-sync.md) and the
  [UAT script](../../uat/dtd-sync.md).
- [Manual-sync design](../../../docs/superpowers/specs/2026-12-01-dtd-manual-sync-design.md); the
  earlier [API design](../../../docs/superpowers/specs/2026-11-03-dtd-sync-design.md) is superseded.
- [benevity-import](benevity-import.md): writes the Matching Donations this Worker pairs.
- [member-portal/README.md](../../../member-portal/README.md): reads the Match Status and DTD match link columns.
- Core chapters: [Architecture](../02-architecture.md), [Operations](../07-operations.md),
  [Troubleshooting](../08-troubleshooting.md)
