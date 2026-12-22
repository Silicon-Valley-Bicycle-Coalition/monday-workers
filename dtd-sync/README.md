# dtd-sync

**Status:** Reworked on 2026-12-01 into a **weekly manual CSV sync**, and on 2026-12-02 cut down to
its inbound half: the DTD API path (pull, push, the client and its key) is gone, and so is the weekly
import file. Nothing is sent to DTD. Built and tested. **Sandbox (2026-12-16):** the DTD Sync board and
columns exist and their ids are in `config/sandbox.json`, D1 migrations `0001` to `0006` are applied,
and `svbc-dtd-sync-sandbox` is deployed. **2026-12-21:** the sandbox webhook was remade under SVBC
Sandbox Integration and a DTD export dropped on the board finished `Done`.
**Production (2026-12-21):** the board, columns and Matching Gift Program board exist and their ids
are in `config/svbc.json`; `svbc-dtd-sync` deploys from `main` once its D1 migrations are applied
(Operator setup, Production steps 2 to 7).
**Priority:** Post-migration, non-blocking. Donors who give outside Funraise get no matching-gift
prompt until the post-gift email is switched on (see "The ask" and "Post-gift email (off)").
**Stack:** TypeScript, one weekly cron plus an hourly and a nightly one, one webhook route, a queue,
D1, the write switch and sandbox environment shared by the other Workers (see `../README.md`).
**Design:** [`docs/superpowers/specs/2026-12-01-dtd-manual-sync-design.md`](../docs/superpowers/specs/2026-12-01-dtd-manual-sync-design.md)
(the original API design, now superseded:
[`2026-11-03-dtd-sync-design.md`](../docs/superpowers/specs/2026-11-03-dtd-sync-design.md)).
**Staff steps:** [`docs/runbooks/dtd-weekly-sync.md`](../docs/runbooks/dtd-weekly-sync.md); UAT:
[`docs/uat/dtd-sync.md`](../docs/uat/dtd-sync.md).

## The ask

SVBC uses [Double the Donation](https://doublethedonation.com/) (DTD, "360MatchPro") to find out
where a donor works and prompt them to request an employer matching gift. DTD gets gifts two ways:
Funraise sends online gifts to it directly, and until 2026-10-23 DTD also pulled gifts from
Salesforce every few hours. That feed was the only path for gifts Funraise doesn't handle
(Eventbrite ticket donations and hand-entered gifts). It stopped when its token lapsed, and the
integration was removed from DTD because Salesforce is being retired. Nothing replaced it.

DTD has no Monday.com integration, and nobody at SVBC sees what DTD knows without logging into DTD.

**DTD's answer, 2026-12-01: its API needs a paid account upgrade, and SVBC is not buying it.
Decided 2026-12-02 (David): no gifts go to DTD at all.** The API add-on is about $5,000 a year
(offered at half that), SVBC is not renewing DTD after July 2028, and sending gifts by hand-imported
file would only have DTD email donors a second time alongside our own email. So outbound to donors is
this Worker's own post-gift email, and DTD stays a source of match status that staff bring in by
file. DTD's Standard plan includes a CSV export in its web app, so this Worker does the data work and
staff move one file a week (about two minutes, Felicia Ward):

* **asks for the export.** Every Monday it creates a "DTD sync <date>" item on the DTD Sync board,
  Status `Waiting for export`, with a note on how to download DTD's Donations CSV;
* **reads DTD's export.** Staff send that file with the board's **Upload DTD file** form (its
  pinned view), or drop it on the item. The Worker writes each record's match
  status and employer back onto Donations and People, so staff can follow up and the member portal
  can show the result;
* **emails** non-Funraise donors itself (built, off; see "Post-gift email");
* **pairs** each Matching Donation (written by `benevity-import` or by staff) to the gift it
  matched, so the program's effectiveness can be reported;
* **summarizes** the program per fiscal year on a Matching Gift Program board.

The weekly steps for staff are in [`docs/runbooks/dtd-weekly-sync.md`](../docs/runbooks/dtd-weekly-sync.md).

## The weekly routine

```
Cron 0 15 * * 2  (Mondays 15:00 UTC, 7 or 8 am Pacific; Cloudflare counts 1 = Sunday)
  └─ weekly   create the "DTD sync <YYYY-MM-DD>" item on the DTD Sync board (jobs/weekly.ts)
                 · Owner = dtdSyncBoard.ownerUserId (Felicia Ward in production; a staff test user in the sandbox), so Monday notifies her
                 · Status `Waiting for export` and one update: send DTD's Donations CSV (Donations,
                   last 90 days, CSV Download) with the Upload DTD file form, or drop it into From DTD
                 · nothing is sent to DTD; a rerun the same Monday finds the item by name and does nothing
              then remove the files from items older than 8 weeks (the items and their notes stay)

Staff (Felicia)
  1. DTD: Donations, date range the last 90 days, CSV Download
  2. send that file with the board's Upload DTD file form (a form view, the board's pinned view,
     that makes an item of its own with the file in From DTD), or drop it on the item's From DTD column

Monday webhook on From DTD  →  POST /webhooks/monday/dtd-export  (JWT-verified)
  └─ webhook   records the file in D1 `uploads` (deduped by asset id) and enqueues it
  └─ queue     dtd-sync-exports → consumer/ingestExport.ts → jobs/applyRecords.ts
                 · Status `Done` and an update with counts, or `Needs review` and an update saying why
                 · on any item but a backfill (a name with "backfill" in it, any case) whose file was read and applied (Done, or Needs review caused only by row problems: malformed rows or ownership mismatches), FLAGS `dtd-sync:weekly-done` = now (the watchdog's heartbeat); nothing is written when nothing was applied
                 · a file that ends Done on an item the form made (not a weekly or backfill item) also sets every weekly item still `Waiting for export` to Done, with a note naming the form's item; a failure there is only logged

Cron 15 * * * *  (hourly, UTC)
  └─ pairing  Matching Donation items with no link → Matches gift + Match pairing; then every
              linked Matching Donation (Staff included) → its gift's Match Status `Matched`
              (it only reads and writes Monday). With outreach in email mode, then the post-gift email.

Cron 0 10 * * *  (nightly, UTC)
  └─ summary  Matching Gift Program board: one row per fiscal year (current and previous),
              recomputed from scratch each run, plus DTD data from (the earliest DTD record held)
```

### What applying an export does

Each row is resolved to a Donations item by Identifier: the Funraise ID, else the Salesforce ID, else
our own `monday-<itemId>`, which counts only if the D1 `pushes` ledger shows an export contained it
(an item on another board doesn't count). The Worker no longer exports, so a new `monday-<id>` row
never resolves; the ledger and this gate stay for legacy rows (the Worker never ran in production, so there are none yet). Then:

* Donations: **Match Status** (mapped from Matching Gift Stage and Employer Identification through
  `statusLabels`), **DTD Status (raw)** (the stage text as exported, so a mapping can be fixed without
  re-importing) and **Match Company**;
* People: **DTD Company**, only when the donor is on People (not Organizations or People (Historical));
* ledger: `confirmedAt` for every legacy `monday-<id>` row seen, then **Sent to DTD** on the gift.
  **Sent to DTD is a legacy field: nothing sets it now** except an export row for a gift an earlier build sent (none in production).

**Ownership check.** DTD's data entry is open to anyone who can upload a file or, formerly, held the
public key, so a row is written only when the Worker can tie it to the item: for every resolved item
the row's donor email (trimmed, case-insensitive) must equal the donor's People personal or household
email, and the amounts must agree within 1%. A row that fails is counted and never written; if it is
one of ours (`monday-<id>`) the item goes to `Needs review`. Rows that don't resolve to a gift
(pre-migration gifts, gifts not in Monday, donors on Organizations or People (Historical)) are
expected every week: they are counted in the update and kept in D1 for the next file, never
created in Monday and never a reason for `Needs review`. Retries re-apply the check from a stored
SHA-256 of the email (migration `0002_add_donor_email_hash.sql`), never the address. Residual risk:
someone who knows a donor's email and the gift amount can still pass the check.

**`Needs review`** means staff must act: a required header is missing, a quote is left open, rows are
malformed, one of our own exports failed the ownership check (the note lists the failing `monday-<id>` identifiers), the file is over 10 MB, or the file is
not in that item's From DTD column.

**Under the write switch**, `on` writes. `off` still creates the weekly item (staff can use it) but
deletes no old files, writes nothing to Donations or People, and drops an upload (staff upload
again after switching on). `hold` or unknown skips the cron and leaves an upload recorded and queued,
retrying until `on` or `off`. A message that exhausts its retries (about four days) goes to the DLQ,
where it is only logged, and needs a re-upload.

### Which gifts get the email

Nothing is sent to DTD, so there is no weekly file and no "which gifts are sent" list for DTD. The
send rules in `src/mapping/eligibility.ts` (`config.push`) now decide only which gifts the post-gift
email may go to, and the email adds its own rules (see "Post-gift email (off)"). In short, a gift
qualifies when all hold: Gift Type is `Donation`, `Event Ticket` or `Board Donations`
(`push.giftTypes`); Status is `Received`; Amount > 0; the donor is a Person with an email; the gift
date is inside `push.windowDays` (45); and it has not been marked Sent to DTD (legacy; nothing sets it now).

**Never** (each is a config list or a hard rule in `src/mapping/eligibility.ts`):

* Gift Types `Matching Donation`, `Sponsorship`, `Grants`, `Contracts`, `Membership`
  (`push.excludeGiftTypes`);
* anything with a Funraise ID (Funraise already sends it to DTD) or a Benevity Transaction ID
  (workplace giving, matched inside Benevity);
* Anonymous Donor items, and any Status other than `Received` (refunded, failed, pending);
* an item whose Sent to DTD date is already set (legacy; nothing sets it now);
* a donor with no email;
* a donor whose email is not in the sandbox allow-list (below).

DTD's export file holds donor names and emails, so it lives only on the private DTD Sync board: the
Worker never logs a row, and the fixed update texts carry counts only.

### Pairing rules

A Matching Donation is linked to the gift it matched (Donations → **Matches gift**), and **Match
pairing** records how:

1. **Certain:** the same Benevity row. A Matching Donation whose Benevity Transaction ID is
   `<id>-match` links the gift with Transaction ID `<id>`. "Certain" names the rule; the Match
   pairing value written is `Auto`, as for rule 2.
2. **Auto:** exactly one candidate gift from the same company (normalized name) within 18 months
   before the match (`pairing.windowMonths`) whose amount is at least the match amount × (1 − 0.01)
   (`pairing.amountTolerance`). A match with no Amount can't be size-checked, so it goes to review.
   A gift's company is the one DTD's export gave it. With `outreach` set, a gift DTD has no record
   of (every gift the post-gift email goes to) takes the donor's Employer Name on People instead,
   read as the matching list's name when it is a listed employer or alias ("Alphabet" pairs as
   Google). The match's company is its Matched By organization, so a match without one goes to review.
3. **Needs review:** anything else (no candidate, several, or no match Amount). Staff pick the gift
   by hand. Until they do, the Worker re-evaluates the match once a day (a candidate gift or company
   may have turned up) rather than every hour; a new match is evaluated on the next run.
4. **Staff:** a link made by hand and locked by setting Match pairing to `Staff`; the Worker never
   overwrites it.

A paired gift's Match Status is `Matched`, and applying an export stops overwriting Match Status on
it. Every hourly run re-checks this for each linked Matching Donation in the window, Staff links
included, and sets `Matched` where it is missing (a hand link, or a write that failed after its link
was made).

## DTD file formats

Recorded 2026-12-01 from SVBC's DTD account (Standard plan) for the weekly manual sync
(`docs/superpowers/specs/2026-12-01-dtd-manual-sync-design.md`).

**Import (historical; the Worker no longer builds this file).** Data Import/Export → Data Import,
"Add New Records". It was to be the header row of DTD's sample file, in this order, which DTD
auto-maps. A test record imported with Identifier `monday-test-2026-12-01` came back in the Donations
export with the same Identifier and Source `CSV Import`; it was then removed with Import History →
Undo.

```
Campaign,Identifier,Donation Amount,Email,Phone,First Name,Last Name,Company,Timestamp
```

Only Campaign and Identifier are required. Set the wizard's time zone to **Pacific Time**
(timestamps without a zone default to Eastern). **Importing sends no email by itself:** each import
row in Import History has a **Send Emails** button for its "Identification in Progress" stream,
which staff click after the import.

**Export** (what the Worker reads: Donations → date range → CSV Download; the visible columns don't
limit it):

```
Timestamp,First Name,Last Name,Donation Amount,Email,Phone,Campaign,Company,Entered Company,Status,Identifier,Insights,Emails,Forms URL,Matching Gift Eligible,Volunteer Grant Eligible,Source,Promise Amount,Matched Amount,Promise Created On,Custom Fields,Matching Gift Stage,Employer Identification,Corporate Giving Platform,salutation
```

Values seen in the all-time export (537 records, which reach back only to 2026-07-11):

| Column | Values |
|---|---|
| Source | `Funraise` (Identifier: 8 digits, the Funraise donation id), `Salesforce` (Identifier: the 18-character Salesforce Id), `CSV Import` (our `monday-<id>`) |
| Matching Gift Stage | `Employer Identification in Progress`, `Waiting for Donor`, `Match Initiated`, `Closed (Program Eligibility)`, `Closed (No Matching Gift Program)`, `Closed (Declined to Provide)` |
| Status | `Unknown Employer`, `Waiting for Donor`, `Match Initiated`, `Ineligible` |
| Employer Identification | `In Progress`, `Complete`, `Declined to Provide` |
| Matching Gift Eligible | `true`, `false`, blank |
| Donation Amount | plain number, no `$` or commas (`25`, `12.5`, `112.00`) |
| Matched Amount | always blank so far |

## APIs & auth

| System | How | Notes |
|---|---|---|
| DTD | None. No API calls, no DTD secret and nothing sent: staff carry one export file from DTD's web app to the DTD Sync board by hand each week. | DTD's 2026-12-01 answer: the API needs a paid upgrade, which SVBC is not buying. |
| Monday | The `monday-auth` broker's Staff sync app, bound as `MONDAY_AUTH` (`SyncToken` entrypoint). | Same arrangement as the other Workers; no Monday token here. |
| Monday webhook | `POST /webhooks/monday/dtd-export` on `https://dtd.workers.bikesiliconvalley.org` in production (a Custom Domain; workers.dev off) and on `https://dtd.workers.sandbox.bikesiliconvalley.org` in the sandbox (its workers.dev host stays on until the sandbox webhook is remade there with `scripts/move-monday-webhooks.mjs --worker dtd-sync --env sandbox`, #379). Monday's JWT is required: secret `MONDAY_SIGNING_SECRET` (the Staff sync app's), var `MONDAY_WEBHOOK_JWT_REQUIRED` `"true"`, account id from `config.monday.accountId`. | Subscribed by `scripts/setup-webhook.mjs`. The route ignores any event that isn't the From DTD column of the DTD Sync board, so a placeholder `boardId` of 0 ignores everything. |
| Queues | `dtd-sync-exports` and its `-dlq` (`-sandbox` suffix in the sandbox). | The consumer retries with the fleet's outage policy (about four days); the DLQ consumer only logs. |
| D1 | `DB`: `dtd_records` (rows not yet resolved to a gift), `pushes` (the export ledger), `uploads` (one row per accepted file), `sync_state` (pairing review sweep), `prompts` (post-gift email). | Migrations `0001` to `0006`; `0005_manual_ledger.sql` and `0006_uploads.sql` are the weekly sync's. |

**Decided 2026-12-02 (David): email mode, no DTD API, no gifts sent to DTD.** DTD's API needs a paid add-on (about $5k a year, offered at half that), SVBC isn't renewing DTD after July 2028, and the manual CSV export covers DTD's own records meanwhile. So `dtd-sync` is meant to run with `outreach.mode: "email"` and no `DTD_PRIVATE_KEY`: it pairs matches and emails non-Funraise donors itself, and never calls DTD. Both configs still ship `outreach: null` until the sign-offs under "Post-gift email (off)" are done.

**No endpoint updates a match stage, so "match paid" is not written back to DTD.** "Matched" in
Monday comes from pairing a Matching Donation to its gift, not from DTD.

## Monday targets and config

`config/sandbox.json` (CRM Sandbox v4) and `config/svbc.json` (production), chosen by the
`ENVIRONMENT` var; the config is validated at load and rejects an unfilled placeholder, except in
`dtdSyncBoard` while its `boardId` is 0 (the weekly job then logs and skips, and the webhook route
ignores events).

| Key | What it is |
|---|---|
| `monday.accountId` | The Monday account a webhook JWT must name |
| `boards.donations`, `people`, `organizations`, `programSummary` | Board ids |
| `donations.*` | Existing columns it reads (amount, date, status, gift type, Funraise ID, Salesforce ID, Benevity Transaction ID, anonymous, donor, matched by) and the six it writes (below) |
| `people.*` | Email, household email, phone, first and last name, and the one it writes (DTD Company) |
| `programSummary.*` | The Matching Gift Program columns, including `dtdDataFrom` (a date: the earliest DTD record held, written nightly, empty while none are held; optional until the column exists) |
| `dtdSyncBoard.boardId`, `fromDtd`, `status`, `owner` | The DTD Sync board and its columns. `boardId` 0 means not set up |
| `dtdSyncBoard.ownerUserId` | The Monday user the weekly item is assigned to (Felicia Ward in production; set a staff test user in the sandbox) |
| `push.giftTypes`, `excludeGiftTypes`, `receivedStatus` | Which gifts the post-gift email may go to |
| `push.windowDays` (45) | How far back a gift is looked up for the post-gift email |
| `push.backfillFromISO` | Earliest gift date eligible, overriding the rolling window when earlier |
| `push.allowEmails` | `"*"` allows any donor; an array allows only those addresses; `null` allows none |
| `pairing.windowMonths`, `amountTolerance` | Pairing rules above |
| `exportColumns.*` | The header names read from DTD's export (the section above), so a renamed column is a config change |
| `statusLabels` | DTD Matching Gift Stage to Match Status label. An unknown stage is stored verbatim in DTD Status (raw) and shown as `Other`; no stage yet reads `Identifying employer` |

### What this Worker creates in Monday

Created (idempotently, by title) by `dtd-sync/scripts/setup-columns.mjs`, which prints a
config-ready JSON block of every id:

* **Donations:** Match Status, DTD Status (raw), Match Company, Matches gift, Match pairing, Sent to DTD.
* **People:** DTD Company. **People (Historical):** the same column, same title and type. The Worker
  never writes it there and its config holds no id for it, so the printed block leaves it out. It
  exists because `people-reclassification` moves nobody while a value-bearing column is on only one of
  the two People boards. **The column must land on both boards**, and the script stops, creating
  neither board's column, if either has the title with another type. DTD Company ID and DTD match
  link are no longer created: DTD's export carries neither. A leftover one is harmless and stays 🔒.
* **The Matching Gift Program board** (one row per fiscal year, with **DTD data from** on it) and a
  Donations view, **Matching gifts to follow up** (Match Status = Waiting for donor, newest first).
* **The DTD Sync board**, private, in the same workspace: **Owner** (people), **From DTD** (file) and **Status**
  with the three labels `Waiting for export`, `Done` and `Needs review`, exactly: the Worker writes them by name and Monday refuses any other. The new
  board's own default Status column carries Monday's labels, so the script stops and names the
  missing ones until they are edited by hand. Add the staff who use it as board members; the board
  holds donor emails, so it stays private to the people on Donations, plus the integration user.

`scripts/mark-read-only-columns.mjs` puts 🔒 on these titles so staff leave them alone, on both
People boards (it knows Sent to DTD, Match Status, DTD Status (raw), Match Company, DTD Company and DTD
data from). Matches gift and Match pairing stay unmarked, since staff set them by hand when pairing.

**People → Employer is never written.** `benevity-import` matches people by exact name plus
Employer text, and DTD's company names ("Google") would not match Benevity's ("Google, LLC"), so
writing them there would quietly break that matching.

## Write switch

Gated by the fleet write switch (`dtd-sync:writes`, set with `scripts/flags.mjs`). An unset flag
reads as `off`, so a new deployment starts as a dry run.

* `on`: live.
* `off`: **dry run.** The weekly item is still made, so staff can use it, but old files are not
  deleted and nothing on Donations or People is written; hourly and nightly jobs log one
  line per would-be write, and D1 writes are dropped too. **An upload is dropped**: staff upload the
  file again after switching on.
* `hold` or unknown: crons are skipped; an upload is recorded and queued and retries until `on`
  (it applies) or `off` (it is dropped).

```sh
# from the repo root
node scripts/flags.mjs dtd-sync writes off --env sandbox    # dry run
node scripts/flags.mjs dtd-sync writes on --env sandbox
node scripts/flags.mjs status --env sandbox
```

## Sandbox environment

`cf deploy --mode sandbox` (pnpm run deploy:sandbox) deploys `svbc-dtd-sync-sandbox` against CRM Sandbox v4 and a sandbox
DTD Sync board, with its own D1 (`svbc-dtd-sync-sandbox`), queues, flags namespace and broker. Nothing
is sent to DTD from either environment; the sandbox only reads an export file dropped on its board.
`push.allowEmails` is `null` in `config/sandbox.json`, so the post-gift email (when on) reaches no one
until staff test addresses are added; production is `"*"`. The sandbox has **no cron**, so the weekly step does not run by itself there (see "Operator
setup", step 8).

## Operator setup

In order. Sandbox steps 1, 2 and 5 are done (2026-12-02); the rest, and all of Production, are not. Commands marked *(dtd-sync/)* run from the `dtd-sync/` directory, the rest
from the repo root. All crons are UTC. The checklist for the people who do it, with the staff routine
that follows, is in [`docs/runbooks/dtd-weekly-sync.md`](../docs/runbooks/dtd-weekly-sync.md).

**What CI does with this Worker.** `dtd-sync` has `sandbox` and `production` entries in
`.github/workers.json` (production added by the go-live change, production step 4). CI holds the
production deploy back while the production D1 has unapplied migrations
(`scripts/ci-pending-migrations.mjs`), so create the queues and apply the migrations (production
step 2) before relying on a merge to deploy it. The sandbox deploy
(`cf deploy --mode sandbox`) has **no** migrations check: it fails only if the sandbox queues
`dtd-sync-exports-sandbox` and `dtd-sync-exports-sandbox-dlq` don't exist, so **create them
before merging** (sandbox step 2), or `main` goes red. Unapplied sandbox migrations don't fail it: the
deployed sandbox build is inert until the board id is set (no cron, flag `off`, the route ignores
events while `boardId` is 0). `config/svbc.json` as shipped would throw at config load in every
handler, so even an accidental production deploy reads and writes nothing.

### Sandbox

1. *(root)* `MONDAY_API_TOKEN=<sandbox token> node dtd-sync/scripts/setup-columns.mjs --donations <id> --people <id> --people-historical <id> --workspace <id> --config dtd-sync/config/sandbox.json`
   to plan, then again with `--apply`. It creates what is missing, including the **DTD Sync** board
   and **DTD data from** on the Program Summary board, and prints the ids. If it stops because the
   board's Status column has Monday's default labels, edit them by hand to the three named above and
   re-run. Paste the printed `dtdSyncBoard` and `programSummary.dtdDataFrom` into
   `config/sandbox.json`, and set `dtdSyncBoard.ownerUserId` to a sandbox staff user. Add staff to the
   board by hand.
2. *(dtd-sync/)* **Pre-merge:** create the two sandbox queues, and apply migrations:
   `pnpm exec cf queues create --queue-name dtd-sync-exports-sandbox`, the same for
   `dtd-sync-exports-sandbox-dlq`, then
   `pnpm exec cf d1 migrations apply <database id> --mode sandbox` (the sandbox mode's `DB` id in
   `cloudflare.config.ts`, `svbc-dtd-sync-sandbox`).
3. Add staff test addresses to `push.allowEmails` in `config/sandbox.json` (only the post-gift email reads it).
4. *(dtd-sync/)* `pnpm exec cf workers secrets update MONDAY_SIGNING_SECRET --worker svbc-dtd-sync-sandbox` (the sandbox
   Staff sync app's signing secret, from its Monday developer page). Never paste it in chat or commit it.
5. Deploy by merging (CI deploys the sandbox) or `pnpm run deploy:sandbox`. The flag is unset, so
   `off`.
6. *(root)* Subscribe the webhook:
   `MONDAY_AUTH_URL=<sandbox broker> START_KEY=... node dtd-sync/scripts/setup-webhook.mjs --config dtd-sync/config/sandbox.json --worker-url https://dtd.workers.sandbox.bikesiliconvalley.org --apply`.
   The broker needs `WEBHOOKS_ENABLED` and the Worker's URL in `WEBHOOK_URL_PREFIXES`.
7. `node scripts/flags.mjs dtd-sync writes on --env sandbox`.
8. Run [`docs/uat/dtd-sync.md`](../docs/uat/dtd-sync.md). It needs the weekly step to run once: in your
   working copy only, add `triggers.scheduled({ schedule: "0 15 * * 2" })` to the sandbox mode's
   `triggers` in `cloudflare.config.ts` (the weekly job runs only for exactly that cron string),
   `pnpm run deploy:sandbox`, and wait for a Monday 15:00 UTC, or create the item by hand to test the
   upload half. Remove it afterwards and deploy again; don't commit the cron (`config/split.test.ts` fails on it).

#### Checking the signing secret

Monday stops sending from a webhook after it refuses one delivery, so check the secret before you
subscribe again. Each refused delivery logs `signing secret fingerprint <8 hex>`
(`src/secretFingerprint.ts`); the fingerprint shows nothing usable about the secret.

1. *(dtd-sync/)* `pnpm exec cf observability tail --worker svbc-dtd-sync-sandbox`, and in another terminal
   `curl -s -X POST -H 'Content-Type: application/json' -d '{}' https://svbc-dtd-sync-sandbox.<subdomain>.workers.dev/webhooks/monday/dtd-export`.
   The curl has no JWT, so the tail shows `JWT missing (signing secret fingerprint …)`.
2. Copy the app's Signing Secret (Developer Center → the sandbox Staff Sync app → Basic Information; that app must be one you can open, see [`docs/runbooks/sandbox-integration-sso.md`](../docs/runbooks/sandbox-integration-sso.md))
   and run
   `printf %s 'svbc-monday-signing-secret-fingerprint' | openssl dgst -sha256 -hmac "$(pbpaste)" | awk '{print $NF}' | cut -c1-8`.
3. If the two differ, set the secret again from that page and repeat. Subscribe the webhook only
   when they match.

### Production

Only after the sandbox UAT passes.

1. Fill `config/svbc.json`: run `setup-columns.mjs` as above with `--config dtd-sync/config/svbc.json`
   and the production board ids (the People (Historical) id is `boards.historical.boardId` in
   `people-reclassification/config/svbc.json`), then paste the printed ids, including
   `boards.programSummary`, `dtdSyncBoard` and `programSummary.dtdDataFrom`. The script must finish: if
   DTD Company lands on People but not People (Historical), `people-reclassification` stops moving
   anyone until they match. `ownerUserId` is already Felicia Ward's in `config/svbc.json`. Add the staff by hand. Then
   `MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace <id>` to preview the 🔒
   renames, and again with `--apply`; it renames anything else unmarked in that workspace, so read the
   preview first.
2. Create the queues `dtd-sync-exports` and `dtd-sync-exports-dlq` and confirm the
   production D1 `svbc-dtd-sync` still exists (the Worker was deleted on 2026-12-02; its database may
   remain; on 2026-12-21 it existed with no migrations recorded), then apply `0001` to `0006`:
   `pnpm exec cf d1 migrations apply <database id>` (the `DB` id in `cloudflare.config.ts`).
3. `pnpm exec cf workers secrets update MONDAY_SIGNING_SECRET --worker svbc-dtd-sync` (production Staff sync app).
4. Add `"production": {}` to the `dtd-sync` entry in `.github/workers.json` in the same change as the
   `config/svbc.json` ids, and merge; CI deploys production once the migrations are applied. The flag
   is unset, so `off`. Subscribe the webhook as in the sandbox, with the production config and `--worker-url https://dtd.workers.bikesiliconvalley.org`; the production broker already allows that address. Before subscribing, make sure the zone's "Skip SBFM" WAF custom rule (`bikesiliconvalley.org` → Security → WAF → Custom rules) also matches `POST /webhooks/monday/dtd-export` on `dtd.workers.bikesiliconvalley.org`; without it, Super Bot Fight Mode challenges Monday's POSTs ([chapter 3](../docs/manual/03-accounts-and-access.md#cloudflare)). Added 2026-12-21.
5. `node scripts/flags.mjs dtd-sync writes on`. An unset flag is `off`, which drops an upload, so
   turn it on before step 6.
6. **Load the history once**, before the first weekly run: in DTD, Donations, set the date range from
   before 2026-07-11 (DTD's records start there; 537 of them, about 155 KB), CSV Download, create an
   item named `DTD backfill` on the DTD Sync board and drop the file on its From DTD column. It
   applies like any export, but its name has "backfill" in it, so it does not set the watchdog's heartbeat.
   Confirm the item finishes `Done` with counts that look right.
7. Put the watchdog on it: in `sync-watchdog/config/svbc.json` move `dtd-sync` out of `notLive` and add
   `{ "subject": "dtd-sync:weekly", "key": "dtd-sync:weekly-done", "maxAgeHours": 192 }` to its
   `heartbeats`, in one change (validation rejects a heartbeat for a worker that is still `notLive`).

The first weekly run is the next Monday 15:00 UTC.

## Post-gift email (off)

Design: [`docs/superpowers/specs/2026-11-16-post-gift-match-email-design.md`](../docs/superpowers/specs/2026-11-16-post-gift-match-email-design.md)
(issue #7). **Built, off in both environments, and it has never sent an email.** It is the only
outbound contact with donors about matching (decided 2026-12-02: no gifts are sent to DTD): this Worker
sends one email itself for each eligible non-Funraise gift of $10 to $10,000 (DTD's own Lower and
Upper Donation Amount Limits), 2 to 30 days after the gift
(`outreach.delayDays` and `outreach.maxDelayDays`; `push.windowDays`, 45, must not be shorter). An employer SVBC has seen match gets that employer's steps; a donor
with no employer on file is asked to tell SVBC where they work; anyone else gets nothing. Most of the
copy is the wording staff already approved for Double the Donation's own Match Eligible and
Identification in Progress emails (see the comment at the top of `src/outreach/email.ts`).

**The switch is `outreach` in `config/*.json`.** `null`, as shipped, is off. `mode: "email"` runs
pairing and then `prompt` on the hourly cron. `mode: "dtd"` is the same as off apart from the
summary numbers. A block holding a `REPLACE_…` placeholder fails validation, and a Worker whose config
fails validation runs no job at all, so deploy only a finished block.

**Never twice.** A row in D1 `prompts` is claimed before the send, in one statement that also enforces
the donor cooldown, so overlapping runs can't email a donor twice. The item's own Match Prompt Sent
date (or a Match Status of `Prompted`) also blocks a send, which covers a lost database and lets staff
hold one gift back by dating it. Monday is written after the send and repaired on the next run if that
write fails. **Sent to DTD** is left alone (a legacy field nothing sets now). The `known-to-dtd` skip therefore mostly covers legacy gifts; the real guard against a donor getting both this email and DTD's own is the Funraise exclusion (Funraise sends its gifts to DTD itself).

**When a send fails** (`src/outreach/sendErrors.ts`): a rejection of that email (bad or suppressed
address, say) is retried up to 3 times, then logged `gave up`. A sender, quota or account error stops
the run and costs no gift an attempt. Anything unclear may have been sent: the row stays `pending`,
the run stops, and it is logged `prompt item <id> stuck` every run and never retried. Check the sending
log, and delete that row only if the email did not go out. At most 100 emails go out per run.

**Skip reasons**, logged per gift in a dry run: push's own (`gift-type`, `funraise`, `benevity`,
`anonymous`, `status`, `amount`, `window`, `no-email`, `not-allow-listed`, `already-sent`), then
`already-prompted`, `amount-limit` (Amount below `outreach.minAmount` or above `outreach.maxAmount`), `too-recent`, `too-old` (more than `outreach.maxDelayDays` after the gift), `paired`, `known-to-dtd`, `do-not-solicit`, `cooldown` (another prompt to this donor in
90 days), `employer-not-known`. Event Tickets are excluded: their Amount is the whole order. Nothing
is sent in a run where pairing failed.

**Opting out** is a reply; staff then tick Do Not Solicit on People. There is no unsubscribe link. The
development team should confirm that is acceptable before the first send.

**How it is measured.** The Matching Gift Program board's Prompted, Prompted and matched, and
Prompted match dollars count, per fiscal year, the gifts emailed about and the matches paired to
them. Pairing links a match to an emailed gift by the donor's Employer Name (rule 2 above), since
those gifts have no DTD record and no Benevity id. It still can't link a match that has no Matched By
organization, a donor with no Employer Name on file, or one whose Employer Name names another
company than the match: those land in Needs review, and staff link them by hand (Matches gift,
Match pairing `Staff`), which the counts then include.

### Turning it on

1. **Sign-off** from the development team on the copy in `src/outreach/email.ts`, the EIN, the from and
   reply-to addresses, the postal address, and reply-to-stop. The from address must be on the onboarded
   sending domain, `mail.bikesiliconvalley.org`, and somebody must read the reply-to mailbox. Changing a sentence later needs a new
   approval and a new `wordingApprovedOn`.
2. `setup-columns.mjs … --outreach yes` adds Match Prompt Sent and three summary columns and prints
   their ids with the two People columns. If Match Status already existed, add its **Prompted** label
   by hand: Monday refuses a write with an unknown label.
3. Hide Match Prompt Sent on the staff gift-entry form, then run `mark-read-only-columns.mjs`.
4. *(dtd-sync/)* `MONDAY_API_TOKEN=... node scripts/seed-matching-employers.mjs` lists the employers
   that have matched gifts. Staff pick which to include and fill in each URL and deadline.
5. *(dtd-sync/)* Apply migration `0004_create_prompts.sql`.
6. Set `outreach`, sandbox first, with one staff address in `push.allowEmails`, and
   `push.backfillFromISO` `null` (otherwise it widens the window for this email too). For
   production, add `EMAIL: bindings.sendEmail({})` back to production's `env` in `cloudflare.config.ts` in
   the same change: production carries no email binding while outreach is off, and
   `config/split.test.ts` fails if the two disagree:

   ```json
   "outreach": {
     "mode": "email",
     "delayDays": 2,
     "maxDelayDays": 30,
     "donorCooldownDays": 90,
     "maxAttempts": 3,
     "excludeGiftTypes": ["Event Ticket"],
     "minAmount": 10,
     "maxAmount": 10000,
     "employerFormUrl": "https://member.sandbox.bikesiliconvalley.org/en/portal/info?field=employer",
     "wordingApprovedOn": "REPLACE_AFTER_SIGNOFF",
     "ein": "REPLACE_AFTER_SIGNOFF",
     "fromAddress": "REPLACE_AFTER_SIGNOFF",
     "fromName": "REPLACE_AFTER_SIGNOFF",
     "replyTo": "REPLACE_AFTER_SIGNOFF",
     "postalAddress": "REPLACE_AFTER_SIGNOFF",
     "logoUrl": "https://member.sandbox.bikesiliconvalley.org/email/logo.png",
     "donations": { "matchPromptSent": "REPLACE_WITH_COLUMN_ID" },
     "people": { "employerName": "REPLACE_WITH_COLUMN_ID", "doNotSolicit": "REPLACE_WITH_COLUMN_ID" },
     "programSummary": {
       "prompted": "REPLACE_WITH_COLUMN_ID",
       "promptedMatched": "REPLACE_WITH_COLUMN_ID",
       "promptedMatchDollars": "REPLACE_WITH_COLUMN_ID"
     },
     "matchingEmployers": [
       {
         "name": "Google",
         "aliases": ["Alphabet"],
         "platform": "Benevity",
         "requestUrl": null,
         "steps": "benevity-off-platform",
         "deadlineNote": null
       }
     ]
   }
   ```

   `employerFormUrl: null` stops the "Tell us where you work" email. Set it only while the portal's
   Employer field is on. The two environments must use different hosts (`config/split.test.ts`, which
   also asserts both ship `null` today: change that test in the same pull request).
7. **Rehearse in the sandbox.** It has no cron and the Worker has no route, so nothing runs there until
   you give it one: add `triggers.scheduled({ schedule: "15 * * * *" })` to the sandbox mode's `triggers`
   in your working copy only, and `pnpm run deploy:sandbox`. With writes `off`,
   `pnpm exec cf observability tail --worker svbc-dtd-sync-sandbox` shows a run's
   `would-send` and `skip` lines. With writes `on`, one email reaches the sandbox inbox and the next
   run sends nothing. Then remove it and deploy again; don't commit the cron (`config/split.test.ts`
   fails on it). `cf dev` can't rehearse this: it has no broker and simulates email.
8. **Production**, writes `off` first. The first live run covers the whole 30-day window, so read how
   many it would send before turning it `on`.

## Member portal

`member-portal` reads the new columns: a per-gift "Matched by..." line and a "start your match"
link. Both are gated off until its four new column ids are configured (its sandbox config points at
CRM Sandbox v3, not v4). The employer-search widget now carries the public key. Still pending: a
browser check under the CSP (watch for blocked inline styles in the widget's shadow root).

## Open questions

* ~~Confirm with DTD that API access on the Standard plan is supported.~~ Answered: it needs a paid add-on; email mode instead (2026-12-02).
* Whether Gift Types beyond Donation, Event Ticket and Board Donations should be sent (default: no).
* Whether the weekly export is worth a paid DTD upgrade later (the API is the only way to drop the
  file move); not planned, since SVBC is not renewing DTD after July 2028.
