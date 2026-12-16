# Benevity reports: drop off in Box, import to Monday, file as Excel

**Status:** design, awaiting approval (2026-12-10). **Worker:** `benevity-import`. **Owner:** David.

## Why

Each Benevity disbursement takes Martha Corral (Membership & Outreach) several manual steps today:
download the CSV from the Benevity Causes Portal, open it in a spreadsheet and save it to Box as
Excel, then open Monday, add an item on **Benevity Uploads** and attach the CSV in its **Report**
column. On 2026-12-10 one of those steps went wrong: the report went through the board's Import
menu (Monday's own importer, which rejected every row), and the copy that was saved through Numbers
was refused by the Worker's parser (fixed in PR 329). The problem David named is **too many steps**.

The goal is **one step**: Martha saves the downloaded CSV into the Box folder she already files
reports in. Everything else happens on its own.

## How Martha files reports today (observed in Box, 2026-12-10)

- Folder: **Membership-contributions reports** (Box folder `73661757317`), shared with Martha and
  David. It holds the payout reports from every giving platform: Benevity, Fidelity,
  Blackbaud/YourCause, Give Lively, FrontStream, PayPal Giving, CyberGrants and others.
- One Excel file per payout, named `YYMMDD <Platform> <amount>.xlsx`, for example
  `261118 Benevity 1498.16.xlsx`. For Benevity, **`YYMMDD` is the Disbursement Date** (Period
  Ending in the older report), the date staff enter in QuickBooks (Martha and Deanna, 2026-12-16;
  this replaces the 2026-12-10 note that it was the donation date: the 11/30 in Martha's file was
  the date a Numbers resave wrote into every row) and the amount is the report's **Net Total
  Payment**.
- A new file sits at the folder's top level while she works it. Processed files move to
  **Processed FY27 › Q1…Q4** (fiscal year July–June, named for the year it ends; Q1 = Jul–Sep).
  `Processed FY26` is split by calendar year instead (`Processed 2025`, `Processed 2026`).
- She edits these workbooks: several Benevity files have 13–18 saved versions. The Excel copy is
  her working file, not only an archive.

## Goals

1. Martha's only action per report is saving the Benevity CSV into **Membership-contributions
   reports** (by Box web upload, or by saving into the folder through Box Drive).
2. The report is imported to Monday exactly as if she had attached it to a Benevity Uploads item:
   same parsing, dedupe, worklist and Retry behaviour.
3. An Excel workbook per disbursement appears in the same folder, named by her convention, so her
   existing reconciliation and filing carry on unchanged.
4. The dropped CSV is cleared away once both of those succeed, so the folder holds only her
   working files.

## Non-goals

- Other platforms' reports (Fidelity, YourCause, Give Lively, …). Nothing imports them to Monday
  today; the design should not prevent adding them later, but builds nothing for them.
- Moving workbooks into `Processed FYxx › Qn`. That stays Martha's step: it marks that she has
  finished working the file.
- Fetching reports from Benevity automatically. Benevity has no API for a cause to pull its
  reports (see the Worker README), so the download stays manual.
- Replacing the Monday upload path. Attaching a CSV on Benevity Uploads keeps working, for anyone
  who prefers it and as the fallback when Box is unavailable.

## Anti-goals (would be a failure even if it technically works)

- A report imported twice, or a workbook overwritten after Martha has started editing it.
- A file other than a Benevity report (another platform's xlsx, a Box note, her own workbook)
  being moved, renamed, deleted or imported.
- The dropped CSV deleted when the import or the workbook did not succeed, leaving no copy to retry
  from.
- Donor PII in logs (the repo's log-safety rule) or in Box comments, Monday item names or anything
  wider than where the report already lives.
- A Box credential that can reach more than the one folder it needs.

## Approaches considered

1. **Box folder as the drop-off, the Worker does the rest (chosen by David, 2026-12-10).** One
   step for Martha, no credentials on a laptop, works from any computer, reuses the Worker that
   already imports. Costs a Box app (admin approval) and a Box webhook route.
2. **Monday upload stays; the Worker also writes the Box workbook.** Two or three steps for
   Martha; same Box app cost; fixes only the Excel half.
3. **A Mac app or folder watcher on Martha's laptop.** One step, but Monday and Box credentials
   live on a staff laptop, it has to be installed and kept working per machine, and it does
   nothing when she downloads on another computer.

## Design

### Flow

```
Martha saves DonationReport_….csv into "Membership-contributions reports" (Box)
  │  Box webhook FILE.UPLOADED on that folder
  ▼
benevity-import  POST /webhooks/box/benevity-dropoff
  │  verify Box signature; ignore anything that is not a .csv in that folder;
  │  record the Box file in D1 (box_dropoffs, keyed on Box file id + version); enqueue one message
  ▼
Queue consumer (same queue as uploads, new message kind)
  1. download the file from Box (2 MB cap, as for Monday assets); if it is not a Benevity
     report (first line not "Donations Report"), mark it `ignored` and stop: touch nothing
  2. parse it with the existing parseBenevityReport (no new parsing rules)
  3. create an item on Benevity Uploads (Uploads group), attach the CSV in its Report column;
     record the returned asset id in `uploads` and enqueue the existing ingest message for it
  4. per disbursement block: write `YYMMDD Benevity <net>.xlsx` into the same Box folder
  5. when 3 and 4 have both succeeded: delete the dropped CSV (Box trash keeps it 30 days)
  each step records its result in box_dropoffs, so a retried message resumes where it stopped
```

### Decisions

- **Watched folder:** the top level of Membership-contributions reports, not a new inbox folder
  (David's choice of option 1; folder per Claude's call, since it is where Martha already works).
  Only direct children trigger; subfolders (`Processed …`) are not watched.
- **What counts as a Benevity report:** extension `.csv` and a first non-empty line starting
  `Donations Report` (the existing parser's own test). Everything else, including `.xlsx` files and
  other platforms' CSVs, is recorded `ignored` and left untouched.
- **Monday side:** create the Uploads item and attach the file through the API, then record and
  enqueue the ingest directly by the new asset id, reusing `uploads` and `ingestUpload`. The
  Monday file-column webhook may also fire for the API upload; that is harmless because ingest is
  already idempotent per asset id. Item name: `Benevity <YYMMDD> <net>` (no donor data).
- **Workbook name:** `YYMMDD Benevity <net>.xlsx`, where `YYMMDD` is the **latest Donation Date
  in that disbursement block** (Claude's call for blocks spanning several dates; they match in
  every report seen so far) and `<net>` is the block's Net Total Payment with two decimals and no
  thousands separator (`1498.16`).
- **Workbook contents:** one sheet holding that block exactly as Benevity laid it out (preamble,
  header, rows, totals), amounts as number cells, so it reads like the file Martha saves today. A
  bundled CSV with several disbursements gives one workbook per block.
- **Which blocks get a workbook (Claude's call, from the builder check):** a block gets one only
  when it is **new to D1** (its Disbursement ID is not yet in `disbursements`) and its Period
  Ending is on or after `minDisbursementDate`. A repeated disbursement, from an overlapping bundle
  or a second download, was already filed and may since have moved into `Processed …`, so it gets
  no second workbook. The consumer checks `disbursements` itself after parsing, before enqueueing
  the ingest, so the answer does not depend on the ingest having run. A block before the cutoff
  was entered by hand in Salesforce and filed then.
- **Blocks that don't import cleanly (Claude's call):** a block with a header error has no
  trustworthy date or net, so it gets no workbook, and the CSV is kept (below). A block whose rows
  don't add up to its total (`sumMismatch`) still gets its workbook: the money arrived, and
  reconciling it is what Martha's workbook is for; the mismatch surfaces on the Uploads board as
  today.
- **Never overwrite:** if a file of that name already exists at the folder's top level (Martha
  saved one by hand), leave it alone and do not write a second copy; record `exists` and treat
  the workbook step as done for that block.
- **Deleting the CSV:** only once the Monday attach succeeded and every block either got its
  workbook or was skipped as a repeat, a pre-cutoff block or an existing name. If any block had a
  header error, if the file is not a Benevity report, or if anything failed for good, the CSV
  stays where she dropped it.
- **Failures Martha should see:** a report that parses but can't be imported already surfaces on
  the Uploads board (header errors, totals mismatch, worklist items). A dropped CSV that cannot be
  processed at all (unreadable, too large, Box or Monday down past the retry budget) gets a Review
  item on Benevity Uploads whose Reason names the file and says to **save the CSV into the folder
  again** once the cause is fixed. Its Retry column is left blank: the Retry route's keys are
  Transaction IDs and disbursements, and re-saving is the retry (a new Box file version is a new
  drop-off). No Box comments (they would sit on a file that may be deleted; Claude's call).
- **Write switch:** obeys `benevity-import:writes`. Under `off` it records the drop-off as a dry
  run, logs what it would do and changes nothing in Monday or Box (the CSV stays); like other work
  taken in under `off`, it stays a dry run after the switch goes `on`, and Martha re-saves the
  file (a new version) to process it. Under `hold`/`unknown` the message waits and is processed
  once writes are `on`. See `docs/runbooks/migration-hold.md`.
- **Box access: two Box Platform apps, one per environment (David, 2026-12-10).** Each uses
  Client Credentials Grant and authenticates as its own service account. The production app's
  service account is invited as **Editor on Membership-contributions reports only**; the sandbox
  app's only on the sandbox folder. So no sandbox secret can reach Martha's folder, which
  `split.test.ts` (folder ids) can't check on its own. Each environment has its own secrets
  `BOX_CLIENT_ID`,
  `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID` (or the service account's subject) as Worker secrets,
  and the webhook's `BOX_WEBHOOK_PRIMARY_KEY` / `BOX_WEBHOOK_SECONDARY_KEY`. A Box admin
  (David) approves the app.
- **Webhook security:** verify Box's `box-signature-primary`/`-secondary` HMAC-SHA256 headers over
  body + `box-delivery-timestamp`, reject timestamps older than 10 minutes, and confirm the event's
  folder id is the configured one before doing anything. Rate-limited like the existing routes.
- **Config, not code:** folder id, Box app subject, workbook name pattern and platform label in
  `config/svbc.json` / `config/sandbox.json`; `config/split.test.ts` extended so the two never
  share a folder id.
- **Sandbox:** a separate Box folder (for example `IT › Benevity drop-off (sandbox)`), its own
  webhook and the sandbox Uploads board, so testing never touches Martha's folder.

### What changes where

- `benevity-import`: new Box client (CCG token, download, upload, delete, webhook verify), the
  route, the consumer step, a D1 migration for `box_dropoffs`, an xlsx writer, config, tests.
- `.github/workers.json` / CI: nothing new unless a dependency is added (then CODEOWNERS review).
- Docs: the Worker README (new trigger), the manual chapter, `docs/uat/benevity-import.md`, a
  runbook section for creating the Box app and webhook, and the staff protocols in
  `monday-migration/protocols/monday/` (Entering Payments, Membership Processing) plus their Box
  notes, which become "save the CSV into Membership-contributions reports".

## Left to the builder

- The xlsx writer: a small dependency (check bundle size, Workers compatibility, pnpm
  `minimumReleaseAge` and `allowBuilds`) or a minimal hand-built OOXML zip. Number formats beyond
  plain two-decimal amounts are optional.
- `box_dropoffs` schema and statuses, and how the queue message distinguishes the new kind.
- Whether to verify the Monday file-column webhook fires for API uploads (the design does not
  depend on it).
- Registering the Box webhook: an operator script under `benevity-import/scripts/` in the style of
  the existing Monday webhook registration, or documented manual steps.
- Box API retry and backoff, following the repo's outage retry policy.

## Open items needing someone other than the builder

- **Check first that SVBC's Box plan allows this (David, before building the Box client):** a
  custom Platform app with Client Credentials Grant (Admin Console › Platform Apps), the scope to
  manage webhooks, and a service account invited as Editor on a folder Martha owns, with a
  webhook set on it. If CCG isn't allowed, the Box sign-in method changes (for example JWT or an
  OAuth app); the rest of the design stands.
- **Box admin approval** of the two apps (production, sandbox), and inviting each service account
  to its folder (David).
- **Martha's sign-off** on the new protocol wording before the protocols and Box notes change.
