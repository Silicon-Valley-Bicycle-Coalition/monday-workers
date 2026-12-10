# Benevity Box Drop-off Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Benevity CSV saved into Martha's Box folder is imported to Monday through the existing upload path, filed beside it as `YYMMDD Benevity <net>.xlsx`, and then removed.

**Architecture:** A new Box webhook route on `benevity-import` records the drop-off in D1 and enqueues a third message kind on the existing write queue. The consumer downloads the file from Box, parses it with the existing parser, creates a Benevity Uploads item with the CSV attached (then enqueues the existing upload ingest by asset id), writes one workbook per new disbursement to Box, and deletes the CSV. Each step records its result in `box_dropoffs`, so a retried message resumes.

**Tech Stack:** TypeScript, Hono, Cloudflare Workers, D1, Queues, Vitest with `@cloudflare/vitest-plugin`, Box Platform API (Client Credentials Grant), Monday GraphQL plus the `/v2/file` multipart endpoint.

**Spec:** `docs/superpowers/specs/2026-12-10-benevity-box-dropoff-design.md`

## Global Constraints

- Work only in `benevity-import/` plus the docs listed in Task 9; run every command from `benevity-import/`. Package manager is pnpm (`pnpm install --frozen-lockfile`); never `npm install`.
- Type-check with `pnpm run typecheck`, never a bare `tsc`.
- Never edit `src/monday/graphql.ts`, `src/monday/outage.ts` or `src/flags.ts` (byte-identical copies, CI-enforced).
- No `console.*` call may log an email address or other donor data; `node ../scripts/check-log-safety.mjs` must pass. Log Box file ids, never file names (they carry amounts, not PII, but keep logs uniform).
- SVBC-specific values (folder ids, platform label) live in `config/svbc.json` / `config/sandbox.json`, never in source. The two configs must never share a Box folder id (`config/split.test.ts`).
- Two Box apps, one per environment; secrets per environment: `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID`, `BOX_WEBHOOK_PRIMARY_KEY`, `BOX_WEBHOOK_SECONDARY_KEY`.
- Production watched folder: `73661757317` (Membership-contributions reports). Only its direct children are processed.
- Workbook name: `YYMMDD Benevity <net>.xlsx`; `YYMMDD` = latest Donation Date in the block; `<net>` = Net Total Payment, two decimals, no thousands separator (`1498.16`).
- A block gets a workbook only if its Disbursement ID is new to D1 `disbursements` and its Period Ending ≥ `minDisbursementDate`. Never overwrite an existing Box file of the same name.
- The dropped CSV is deleted only when the Monday attach succeeded and every block has a workbook or a recorded skip; never when any block has a header error.
- Obey the write switch: `off` = dry run (no Monday or Box writes, CSV stays), stamped `dropped`; `hold`/`unknown` = retry later.
- Report size cap 2 MB (`MAX_REPORT_LENGTH`), as for Monday assets.
- If a dependency is added for xlsx, it must work in the Workers runtime without install scripts, respect `minimumReleaseAge`, and touch `package.json`/`pnpm-lock.yaml` (CODEOWNERS review).

## Review Focus

1. **Box fires for files in subfolders.** A folder webhook reports uploads anywhere below it, so Martha moving a workbook into `Processed FY27 › Q2` (or re-saving one there) must be ignored: only `parent.id === config folder` is processed. Test in Task 4.
2. **The Worker's own workbook upload fires the webhook.** The `.xlsx` it writes arrives as a FILE.UPLOADED event; it must be recorded `ignored` with no further calls, never a loop. Test in Task 7.
3. **The same CSV saved twice** (two Box file ids, or a new version of one file). The second run finds every disbursement known: no workbooks, Monday ingest stays idempotent, CSV still deleted. Test in Task 7.
4. **Box redelivers the same event.** Same file id and version → the D1 row already exists → no second enqueue once done. Test in Task 4.
5. **Extension and size edge cases.** `DonationReport.CSV` (upper case) is a CSV; a 3 MB file is refused as too large with a Review item and the CSV kept. Tests in Tasks 4 and 7.

---

### Task 1: Config, Env and split test

**Files:**
- Modify: `src/types.ts`, `src/config.ts`, `config/svbc.json`, `config/sandbox.json`, `config/split.test.ts`, `src/config.test.ts`

**Interfaces:**
- Produces: `BenevityImportConfig.box: BoxDropoffConfig | null` where
  `interface BoxDropoffConfig { folderId: string; platformLabel: string; apiUrl: string; uploadUrl: string; tokenUrl: string }`;
  `UploadsBoardConfig.uploadsGroupId: string` (production and sandbox: the board's Uploads group, `"topics"` in production);
  `Env` gains optional `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID`, `BOX_WEBHOOK_PRIMARY_KEY`, `BOX_WEBHOOK_SECONDARY_KEY` (all `string | undefined`).

- [ ] **Step 1: Write failing tests.** In `src/config.test.ts`: `validateConfig accepts box: null`; `validateConfig rejects a box folderId that is not digits` (expect throw matching `/box.folderId/`); `validateConfig requires platformLabel`. In `config/split.test.ts`: `production and sandbox never share a Box folder id` (both non-null and different).
- [ ] **Step 2: Run** `pnpm test -- src/config.test.ts config/split.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Add the types; validate in `validateConfig`. `config/svbc.json`: `"box": {"folderId": "73661757317", "platformLabel": "Benevity", "apiUrl": "https://api.box.com/2.0", "uploadUrl": "https://upload.box.com/api/2.0", "tokenUrl": "https://api.box.com/oauth2/token"}`. `config/sandbox.json`: `"box": null` until the sandbox folder exists (Task 9 fills it).
- [ ] **Step 4: Run** the same tests and `pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): config for the Box drop-off`.

### Task 2: `box_dropoffs` table and store

**Files:**
- Create: `migrations/0004_box_dropoffs.sql`, `src/db/boxDropoffs.ts`, `src/db/boxDropoffs.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type DropoffStatus = 'received' | 'ignored' | 'attached' | 'filed' | 'done' | 'kept' | 'error';
  export interface DropoffRow { id: number; boxFileId: string; boxVersionId: string; status: DropoffStatus;
    mondayItemId: string | null; mondayAssetId: string | null; workbooks: string /* JSON: {disbursementId, outcome: 'written'|'exists'|'repeat'|'pre-cutoff'|'header-error'}[] */;
    receivedAt: string; reason: string | null }
  export interface DropoffStore {
    record(boxFileId: string, boxVersionId: string, receivedAt: string): Promise<{ row: DropoffRow; created: boolean }>;
    get(boxFileId: string, boxVersionId: string): Promise<DropoffRow | null>;
    update(id: number, patch: Partial<Pick<DropoffRow, 'status' | 'mondayItemId' | 'mondayAssetId' | 'workbooks' | 'reason'>>): Promise<void>;
  }
  export class D1DropoffStore implements DropoffStore
  ```
  Unique index on `(box_file_id, box_version_id)`.

- [ ] **Step 1: Failing tests** (`src/db/boxDropoffs.test.ts`, against the test D1 with migrations applied as in `uploads.test.ts`): `record creates once and returns created=false on repeat`; `a new version of the same file is a new row`; `update persists status, ids and workbooks`.
- [ ] **Step 2: Run** `pnpm test -- src/db/boxDropoffs.test.ts` → FAIL.
- [ ] **Step 3: Implement** the migration and store (race on insert → re-read, as `D1DisbursementStore.findOrCreate` does).
- [ ] **Step 4: Run** → PASS; `pnpm test -- src/db/migrations.test.ts` still passes.
- [ ] **Step 5: Commit** `feat(benevity-import): box_dropoffs table`.

### Task 3: Box client

**Files:**
- Create: `src/box/client.ts`, `src/box/client.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface BoxFileInfo { id: string; name: string; parentId: string; versionId: string; size: number }
  export class BoxApiError extends Error { httpStatus: number; retryAfterSeconds: number | null }
  export interface BoxClient {
    getFile(fileId: string): Promise<BoxFileInfo | null>;            // null on 404
    downloadText(fileId: string): Promise<string>;                    // capped at MAX_REPORT_LENGTH; throws ReportTooLargeError
    nameExists(folderId: string, name: string): Promise<boolean>;    // OPTIONS /files/content preflight: 409 → true
    uploadFile(folderId: string, name: string, bytes: Uint8Array): Promise<{ fileId: string }>;
    deleteFile(fileId: string, versionEtag?: string): Promise<void>; // to trash; 404 counts as done
  }
  export class HttpBoxClient implements BoxClient {
    constructor(cfg: BoxDropoffConfig, creds: { clientId: string; clientSecret: string; enterpriseId: string }, fetchImpl?: typeof fetch)
  }
  ```
  Token: `POST tokenUrl` form `grant_type=client_credentials&client_id&client_secret&box_subject_type=enterprise&box_subject_id`; cache the token in the instance until 60 s before `expires_in`.

- [ ] **Step 1: Failing tests** with a stubbed `fetchImpl`: `fetches a CCG token once and reuses it`; `getFile returns parentId and versionId from parent.id and file_version.id`; `getFile returns null on 404`; `downloadText refuses a body over 2 MB with ReportTooLargeError` (reuse `readReportText` from `src/consumer/ingestUpload.ts`); `nameExists is true on 409 and false on 200`; `uploadFile posts multipart with attributes {name, parent:{id}}`; `deleteFile treats 404 as success`; `429 throws BoxApiError with retryAfterSeconds from Retry-After`.
- [ ] **Step 2: Run** `pnpm test -- src/box/client.test.ts` → FAIL.
- [ ] **Step 3: Implement** with plain `fetch` (no SDK). Timeouts 20 s per request; 30 s for download (`REPORT_FETCH_TIMEOUT_MS`).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): Box API client`.

### Task 4: Box webhook route

**Files:**
- Create: `src/box/signature.ts`, `src/box/signature.test.ts`
- Modify: `src/webhook/route.ts`, `src/webhook/route.test.ts`, `src/consumer/processBatch.ts` (message type only)

**Interfaces:**
- Consumes: `DropoffStore` (Task 2), `BoxDropoffConfig` (Task 1).
- Produces: `export type DropoffMessage = { boxFileId: string; boxVersionId: string } & WriteStamp;` added to `BenevityQueueMessage`; `isDropoffMessage(body)`;
  `verifyBoxSignature(body: string, headers: { timestamp?: string; primary?: string; secondary?: string }, keys: { primary?: string; secondary?: string }, now: Date): Promise<boolean>`;
  route `POST /webhooks/box/benevity-dropoff`; `AppDeps` gains `dropoffStore: DropoffStore`, `boxWebhookKeys: { primary?: string; secondary?: string }`.

- [ ] **Step 1: Failing tests.** `signature.test.ts`: `accepts a valid primary signature` (HMAC-SHA256 over `body + timestamp`, base64); `accepts a valid secondary when primary is rotated`; `rejects a timestamp older than 10 minutes`; `rejects when no keys are configured`. `route.test.ts`: `refuses an unsigned delivery with 401`; `ignores FILE.UPLOADED in a subfolder (source.parent.id ≠ folderId) with 200 and no enqueue`; `ignores a non-.csv name with 200 and no enqueue`; `accepts "DonationReport.CSV"` (case-insensitive extension); `records and enqueues {boxFileId, boxVersionId} once; a redelivery of a done drop-off enqueues nothing`; `stamps writeStamp "dropped" under off`; `returns 200 for a webhook whose box config is null` (sandbox before setup).
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Read the raw body once for the signature, then JSON. Use `trigger === 'FILE.UPLOADED'`, `source.id`, `source.file_version.id`, `source.parent.id`, `source.name` from the payload; re-checking against `getFile` happens in the consumer (Task 7). Redelivery: enqueue again unless the row's status is `done`, `ignored` or `kept`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): Box drop-off webhook`.

### Task 5: Workbook naming and xlsx writer

**Files:**
- Modify: `src/parse/report.ts`, `src/parse/report.test.ts` (expose each block's lines)
- Create: `src/workbook/name.ts`, `src/workbook/name.test.ts`, `src/workbook/xlsx.ts`, `src/workbook/xlsx.test.ts`

**Interfaces:**
- Produces: `ParsedBlock.lines: string[]` (the block's non-blank source lines, as `parseBenevityReport` split them);
  `workbookName(block: ParsedBlock, platformLabel: string): string | null` (null when `headerError` is set or there are no rows);
  `buildWorkbook(rows: string[][]): Uint8Array` (one sheet; cells matching `/^-?\d+(\.\d+)?$/` after `parseAmount`-style normalising become number cells, everything else inline strings).

- [ ] **Step 1: Failing tests.** `workbookName`: rows dated `2026-11-30` with net `1498.16` → `"261130 Benevity 1498.16.xlsx"`; rows on `2026-11-28` and `2026-11-30` → uses `261130`; net `1498.4` → `1498.40`; net `12799.1` → `12799.10` (no comma); header-error block → `null`. `buildWorkbook`: output starts with the zip signature `PK\x03\x04`; unzipping (test-only helper or the chosen library) yields `xl/worksheets/sheet1.xml` containing `<v>1498.16</v>` for the amount and an inline string for `Donations Report`. `report.test.ts`: `exposes the block's source lines`, length equals the fixture's non-blank lines.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** Builder's choice of writer (small dependency or hand-built OOXML with `CompressionStream`/a tiny zip); record the choice and bundle-size impact in the commit message.
- [ ] **Step 4: Run** `pnpm test -- src/workbook src/parse` and `pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): Benevity workbook name and xlsx writer`.

### Task 6: Monday file attach

**Files:**
- Modify: `src/monday/client.ts`, `src/monday/client.test.ts`, `src/writeSwitch.ts`

**Interfaces:**
- Produces on `MondayClient`: `addFileToColumn(itemId: string, columnId: string, fileName: string, bytes: Uint8Array): Promise<{ assetId: string }>`. Implemented as a multipart POST to `${apiUrl}/file` (`query` = `add_file_to_column` mutation, `variables[file]` part), auth from the same token provider the transport uses, outside `graphql.ts`. Not idempotent: on 5xx/timeout throw `AmbiguousWriteError` (from `graphql.ts`) so the consumer re-checks `fetchItemAssets` before retrying. `dryRunMondayClient` returns `{ assetId: 'dry-run' }` and logs.

- [ ] **Step 1: Failing tests:** `posts multipart to /file with the mutation and file part`; `returns the asset id from add_file_to_column.id`; `throws AmbiguousWriteError on 502`; `dry-run client does not call fetch`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): attach a file to a Monday item`.

### Task 7: Drop-off consumer

**Files:**
- Create: `src/consumer/processDropoff.ts`, `src/consumer/processDropoff.test.ts`
- Modify: `src/consumer/processBatch.ts` (dispatch), `src/writeSwitch.ts` (`dryRunBoxClient`, `dryRunDropoffStore`), `src/matching/worklist.ts` (optional `retryLabel: false`), `src/consumer/deadLetters.ts`

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces: `processDropoff(msg: DropoffMessage, deps: DropoffDeps): Promise<void>` where `DropoffDeps = ProcessBatchDeps & { boxClient: BoxClient; dropoffStore: DropoffStore }`. `ensureWorklistItem(..., opts?: { retryLabel?: boolean })` — `false` leaves Retry blank.

Steps, each resuming from the recorded status:
1. `getFile`; if null, parent ≠ folder, or name not `.csv` → `ignored`.
2. `downloadText`; first non-blank line not `Donations Report` → `ignored`.
3. Parse. Status `received` → create Uploads item `Benevity <YYMMDD> <net>` (from the first named block, else `Benevity drop-off <fileId>`) in `uploadsBoard.uploadsGroupId` (Task 1), attach the CSV, `uploadStore.createUpload(assetId)`, enqueue `{ assetId }`; record `mondayItemId`, `mondayAssetId` → `attached`. On a resumed attempt with `mondayItemId` set and no asset, call `fetchItemAssets` first and adopt an asset already there.
4. Per block: `header-error` / `pre-cutoff` / `repeat` (Disbursement ID already in `disbursements` **as of before step 3's ingest ran** — check `disbursementStore` before enqueueing in step 3 and store the result in `workbooks`) / `exists` (`nameExists`) / `written` (`uploadFile`) → `filed`.
5. If any block is `header-error` → `kept` (CSV stays). Else `deleteFile` → `done`.
Errors: `ReportTooLargeError` or anything permanent → Review item (`key: "dropoff <fileId>"`, reason names the file and says to save the CSV into the folder again, `retryLabel: false`) → `error`; transient → message retry with `retryDelaySeconds`; Monday outage trips the breaker as for uploads. DLQ: a dead `DropoffMessage` gets the same Review item.

- [ ] **Step 1: Failing tests** (fakes for Box, Monday, stores): `ignores a file outside the folder`; `ignores the Worker's own .xlsx upload with no Box or Monday call` (Review Focus 2); `ignores a CSV that is not a Benevity report`; `happy path: one item, one attach, one ingest enqueued, one workbook "261130 Benevity 1498.16.xlsx", CSV deleted, status done`; `bundle of two new disbursements writes two workbooks`; `a disbursement already in D1 gets no workbook and the CSV is still deleted` (Review Focus 3); `existing workbook name is not overwritten`; `pre-cutoff block gets no workbook`; `header-error block keeps the CSV (status kept)`; `sumMismatch block still gets its workbook`; `a 3 MB file posts a Review item with Retry blank and keeps the CSV` (Review Focus 5); `resumes after a crash between attach and workbook without a second item or attach`; `dry run (off) calls no Box or Monday write and leaves status received`.
- [ ] **Step 2: Run** `pnpm test -- src/consumer/processDropoff.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the full suite `pnpm test` and `pnpm run typecheck` → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): process Box drop-offs`.

### Task 8: Wiring

**Files:**
- Modify: `src/index.ts`, `src/index.test.ts`, `src/integration.test.ts`

**Interfaces:**
- Consumes everything above. `HttpBoxClient` is constructed only when `config.box` and all three Box credentials are set; otherwise the route answers 200 and logs `box drop-off not configured`, and a drop-off message is retried (not lost).

- [ ] **Step 1: Failing tests:** `index routes POST /webhooks/box/benevity-dropoff`; integration: `a signed Box event for a Benevity CSV ends with a Monday item, an ingest message and a workbook upload` (stubbed fetch for Box and Monday).
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** `pnpm test`, `pnpm run typecheck`, `node ../scripts/check-log-safety.mjs` → PASS.
- [ ] **Step 5: Commit** `feat(benevity-import): wire the Box drop-off`.

### Task 9: Box webhook script, sandbox config, docs

**Files:**
- Create: `scripts/register-box-webhook.mjs` (dependency-free, strip-only TS imports allowed; `--env sandbox|production`, reads Box creds from the shell via `scripts/keychain-env.mjs run`, creates the `FILE.UPLOADED` webhook on the folder to `https://<worker host>/webhooks/box/benevity-dropoff`, prints the id; `--list`, `--delete <id>`)
- Modify: `config/sandbox.json` (sandbox folder id once created), `benevity-import/README.md` (Trigger, Box section, secrets), `docs/manual/workers/benevity-import.md` (routes table, failure modes: subfolder ignored, kept CSV, Review item), `docs/uat/benevity-import.md` (save a CSV into the sandbox folder; expect item, workbook, CSV gone), `docs/runbooks/benevity-box-dropoff.md` (create the two Box apps with CCG, scopes "Read and write all files" + "Manage webhooks", authorise in Admin Console, invite each service account as Editor on its one folder, set secrets with `wrangler secret put … --env`, register the webhook, rotate the signature keys)

- [ ] **Step 1:** Write the script with a `--dry-run` that prints the request; run it: `node scripts/register-box-webhook.mjs --env sandbox --dry-run` → prints the POST body with the sandbox folder id.
- [ ] **Step 2:** Write the docs.
- [ ] **Step 3:** `pnpm test` (split test with the sandbox folder id) → PASS.
- [ ] **Step 4: Commit** `docs(benevity-import): Box drop-off runbook, manual and UAT`.

**Not in this plan (after deploy and Martha's sign-off):** the staff protocols `monday-migration/protocols/monday/entering-payments.md` and `membership-processing.md` and their Box notes change to "save the CSV into Membership-contributions reports". Do that in `monday-migration` once the sandbox UAT passes.
