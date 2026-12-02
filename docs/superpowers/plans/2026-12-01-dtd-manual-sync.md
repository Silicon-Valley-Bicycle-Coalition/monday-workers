# DTD Manual Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `dtd-sync`'s DTD API pull and push with a weekly CSV routine on a Monday "DTD Sync" board, keeping pairing and the Program Summary.

**Architecture:** A Monday-morning cron builds DTD's import CSV from eligible non-Funraise gifts and attaches it to a new weekly item assigned to Felicia. Staff drop DTD's Donations CSV export on that item; a signed Monday webhook enqueues it, and the queue consumer parses it into the existing pull record shape and runs pull's resolve, ownership-check and write logic on it. The pushes ledger tracks exported vs confirmed.

**Tech Stack:** TypeScript, Hono, Cloudflare Workers, D1, Queues, KV (`FLAGS`), Vitest, pnpm. Patterns copied from `benevity-import` (upload webhook, JWT, asset fetch, queue consumer).

**Spec:** `docs/superpowers/specs/2026-12-01-dtd-manual-sync-design.md`

## Global Constraints

- No DTD API calls of any kind; `DTD_PRIVATE_KEY`, `src/dtd/client.ts` and `dtd.apiBase` are removed.
- Identifier for exported gifts is `monday-<itemId>`.
- Outbound window `push.windowDays: 45`; unconfirmed gifts kept until `push.keepUnconfirmedDays: 90` days past gift date.
- Weekly cron `0 15 * * 1` (Mondays 15:00 UTC); hourly cron runs pairing only; nightly `0 10 * * *` summary unchanged.
- Weekly item name `DTD sync <YYYY-MM-DD>` (Los Angeles date); Status labels exactly `Ready to upload`, `Nothing to send`, `Done`, `Needs review`.
- Routine owner from config `dtdSyncBoard.ownerUserId` (Felicia Ward, `68302743` in `config/svbc.json`), never hardcoded in source.
- Inbound file cap 10 MB (`MAX_EXPORT_BYTES = 10 * 1024 * 1024`). Files removed from items older than 8 weeks (`FILE_RETENTION_DAYS = 56`).
- Watchdog heartbeat: FLAGS key `dtd-sync:weekly-done` (ISO timestamp); alert when older than 8 days (192 h).
- Every Monday/D1 write goes through the write switch (`off` dry-runs and logs, `hold`/`unknown` skips; the webhook leaves the upload queued).
- Never log an email or a CSV row (`check-log-safety.mjs` must pass). Outbound CSV cells are spreadsheet-safe (copy `benevity-import/src/util/spreadsheetSafe.ts`).
- `src/monday/graphql.ts`, `src/flags.ts`, `src/monday/outage.ts` and `src/employerName.ts` are byte-identical copies: never edit them here.
- Type-check with `pnpm run typecheck`, test with `pnpm test`, from `dtd-sync/`.

## Review Focus

1. **A `monday-<id>` row whose email doesn't match** (donor changed email after export, or a forged record): must not write, and must set `Needs review`. Test in Task 4.
2. **The same export dropped twice, or a weekly item's file replaced:** the second parse writes nothing new and doesn't double-count; the item ends `Done`. Test in Task 6.
3. **DTD export with extra, reordered or renamed columns:** parse by header name; a missing required header gives `Needs review` naming the header, and nothing is written. Test in Task 3.
4. **A donor name or email starting with `=`, `+`, `-` or `@` in the outbound CSV:** neutralized so DTD or a spreadsheet can't run it as a formula. Test in Task 2.
5. **The weekly cron runs twice the same Monday (retry or manual run):** one item per week, found by name, not two. Test in Task 5.

---

### Task 0: Prove the Identifier round trip and capture the export format (operator, gate)

No code. David and Felicia, in DTD's real account. **Stop the plan if step 3 fails** and go back to the design.

- [ ] **Step 1:** Download DTD's sample import CSV (Data Import → step 2 → "Download sample CSV file"). Record its exact header row in `dtd-sync/README.md` under a new "DTD file formats" section.
- [ ] **Step 2:** Import one row: Campaign `SVBC test`, Identifier `monday-test-<today>`, a staff test email, Amount `1.00`, Timestamp today.
- [ ] **Step 3:** In Donations, filter to today, **CSV Download**. Confirm the row's Identifier is exactly `monday-test-<today>`.
- [ ] **Step 4:** Record in the README section: the export's exact header row, and the distinct values seen (all-time export, reviewed by David on his machine, not committed) of **Matching Gift Stage**, **Employer Identification** and **Source**. Record whether Funraise rows' Identifier equals Monday's Funraise ID, and whether Salesforce-era Identifiers are 15 or 18 characters.
- [ ] **Step 5:** Delete the test record in DTD. Commit the README section.

```bash
git add dtd-sync/README.md && git commit -m "docs(dtd-sync): record DTD import and export file formats"
```

### Task 1: Ledger: exported and confirmed

**Files:**
- Create: `dtd-sync/migrations/0005_manual_ledger.sql`
- Modify: `dtd-sync/src/db/pushes.ts`
- Test: `dtd-sync/src/db/pushes.test.ts`

**Interfaces:**
- Produces:
  - `interface ExportRow { mondayItemId: string; firstExportedAt: string; lastExportedAt: string; confirmedAt: string | null; giftDate: string }`
  - `recordExports(db, rows: { mondayItemId: string; giftDate: string }[], nowISO: string): Promise<void>` (insert or bump `last_exported_at`)
  - `confirmExport(db, mondayItemId: string, nowISO: string): Promise<boolean>` (true if newly confirmed)
  - `getExport(db, mondayItemId): Promise<ExportRow | null>`
  - `unconfirmedSince(db, giftDateFloorISO: string): Promise<ExportRow[]>`

- [ ] **Step 1: Failing tests** in `pushes.test.ts`: `recordExports twice keeps firstExportedAt and bumps lastExportedAt`; `confirmExport returns true once, then false`; `unconfirmedSince excludes confirmed and gifts older than the floor`; `an existing 'sent' row from the API era migrates as confirmed` (insert a 0001-shape row, apply 0005, expect `confirmedAt === sent_at`).
- [ ] **Step 2:** `pnpm test -- src/db/pushes.test.ts` → FAIL.
- [ ] **Step 3:** Migration 0005: add `first_exported_at`, `last_exported_at`, `confirmed_at`, `gift_date` to `pushes`; backfill `confirmed_at = sent_at` where `state = 'sent'`; index on `(confirmed_at, gift_date)`. Leave old columns (D1 can't drop cheaply). Replace `recordPush`/`recordPushFailure` with the functions above; keep `getPush` only if Task 4 still needs it, else delete.
- [ ] **Step 4:** Tests PASS; `pnpm run typecheck` clean except callers fixed in Tasks 4–5.
- [ ] **Step 5: Commit** `feat(dtd-sync): track exported and confirmed gifts in the pushes ledger`.

### Task 2: Outbound selection and DTD import CSV

**Files:**
- Create: `dtd-sync/src/manual/outbound.ts`, `dtd-sync/src/util/spreadsheetSafe.ts` (copy from benevity-import)
- Modify: `dtd-sync/src/config.ts`, `dtd-sync/config/*.json` (`push.windowDays: 45`, add `push.keepUnconfirmedDays: 90`)
- Test: `dtd-sync/src/manual/outbound.test.ts`

**Interfaces:**
- Consumes: `pushDecision`, `windowFloor` (`src/mapping/eligibility.ts`); Task 1 `unconfirmedSince`, `getExport`.
- Produces:
  - `interface OutboundRow { itemId: string; amount: number; email: string; phone: string | null; firstName: string; lastName: string; giftDate: string }`
  - `selectOutbound(deps: { monday: DtdMondayClient; db: D1Database; config: DtdSyncConfig }, now: Date): Promise<OutboundRow[]>`
  - `toDtdImportCsv(rows: OutboundRow[], campaign: string): string`

- [ ] **Step 1: Failing tests** (header row is exactly `Campaign,Identifier,Donation Amount,Email,Phone,First Name,Last Name,Company,Timestamp`, recorded in `dtd-sync/README.md` "DTD file formats"):
  - `selects eligible gifts in the 45-day window that are not confirmed` (confirmed excluded, unconfirmed included, Funraise ID excluded, Matching Donation excluded).
  - `keeps an unconfirmed gift older than 45 days until 90 days past its gift date`, then drops it.
  - `uses personal email, else household email`.
  - `sandbox: only emails in push.allowEmails`.
  - `toDtdImportCsv` header equals the sample header recorded in Task 0 (fixture string); Identifier `monday-123`; Amount `25.00`; Timestamp `2026-11-30`; Company Name empty.
  - `neutralizes a first name starting with =` (Review Focus 4); `quotes a field containing a comma or quote`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Selection = `listDonationsDatedSince(windowFloor)` ∪ `getDonations(unconfirmedSince(90-day floor) ids)`, filtered by `pushDecision` with the donor, minus confirmed. Header and column order exactly from Task 0.
- [ ] **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `feat(dtd-sync): build DTD's import CSV from eligible gifts`.

### Task 3: Parse DTD's Donations export

**Files:**
- Create: `dtd-sync/src/manual/exportCsv.ts`, `dtd-sync/src/util/csv.ts` (copy `benevity-import/src/parse/csv.ts`)
- Modify: `dtd-sync/src/config.ts` (add `exportColumns`), `dtd-sync/config/*.json`; replace `statusLabels` keys with the export's stage values from Task 0
- Test: `dtd-sync/src/manual/exportCsv.test.ts`

**Interfaces:**
- Produces: `parseDtdExport(text: string, columns: DtdSyncConfig['exportColumns']): { records: DtdDonation[]; missingHeaders: string[] }`. Each row maps to the existing `DtdDonation` (`src/dtd/types.ts`, kept): `donation_identifier`←Identifier, `source`←Source (`null` when it names Funraise, matching today's resolve rule; exact rule from Task 0), `donation_datetime`←Timestamp, `donor_email`←Email, `donation_amount`←Donation Amount (strip `$` and commas), `company_name`←Company, `status`←Matching Gift Stage, `employer_identification_status`←Employer Identification, `matching_gift_status`←Status, `matched_amount`←Matched Amount (blank → `null`), `doublethedonation_company_id`←`null`, `plugin_link`←`null`. Source rule: `Funraise` → `source: null` (resolve looks up the Funraise ID, today's rule); any other value is kept as is (`Salesforce` → Salesforce ID lookup; `CSV Import` rows carry `monday-<id>` and resolve through the ledger). `statusLabels` keys become the Matching Gift Stage values: `Employer Identification in Progress`→`Identifying employer`, `Waiting for Donor`→`Waiting for donor`, `Match Initiated`→`Submitted`, `Closed (Program Eligibility)`→`Not eligible`, `Closed (No Matching Gift Program)`→`No program`, `Closed (Declined to Provide)`→`Employer unknown`.

- [ ] **Step 1: Failing tests** with a fixture built from Task 0's real header row (fake donors only): `maps each column by header name`; `reordered and extra columns parse the same` (Review Focus 3); `missing Identifier header returns missingHeaders ['Identifier'] and no records`; `blank Identifier rows are skipped`; `amount "$1,250.00" parses to 1250`; `BOM and CRLF tolerated`.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `feat(dtd-sync): parse DTD's Donations CSV export`.

### Task 4: Apply imported records (pull without the API)

**Files:**
- Modify: `dtd-sync/src/jobs/pull.ts` → rename to `dtd-sync/src/jobs/applyRecords.ts`; `dtd-sync/src/mapping/status.ts` if the keyword shape changes
- Test: `dtd-sync/src/jobs/applyRecords.test.ts` (adapt `pull.test.ts`)

**Interfaces:**
- Consumes: Task 1 `getExport`, `confirmExport`; Task 3 records.
- Produces: `applyRecords(deps: { monday: DtdMondayClient; db: D1Database; config: DtdSyncConfig }, records: DtdDonation[], now: Date): Promise<ApplyResult>` with `interface ApplyResult { rows: number; written: number; unchanged: number; confirmed: number; unresolved: number; notOnPeople: number; ownMismatch: number }`. `ownMismatch` counts `monday-<id>` rows that resolved but failed the ownership check.

- [ ] **Step 1: Failing tests** (keep every existing pull ownership test, re-pointed): `monday-<id> resolves only when the ledger shows it exported`; `a matching monday-<id> row confirms the export and sets Sent to DTD`; `a monday-<id> row with a different email writes nothing and counts ownMismatch` (Review Focus 1); `Funraise and Salesforce rows resolve as before`; `People gets DTD Company only (no company id, no link)`; `a paired gift stays Matched`; `an unknown stage maps to Other`; `applying the same records twice writes nothing the second time` (Review Focus 2).
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Extract the per-record `handle` loop from `runPull` into `applyRecords`; delete watermark, windowed fetch and `firstPullSince`. Resolve gate: `getExport(id) !== null`. Confirm + Sent to DTD (`donations.sentToDtd`, date = confirmedAt) on a verified `monday-<id>` row. Remove `dtdCompanyId`/`dtdLink` from config, `PersonItem` and writes. Unmatched rows stay stored for the next file; drop the 50-a-run retry pass (each file re-sends 90 days).
- [ ] **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `refactor(dtd-sync): apply DTD records from a file instead of the API`.

### Task 5: DTD Sync board client and the weekly cron

**Files:**
- Create: `dtd-sync/src/monday/syncBoard.ts`, `dtd-sync/src/jobs/weekly.ts`
- Modify: `dtd-sync/src/config.ts` (`dtdSyncBoard: { boardId, toDtd, fromDtd, status, owner, ownerUserId }`), `config/*.json`, `dtd-sync/src/index.ts` (cron `0 15 * * 1`)
- Test: `dtd-sync/src/jobs/weekly.test.ts`, `dtd-sync/src/monday/syncBoard.test.ts`

**Interfaces:**
- Consumes: Task 2 `selectOutbound`, `toDtdImportCsv`; Task 1 `recordExports`.
- Produces (`SyncBoardClient`):
  - `findItemByName(name: string): Promise<string | null>`
  - `createWeeklyItem(name: string, ownerUserId: number): Promise<string>`
  - `uploadFile(itemId: string, columnId: string, fileName: string, csv: string): Promise<void>` (POST `https://api.monday.com/v2/file`, multipart `add_file_to_column`, token from `tokenProviderFor(env)`)
  - `getAsset(assetId: string): Promise<{ id: string; name: string; publicUrl: string } | null>`
  - `setStatus(itemId: string, label: string): Promise<void>`
  - `postUpdate(itemId: string, body: string): Promise<void>`
  - `itemsOlderThan(dateISO: string): Promise<{ id: string; hasFiles: boolean }[]>`, `clearFiles(itemId: string): Promise<void>`
  - `runWeekly(deps: { board: SyncBoardClient; monday: DtdMondayClient; db: D1Database; config: DtdSyncConfig }, now: Date): Promise<{ itemId: string; rows: number }>`

- [ ] **Step 1: Failing tests:** `creates DTD sync <LA date> assigned to the owner with To DTD attached and Ready to upload`; `no eligible gifts gives Nothing to send and no file`; `a second run the same Monday reuses the item and re-uploads nothing new` (Review Focus 5); `records exports only after the upload succeeds`; `off: creates the item and file but records no exports`; `clears files on items older than 56 days`; `syncBoard.uploadFile sends multipart with the query and map fields Monday's file API expects` (mock fetch).
- [ ] **Step 2:** FAIL. **Step 3:** Implement. File name `dtd-import-<YYYY-MM-DD>.csv`. **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `feat(dtd-sync): weekly DTD Sync item with the import file`.

### Task 6: Upload webhook, queue consumer, heartbeat

**Files:**
- Create: `dtd-sync/src/webhook/route.ts`, `dtd-sync/src/consumer/ingestExport.ts`, `dtd-sync/src/mondayJwt.ts`, `dtd-sync/src/rateLimit.ts` (copy from benevity-import), `dtd-sync/migrations/0006_uploads.sql`
- Modify: `dtd-sync/src/index.ts` (Hono `fetch`, `queue`), `dtd-sync/wrangler.jsonc` (queue + DLQ, `REQUEST_RATE_LIMITER` with a new unique `namespace_id`, `MONDAY_SIGNING_SECRET`, `MONDAY_WEBHOOK_JWT_REQUIRED: "true"`, both envs, `routes: []` on sandbox)
- Test: `dtd-sync/src/webhook/route.test.ts`, `dtd-sync/src/consumer/ingestExport.test.ts`

**Interfaces:**
- Consumes: Task 3 `parseDtdExport`, Task 4 `applyRecords`, Task 5 `getAsset`, `setStatus`, `postUpdate`.
- Produces: route `POST /webhooks/monday/dtd-export` (Monday challenge echo; JWT required; only `fromDtd` column events on `dtdSyncBoard.boardId`); D1 `uploads(asset_id PRIMARY KEY, item_id, status, received_at)`; message `{ itemId: string; assetId: string; dropped?: true }`.

- [ ] **Step 1: Failing tests:** `rejects a request without a valid JWT`; `ignores events from other columns or boards`; `the same asset twice enqueues once` (Review Focus 2); `consumer: parses, applies, posts counts, sets Done`; `missing header sets Needs review naming it and writes nothing`; `ownMismatch > 0 sets Needs review`; `over 10 MB sets Needs review`; `Done on a weekly item writes FLAGS dtd-sync:weekly-done = now`; `hold: the message retries; off: logs and stamps dropped`; `a Monday outage stops the batch and retries with backoff` (outage.ts breaker).
- [ ] **Step 2:** FAIL. **Step 3:** Implement following `benevity-import` (`src/index.ts`, `consumer/ingestUpload.ts`): asset text read with a byte cap, never logged. Update text: counts from `ApplyResult` by reason. **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `feat(dtd-sync): read DTD's export from the DTD Sync board`.

### Task 7: Remove the API path; summary note

**Files:**
- Delete: `dtd-sync/src/dtd/client.ts`, `src/jobs/push.ts`, `src/db/state.ts` watermark helpers (keep review-sweep), their tests
- Modify: `dtd-sync/src/index.ts`, `src/writeSwitch.ts` (drop `dryRunDtd`), `src/config.ts` (drop `dtd.apiBase`, `pullOverlapMinutes`, `publicKey` if unused), `src/jobs/summary.ts` + `config` (`programSummary.dtdDataFrom` date column = earliest stored record date)
- Test: `dtd-sync/src/index.test.ts`, `src/jobs/summary.test.ts`

- [ ] **Step 1: Failing tests:** `hourly cron runs pairing only`; `weekly cron runs runWeekly`; `nightly runs summary`; `summary writes DTD data from = earliest stored record date`.
- [ ] **Step 2:** FAIL. **Step 3:** Remove and rewire; `grep -rn "DTD_PRIVATE_KEY\|registerDonation\|getUpdatedDonations" dtd-sync` returns nothing. **Step 4:** `pnpm test` and `pnpm run typecheck` PASS.
- [ ] **Step 5: Commit** `refactor(dtd-sync): drop the DTD API client`.

### Task 8: sync-watchdog subject

**Files:**
- Modify: `sync-watchdog/src/checks.ts`, `sync-watchdog/src/config.ts`, `sync-watchdog/config/*.json`
- Test: `sync-watchdog/src/checks.test.ts`

**Interfaces:** `heartbeatSubjects(cfg: WatchdogConfig, flags: KVNamespace, now: Date): Promise<SubjectResult[]>`; config `heartbeats: [{ subject: 'dtd-sync:weekly', key: 'dtd-sync:weekly-done', maxAgeHours: 192 }]`.

- [ ] **Step 1: Failing tests:** `fresh heartbeat ok`; `older than 192 h not ok with detail "last done <n> days ago"`; `missing key is ok until armed` (same arming rule as cron subjects).
- [ ] **Step 2:** FAIL. **Step 3:** Implement, wire into the run. **Step 4:** PASS + typecheck.
- [ ] **Step 5: Commit** `feat(sync-watchdog): alert when the weekly DTD sync is missed`.

### Task 9: Provisioning, CI rosters, docs

**Files:**
- Modify: `dtd-sync/scripts/setup-columns.mjs` (create the DTD Sync board: Owner people, To DTD file, From DTD file, Status with the four labels; print ids), `.github/workers.json` (`dtd-sync`: `"sandbox": {}`, `"production": {}`), `.github/workflows/checks.yml` (`monday-outage-copies` roster), `scripts/mark-read-only-columns.mjs` `MARKED_COLUMNS` (Sent to DTD, Match Status, DTD Status (raw), Match Company, DTD Company), `dtd-sync/README.md`, `docs/manual/workers/dtd-sync.md`, `docs/uat/dtd-sync.md` (new), `docs/runbooks/dtd-weekly-sync.md` (new, Felicia's steps with the four DTD clicks), root `README.md` status table
- Test: repo checks

- [ ] **Step 1:** Run all of: `node scripts/check-log-safety.mjs`, `node scripts/check-worker-flags.mjs --strict`, `node scripts/check-monday-auth-bindings.mjs`, `node scripts/check-rate-limit-namespaces.mjs`, `node scripts/check-wrangler-configs.mjs`, `node scripts/ci-changed-workers.mjs` → all pass.
- [ ] **Step 2:** README: replace "APIs & auth", "Data flow", "Operator setup" with the weekly routine; record DTD's 2026-12-01 answer (API needs a paid upgrade; not bought) here and in the manual. Remove "Confirm with DTD" from Open questions.
- [ ] **Step 3: Commit** `docs(dtd-sync): weekly manual sync runbook, UAT and setup`.
- [ ] **Step 4 (operator, after merge):** sandbox: `setup-columns.mjs` against sandbox boards, migrations 0005–0006 `--remote --env sandbox`, register the From DTD webhook, `wrangler secret put MONDAY_SIGNING_SECRET --env sandbox`, deploy via CI, `flags.mjs dtd-sync writes on --env sandbox`, run the UAT. Then production the same way, plus the one-time backfill export from 2025-07-01 on a `DTD backfill` item, then `flags.mjs dtd-sync writes on`.
