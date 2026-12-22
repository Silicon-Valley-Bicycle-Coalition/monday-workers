# benevity-import

[Appendix A](../reference/benevity-import.md) lists this Worker's routes, crons, queues, storage and bindings.

Deployed as `svbc-benevity-import` (production) and `svbc-benevity-import-sandbox` (sandbox). It
answers on `benevity.workers.bikesiliconvalley.org` (sandbox: `benevity.workers.sandbox.bikesiliconvalley.org`),
where Monday and Box call it; the production `workers.dev` address is off ([#379](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/379)); the sandbox one still answers. It gets Monday access from the
`monday-auth` broker's `SyncToken` entrypoint (the Staff sync OAuth app).

## What it does

Employer matching gifts arrive through Benevity, which pays SVBC in disbursements and publishes a
CSV report for each one. Staff drop that report on the **Benevity Uploads** board. This Worker
turns each row into Donations items (an employee gift and/or a company match), linked to the
paying Organization and, when Benevity disclosed it, the employee in People. Anything it can't
resolve goes on a worklist instead of being guessed. If it stops, matching gifts must be keyed by
hand again.

## Trigger and data flow

Two Monday webhooks, one Box webhook, a queue with a dead-letter queue, and a daily cron.

| Trigger | What it does |
|---|---|
| `POST /webhooks/monday/benevity-upload?secret=…` | Monday `change_specific_column_value` webhook on the Uploads board's file column |
| `POST /webhooks/monday/benevity-retry?secret=…` | Monday `change_specific_column_value` webhook on the worklist **Retry** status column |
| `POST /webhooks/box/benevity-dropoff` | Box `FILE.UPLOADED` webhook on the drop-off folder (Membership-contributions reports in production). Authenticated by Box's signature, not a URL secret. See "Box drop-off" |
| `GET /health` | Liveness check |
| Queue `benevity-import-writes` | Ingests uploads and writes rows |
| Queue `benevity-import-writes-dlq` | Consumed by this Worker; turns dead gifts into worklist items |
| Cron `15 9 * * *` (production only) | Purges raw rows from D1, then (writes `on` only) posts worklist items for dead-lettered rows, 25 per run |

Flow for one upload:

1. A staff member attaches the Benevity report to an item on the Benevity Uploads board.
2. The upload route records the upload in D1 `uploads` and enqueues one message. It does not fetch
   or parse in the request.
3. The consumer fetches the file through Monday's `assets` query. Files over 2 MB are refused and
   the upload is marked `error`.
4. The file is split into one or more disbursement blocks (a download can bundle several). Each
   block is validated on its own header and on its trailer total against the sum of its rows, and
   stored in D1 `disbursements`.
5. Rows are upserted into D1 `rows`, keyed on Benevity Transaction ID. The key is global, so the
   same gift in two overlapping files is one row. One queue message is sent per row not yet written.
6. Per row: resolve the company to an Organization (exact name, then Also known as), resolve the
   employee to a Person (email, then name plus Current employer affiliation), split into gift and
   match, write the Donations items. Each item is stamped with its Transaction ID before the row is
   marked `written`.
7. Unresolved company, ambiguous person, non-USD currency, negative amount or a failed block total
   → no write; a worklist item is posted on the Uploads board with a Reason, and the row goes to
   `needs-review`.
8. Staff fix the cause in Monday and set the item's Retry column to **Retry**. The retry route
   re-enqueues the row (or every held-back row of a block) and sets the item to **Queued**. The
   consumer then sets it to **Done**, or back to **Needs review** with a new Reason.

## Box drop-off

Staff save the CSV downloaded from Benevity into the Box folder **Membership-contributions
reports**. The Worker attaches it to a new item on Benevity Uploads, imports it exactly as if it
had been attached by hand, files each new disbursement beside it as `YYMMDD Benevity <net>.xlsx`
(the latest donation date and the Net Total Payment, for example `261130 Benevity 1498.16.xlsx`),
and then deletes the CSV. Design:
[the spec](../../superpowers/specs/2026-12-10-benevity-box-dropoff-design.md); setup:
[Box drop-off runbook](../../runbooks/benevity-box-dropoff.md); technical detail:
[`benevity-import/README.md`](../../../benevity-import/README.md#box-drop-off).

- Only a `.csv` directly in the folder counts. A CSV in a subfolder, or any other file type
  (including the Worker's own workbooks), is ignored.
- A workbook is written only for a disbursement that is new to D1 `disbursements` and whose Period
  Ending is on or after `minDisbursementDate`. A repeat, an older one, or one whose workbook name
  already exists in the folder is skipped (and never overwritten). D1 `box_dropoffs` records each
  drop-off, one row per Box file and version.
- Box access is a Client Credentials Grant app per environment; its five secrets are listed under
  Secrets. A Box failure retries on the queue's backoff.

Before creating a Donations item the consumer searches for the Transaction ID, so a retry after a
lost status update adopts the existing item rather than creating a duplicate. Worklist items work
the same way through the worklist `Key` column.

Disbursements whose **Period Ending** is before `benevityImport.minDisbursementDate` are skipped
whole, because migrated Salesforce history has no Transaction IDs. Each skipped disbursement still
gets a worklist item ("Skipped, not imported") with its row count, date range and total. Setting
Retry on it imports it anyway; only do that if staff never keyed it into Salesforce.

## Monday boards and columns

Board and column ids live in `config/svbc.json` (production) and `config/sandbox.json`, validated
on the first request.

| Board | Columns | Access |
|---|---|---|
| Donations | Donor, Matched By, Amount, Date, Benevity Disbursement Date, Fiscal Year Ending, Status, Gift Type, Anonymous Donor, Benevity Transaction ID | Write (and read Transaction ID) |
| People | Personal Email, Household Email, Employer | Read |
| Affiliations | Person, Organization, Work Email, Status | Read (only `Current` counts) |
| Organizations | Name, Also known as | Read |
| Benevity Uploads | File column; worklist group; Reason, Email, Company, Amount, Date, Key; Retry status | Read file; write worklist |

Labels the Worker depends on, which must exist exactly:

- Donations **Status** `Received`; **Gift Type** `Donation` / `Matching Donation`.
- Uploads **Retry**: `Needs review`, `Retry`, `Queued`, `Done` (names configurable in
  `uploadsBoard.retry.labels`).

Fiscal Year Ending is written as the bare ending year (`2027` for a 2026-09-20 gift), the same
shape `funraise-sync` and `salesforce-import` use. The Benevity Disbursement Date column is not
created by `salesforce-import`; a rebuilt Donations board needs it added by hand before the first
upload, or every create fails.

## Secrets

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `BENEVITY_WEBHOOK_SECRET` | `?secret=` on both Monday webhook URLs; routes return 401 without it | Generated by the operator (any random string) | `cf workers secrets update BENEVITY_WEBHOOK_SECRET --worker svbc-benevity-import` (`--worker svbc-benevity-import-sandbox` for sandbox), then delete and re-register **both** Monday webhooks with the new URL |
| `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID` | The Box app (Client Credentials Grant) the drop-off reads and writes the folder as. One app per environment | Box Developer Console, then Admin Console authorisation | Reset the secret in the Developer Console, then `cf workers secrets update` (with `--worker svbc-benevity-import`, or `svbc-benevity-import-sandbox` for sandbox) |
| `BOX_WEBHOOK_PRIMARY_KEY`, `BOX_WEBHOOK_SECONDARY_KEY` | Verify Box's webhook signature; the route returns 401 without a match | Box Developer Console, the app's Webhooks tab | Generate a new key there, set it as the secondary, then the primary, so one always verifies. Runbook: Rotating the signature keys |
| `MONDAY_API_TOKEN` (optional) | Fallback Monday token from the OAuth cutover; the `MONDAY_AUTH` binding is preferred | Monday (SVBC Integration user) | Delete once the binding is confirmed working. Don't add new uses. See [accounts and access](../03-accounts-and-access.md) |

The secret appears in Workers Logs request URLs. Keep log access limited, and rotate if logs are
ever shared (root README, "Webhook secrets in the URL").

## Write switch

Key `benevity-import:writes`. Unlike most queue Workers, the retry route writes to Monday itself,
so the switch gates both webhook routes. The subscribe challenge is always answered.

| Mode | Behavior |
|---|---|
| `on` | Normal. |
| `hold` / `unknown` | Both Monday webhook routes return **503** before any D1 or Monday call, so Monday redelivers later. Queued row writes retry with backoff. The dead-letter sweep doesn't run. |
| `off` | Upload route still records the upload and enqueues it stamped `dropped`. The consumer records disbursements and rows but makes no Monday write (logged as `"writeSwitch":"skipped"`). Retry route logs a skip and returns 200; the item stays at Retry. |

**Box drop-off.** The Box route differs under `hold`/`unknown`: it does **not** answer 503, since
Box redelivers only for a limited window and a long hold would lose the drop-off. It records the
drop-off, enqueues it unstamped and answers 200; the consumer leaves it on the queue with backoff
and processes it once writes are `on`, with nothing to re-save. A hold longer than about four days
(the queue's retry budget) dead-letters it without a Review item, so save any CSV dropped early in
such a hold again after the flip. `off` records the drop-off stamped `dropped` and the consumer makes no Monday or
Box write (the CSV stays in the folder). As with uploads, a drop-off made under `off` is not
filed later on its own: once writes are `on`, save the CSV into the folder again (a new version is
a new drop-off).

The daily raw-row purge is D1-only and runs in every mode. The dead-letter consumer marks rows in
D1 in every mode but posts worklist items only under `on`.

**A report uploaded under `off` is not written later on its own.** Its rows stay `ingested`. Once
writes are `on`, upload the same file again as a new file on the Uploads board; the consumer finds
the recorded disbursement and re-sends every row still at `ingested`.

See [Operations](../07-operations.md) for the switch itself.

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| Upload item does nothing; Worker logs 401 | Webhook URL secret doesn't match `BENEVITY_WEBHOOK_SECRET` | Re-register the webhook with the current secret, or rotate (see Secrets) |
| Upload ignored after webhook rebuild | Webhook registered as `change_column_value` with a column config (Monday rejects it) or unscoped | Register `change_specific_column_value` with `config: {"columnId": "<file column id>"}` |
| Every Donations create rejected | A column in config is missing on the board, often Benevity Disbursement Date after a rebuild | Add the column, update config, redeploy |
| Worklist item: company didn't resolve | Benevity company string doesn't match an Organization's Name or Also known as | Add the string to the right Organization's Also known as (semicolon between names), or create the Organization; then set Retry |
| Worklist item lists several candidate people | Shared household email, or ambiguous name + employer | Fix the Person in Monday (add the disclosed email), then Retry |
| Block item about totals; no rows written | Row sum didn't match the block's reported gross total | Check the report. If the rows are right, set Retry; all held rows are released |
| Block whose header failed | File malformed | Retry does nothing. Fix the file and upload it as a new file |
| Staff get a CSV of `validation_error` rows ("Name must not be empty") | The report went through the board's **Import** menu, Monday's own spreadsheet importer, not this Worker. Nothing was created | Attach the report to an item's file column on the Uploads board instead |
| Retry puts item back to Needs review, reason about retention | Row's raw data was purged after `unresolvedRowRetentionDays` (365) | Enter the gift by hand from the report |
| Worklist item "Couldn't write this gift to Monday…" | Row dead-lettered after about four days of failed writes | Fix the cause (often a Monday outage or a bad column), then Retry |
| Upload marked `error`, `console.error` names the asset | File over 2 MB, or the asset fetch or a D1 block write kept failing (upload dead-lettered) | Fix the cause, upload the same file again; it resumes from what's recorded |
| Re-uploading a report imports nothing | Expected. Rows already seen are skipped; re-upload is not a retry | Use the worklist Retry column |
| Nothing happens under `hold`; Monday shows failed deliveries | 503 by design | Set writes `on`; Monday redelivers |
| A CSV saved in Box does nothing | It is in a subfolder, not a `.csv`, or is not a Benevity report (its first line isn't `Donations Report`); or the Box secrets or webhook aren't set up in this environment; or it was saved before setup | Save it directly in the watched folder. After setup, save the CSV again |
| A CSV is still in the folder, but its item and workbooks were made | `kept`: a block of the report has a header error (that block has no workbook, and the CSV is its only copy in the folder), or a newer version of the file was saved meanwhile | Fix the report (re-download it) and save it again; the newer version is processed on its own. For a header error, see "Block whose header failed" |
| Review item `Benevity drop-off <Box file id>` on the Uploads board | `error`: the drop-off failed in a way retrying won't fix (Box or Monday refused a request, the file is over 2 MB or unreadable as a report) | Read the Review item. Fix the cause, then save the CSV into the folder again: a new version is a new drop-off. Exceptions in the next two rows |
| Review item: "imported into Monday, but the CSV left the Box folder before its workbooks were filed" | The CSV was deleted or trashed mid-processing (a CSV moved elsewhere is still filed and deleted) | Nothing to re-save. File the workbooks by hand from the report attached to the item (the Review item names the Disbursement IDs). Do not save the CSV again once the workbook is filed and moved on, or a second workbook may be written |
| Review item: "imported and its workbooks filed, but the CSV could not be removed" | Box refused the delete (permissions, or a lock) | Delete the CSV by hand. Nothing else is left to do |
| A disbursement got no workbook | It is a repeat (its Disbursement ID is already in D1), its Period Ending is before `minDisbursementDate`, or a file of that name already exists in the folder | Expected. The CSV is still imported and deleted. File it by hand if a workbook is genuinely missing |
| Retry column change ignored | `uploadsBoard.retry` is `null` in config, or the Retry webhook isn't registered | Provision the column and webhook, update config |
| Gifts uploaded again after boards were rebuilt are skipped | D1 still marks them `written` against the old boards | Reset D1 (see Operator scripts) |

To list dead-lettered rows:

```sh
pnpm exec cf d1 query 0f52790b-9707-4160-9cbf-54e8a560198e --sql \
  "SELECT transaction_id, worklist_item_id, error FROM rows WHERE error LIKE 'dead-lettered after retries: %'"
```

## Operator scripts

Operator actions are cf, the repo-root CLIs and one Worker script:

- Register, list or delete the Box webhook (from the repo root; the keychain asks for its
  password, and the address is the Worker's Custom Domain URL
  `https://benevity.workers[.sandbox].bikesiliconvalley.org/webhooks/box/benevity-dropoff`):
  `node scripts/keychain-env.mjs run --env production -- node benevity-import/scripts/register-box-webhook.mjs --env production --address <url>`
  (also `--dry-run`, `--list`, `--delete <id>`). Runbook:
  [Box drop-off](../../runbooks/benevity-box-dropoff.md).

- Set the write switch:
  `node scripts/flags.mjs benevity-import writes on --env production` (or `--env sandbox`).
- **Reset D1 after the Donations, People or Organizations boards are rebuilt** (webhooks off
  first). Export first to a directory outside the repo, since raw rows hold donor PII:

  ```sh
  CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 \
    pnpm exec wrangler d1 export svbc-benevity-import --remote --output <dir>/svbc-benevity-import.sql
  pnpm exec cf d1 query 0f52790b-9707-4160-9cbf-54e8a560198e --sql \
    "DELETE FROM rows; DELETE FROM disbursements; DELETE FROM uploads; DELETE FROM aliases;"
  ```

  The export stays on Wrangler (with its own login): cf has no `d1 export`. Delete in that order
  (foreign keys). For the sandbox, export `svbc-benevity-import-sandbox` and run the query against
  its id, `e71ba272-31f4-41d1-ae35-6a5c8a108631`, with `--mode sandbox`. Afterwards the Worker no longer knows what it imported, so set
  `minDisbursementDate` to the new data freeze date and make sure no disbursement is both keyed by
  hand and uploaded.

## Changing it

Key files:

- `src/webhook/route.ts`: both webhook routes, secret check, write-switch gate.
- `src/consumer/processDropoff.ts`, `src/box/` (client, signature), `src/workbook/`, `src/db/boxDropoffs.ts`: the Box drop-off.
- `src/consumer/ingestUpload.ts`, `src/parse/`: fetch, size cap, block splitting, CSV parsing.
- `src/consumer/processBatch.ts`, `src/matching/`, `src/mapping/giftSplit.ts`: resolution and the
  Donations write.
- `src/consumer/deadLetters.ts`: DLQ consumer and daily sweep.
- `src/config.ts`: config validation. `config/split.test.ts` fails if sandbox and production share
  an id.
- `migrations/`: D1 schema (`uploads`, `disbursements`, `rows`, `aliases`, `box_dropoffs`).

Gotchas:

- `src/flags.ts`, `src/monday/graphql.ts` and `src/monday/outage.ts` are byte-identical copies.
  Edit the canonical file and copy it over (see [Development](../05-development.md)).
- Alias learning is not wired up: `learnAlias` exists but nothing calls it. Staff teach a name
  by adding it to the Organization's Also known as column.
- The Comment, Reason, Source, Activity and Project fields are parsed into `ParsedRow.notes` but
  never written to Monday.
- Never write a donor's postal address to Monday from this Worker.

Test and deploy from `benevity-import/`:

```sh
pnpm test
pnpm run typecheck
pnpm run deploy             # production
pnpm run deploy:sandbox     # sandbox
pnpm exec cf d1 migrations apply 0f52790b-9707-4160-9cbf-54e8a560198e
pnpm exec cf d1 migrations apply e71ba272-31f4-41d1-ae35-6a5c8a108631 --mode sandbox
```

Local development against the sandbox config is `pnpm run dev:sandbox`; plain `pnpm run dev` uses
production config. Local dev has no broker, so put a `MONDAY_API_TOKEN` in `.dev.vars`. See
[CI and deploy](../06-ci-and-deploy.md).

## Further reading

- [benevity-import/README.md](../../../benevity-import/README.md): input format, gift splitting,
  resolution rules, idempotency and the migrated-history cutoff in full.
- [Box drop-off runbook](../../runbooks/benevity-box-dropoff.md)
- [Box drop-off design](../../superpowers/specs/2026-12-10-benevity-box-dropoff-design.md)
- [Staff UAT script](../../../docs/uat/benevity-import.md)
- [Write switch design](../../../docs/superpowers/specs/2026-10-26-write-switch-design.md)
- [Sandbox environment design](../../../docs/superpowers/specs/2026-09-18-sandbox-environment-design.md)
- [Monday OAuth broker design](../../../docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md)
- [Migration hold runbook](../../../docs/runbooks/migration-hold.md)
- Core chapters: [Architecture](../02-architecture.md), [Operations](../07-operations.md),
  [Troubleshooting](../08-troubleshooting.md)
