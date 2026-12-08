# Member Email Results Board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `mailchimp-sync` keeps a Monday "Member Email Results" board, one item per stewardship email per month sent, with sends, bounces, spam reports, unsubscribes, renewals, gifts, event registrations and a GA link.

**Architecture:** A new daily step, `runEmailResults`, runs in the `0 15 * * *` cron after `runStewardship`. It reads the D1 ledger for sends in the last six SVBC-time months, reads Donations and Event Registrations from Monday for the attribution window, computes rows with a pure function, and creates or updates one item per (stage, month) on the board, finding items through a D1 mapping. A full recompute each run; no cursor.

**Tech Stack:** TypeScript Cloudflare Worker (Hono, D1), vitest with `@cloudflare/vitest-plugin`, the shared `MondayGraphQL` transport, Node `.mjs` setup script with `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-08-member-email-results-board-design.md`

## Global Constraints

- No email address or name in D1, on the board, in a URL or in a log line; only Monday item ids, stages, counts and error names/codes (`node scripts/check-log-safety.mjs` must pass).
- Write switch via `runDisposition(gate.mode)`: `run` writes, `dry-run` (`off`) computes and logs `email-results-would-write` with row counts only, `skip` (`hold`/`unknown`) logs `email-results-skipped` and returns.
- Months are SVBC time, `America/Los_Angeles`. Attribution window `windowDays` = 30; recompute `recomputeMonths` = 6 (current month and the five before).
- Counted ledger rows: `stewardship_sends.state IN ('sent','written')`, by `sent_at`.
- Monday access through `tokenProviderFor(env)` (`SyncToken`), `MondayGraphQL` with `{ maxAttempts: 3, requestTimeoutMs: 20_000 }`, as the stewardship block in `src/index.ts`.
- Config, not hardcoding: every board id, column id, label and the GA template live in `config/svbc.json` / `config/sandbox.json` under `stewardship.results`; `results: null` turns the step off. Sandbox `gaUrlTemplate` is `null`.
- Column titles compared through `bareTitle` (`scripts/lib/column-titles.mjs`) in the setup script; all Worker-written columns are 🔒 via `MARKED_COLUMNS`.
- Type-check with `pnpm run typecheck`, never bare `tsc`. pnpm only.

## Review Focus

- A month with no sends of a stage: no item is created for it (an empty row is noise), and an existing item for it is updated to zeros, not left stale.
- A staff-deleted item: the mapped id is missing from the board, so the run creates a new item and replaces the mapping instead of failing every day.
- A gift linked to two People items, or a Donations item with no donor link: counted once per linked person who received the email; no link means not counted, never a throw.
- A send at 23:30 Pacific on the last day of a month (UTC next day): it belongs to the Pacific month.
- A Monday read failure for Donations or Registrations: nothing is written that run (no half-filled rows); logged `email-results-failed` and retried tomorrow.

---

### Task 1: Config block `stewardship.results`

**Files:**
- Modify: `mailchimp-sync/src/types.ts` (add `EmailResultsConfig`, `results: EmailResultsConfig | null` on `StewardshipConfig`)
- Modify: `mailchimp-sync/src/config.ts` (validate it inside `stewardshipConfig`)
- Modify: `mailchimp-sync/config/svbc.json`, `mailchimp-sync/config/sandbox.json`
- Test: `mailchimp-sync/src/config.test.ts`, `mailchimp-sync/config/split.test.ts`

**Interfaces:**
- Produces:
```ts
export interface EmailResultsConfig {
  boardId: number;
  columns: { stage: string; month: string; sent: string; bounced: string; spam: string; unsubscribed: string;
    renewed: string; gave: string; giftTotal: string; registered: string; analytics: string; updated: string };
  windowDays: number;        // 1..90
  recomputeMonths: number;   // 1..24
  gaUrlTemplate: string | null; // must contain {campaign}, {start}, {end} when non-null
  donations: { boardId: number; columns: { donor: string; date: string; amount: string; status: string; giftType: string; recurringGift: string };
    receivedValue: string; excludedGiftTypes: string[] };
  registrations: { boardId: number; columns: { person: string; attendance: string; role: string };
    excludedAttendance: string[]; excludedRoles: string[] };
}
```

- [ ] **Step 1: Failing tests** in `config.test.ts`: `results` absent or null → `null`; a valid block parses; errors for `windowDays: 0`, `recomputeMonths: 25`, a `gaUrlTemplate` missing `{end}`, a missing column key. In `split.test.ts`: production and sandbox `results.boardId`, `donations.boardId`, `registrations.boardId` differ; sandbox `gaUrlTemplate` is null.
- [ ] **Step 2:** `pnpm test -- src/config.test.ts config/split.test.ts` → FAIL.
- [ ] **Step 3: Implement** the type and validation (reuse `requireObject` / `requireStringKeys`). Fill both configs. Production: `donations` board `18437909794`, columns donor `board_relation_mm8n97wj`, date `date_mm8nty3x`, amount `numeric_mm8nsb7t`, status `color_mm8nspep`, giftType `color_mm9afjhr`, recurringGift `board_relation_mm8nn9n9`; `receivedValue` `"Received"`; `excludedGiftTypes` `["Event Ticket", "Matching Donation", "In-Kind", "Sponsorship"]` (confirm the exact labels on the board's Gift Type column and use those); `registrations` board `18437909792`, person `board_relation_mm8nbcw7`, attendance `color_mm8nkvhy`, role `color_mm8n69m6`, excluded labels read from the board (refunded/cancelled attendance; non-attendee roles). Sandbox: Donations `18437342657` (donor `board_relation_mm8hhdk7`, recurringGift `board_relation_mm8h60g2`, giftType `color_mm9arcwx`, the rest read from the board), Registrations `18437342649` (person `board_relation_mm8hntry`, attendance `color_mm8hbkcq`, role `color_mm8h1vf4`). `boardId` and `columns` of the results board stay `0`/`""` placeholders until Task 6's script prints them, so set `results` to `null` in both files for now and keep the filled block in the runbook for Task 6. Production `gaUrlTemplate` is the spec's template.
- [ ] **Step 4:** same command → PASS; `pnpm run typecheck` clean.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): config for the member email results board`

### Task 2: D1 — item mapping and ledger reads

**Files:**
- Create: `mailchimp-sync/migrations/0015_create_email_results_items.sql`
- Create: `mailchimp-sync/src/db/emailResults.ts`
- Test: `mailchimp-sync/src/db/emailResults.test.ts`

**Interfaces:**
- Produces:
```ts
export interface LedgerSend { itemId: string; stage: StageKey; cycleKey: string; sentAt: string; renewedAt: string | null }
export interface LedgerBounce { itemId: string; stage: StageKey; cycleKey: string; kind: 'hard' | 'soft' | 'complaint' }
export interface LedgerUnsubscribe { itemId: string; stage: StageKey; requestedAt: string }
export function readSendsSince(db: D1Database, sinceIso: string): Promise<LedgerSend[]>;       // state sent|written, sent_at >= since
export function readBouncesFor(db: D1Database, sinceIso: string): Promise<LedgerBounce[]>;     // bounces whose send is in range
export function readUnsubscribesSince(db: D1Database, sinceIso: string): Promise<LedgerUnsubscribe[]>; // stage NOT NULL
export function readResultItems(db: D1Database): Promise<Map<string, string>>;  // key `${stage}|${month}` → item id
export function saveResultItem(db: D1Database, stage: StageKey, month: string, itemId: string, nowIso: string): Promise<void>; // upsert
```
- Migration: `CREATE TABLE email_results_items (stage TEXT NOT NULL, month TEXT NOT NULL, item_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (stage, month));` with a header comment in the style of `0010` (no address stored). `month` is `YYYY-MM`.

- [ ] **Step 1: Failing tests:** `readSendsSince` skips `pending`/`failed` rows and rows before `since`; `readUnsubscribesSince` skips NULL-stage rows; `saveResultItem` twice for one key keeps the second id; `readBouncesFor` returns only bounces joined to a send at or after `since`.
- [ ] **Step 2:** `pnpm test -- src/db/emailResults.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): ledger reads and item mapping for email results`

### Task 3: Pure computation

**Files:**
- Create: `mailchimp-sync/src/stewardship/results/compute.ts`
- Test: `mailchimp-sync/src/stewardship/results/compute.test.ts`

**Interfaces:**
- Consumes: Task 2's `LedgerSend`, `LedgerBounce`, `LedgerUnsubscribe`.
- Produces:
```ts
export interface Gift { giftId: string; donorIds: string[]; date: string /* YYYY-MM-DD */; amount: number }
export interface Registration { registrationId: string; personIds: string[]; createdAt: string /* ISO */ }
export interface ResultRow { stage: StageKey; month: string /* YYYY-MM */; sent: number; bounced: number; spam: number;
  unsubscribed: number; renewed: number; gave: number; giftTotal: number; registered: number }
export function monthOf(iso: string, timeZone: string): string;                  // YYYY-MM in that zone
export function recomputeMonths(today: string /* YYYY-MM-DD */, count: number): string[]; // newest first
export function computeResults(input: { sends: LedgerSend[]; bounces: LedgerBounce[]; unsubscribes: LedgerUnsubscribe[];
  gifts: Gift[]; registrations: Registration[]; months: string[]; windowDays: number; timeZone: string;
  existing: Set<string> /* `${stage}|${month}` already on the board */ }): ResultRow[];
export function gaUrl(template: string, campaign: string, month: string, windowDays: number): string;
```
Rules (from the spec): counts are distinct People item ids per (stage, month of `sentAt`); bounced = `hard`|`soft`, spam = `complaint`, joined on `(itemId, stage, cycleKey)`; unsubscribed = same stage and `requestedAt` in `[sentAt, sentAt + windowDays]`; renewed = `renewedAt` in that window; gave/registered = an action by that person dated in `[sent day, sent day + windowDays]`; `giftTotal` sums distinct `giftId`s per row. Output has a row for every (stage, month) in `months` that has a send **or** is in `existing`; an existing key with no sends gets a zero row.

- [ ] **Step 1: Failing tests**, one per rule, plus: `monthOf('2026-12-01T07:30:00Z', 'America/Los_Angeles') === '2026-11'`; `recomputeMonths('2026-12-08', 6)` → `['2026-12','2026-11','2026-10','2026-09','2026-08','2026-07']`; a person who got two renewal reminders and then renewed counts under both; a gift with two donor ids, both recipients, is one gift in `giftTotal`; a gift 31 days after the send is not counted; an existing key with no sends yields a zero row; `gaUrl` for `2026-12` and 30 days fills `{start}` `20261201`, `{end}` `20270130`, and URL-encodes the campaign.
- [ ] **Step 2:** `pnpm test -- src/stewardship/results/compute.test.ts` → FAIL.
- [ ] **Step 3: Implement** (use `Intl.DateTimeFormat` for the zone, as `todayIn` does; reuse `addDays` from `../plan`).
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): compute member email results`

### Task 4: Monday reads and writes

**Files:**
- Create: `mailchimp-sync/src/stewardship/results/monday.ts`
- Test: `mailchimp-sync/src/stewardship/results/monday.test.ts`

**Interfaces:**
- Consumes: `StewardshipRequest` from `../run`, `EmailResultsConfig`, Task 3's `Gift`, `Registration`, `ResultRow`.
- Produces:
```ts
export interface EmailResultsMonday {
  readGifts(cfg: EmailResultsConfig, fromDate: string, toDate: string): Promise<Gift[]>;            // Received, not excluded type, no recurring link
  readRegistrations(cfg: EmailResultsConfig, fromIso: string, toIso: string): Promise<Registration[]>; // not excluded attendance/role
  readBoard(cfg: EmailResultsConfig): Promise<{ itemIds: Set<string>; groups: Map<string, string> }>; // group title → id
  createGroup(cfg: EmailResultsConfig, title: string, beforeGroupId: string | null): Promise<string>;
  createItem(cfg: EmailResultsConfig, groupId: string, name: string, values: Record<string, unknown>): Promise<string>;
  updateItem(cfg: EmailResultsConfig, itemId: string, values: Record<string, unknown>): Promise<void>;
}
export function createEmailResultsMonday(request: StewardshipRequest): EmailResultsMonday;
export function columnValues(cfg: EmailResultsConfig, row: ResultRow, label: string, gaLink: string | null, today: string): Record<string, unknown>;
```
Reads page through `items_page` / `next_items_page` like `readPeople` in `run.ts`, filtered server-side on the date column (gifts) and `__creation_log__` (registrations) where the API allows, with the remaining filters applied in code. `createItem` and `createGroup` are non-idempotent: pass `{ idempotent: false }`. `columnValues` sets `stage` by label, `month` to the 1st, the eight numbers, `analytics` as `{ url, text: 'Google Analytics' }` (or cleared when null), `updated` to today.

- [ ] **Step 1: Failing tests** with a fake `request`: gifts with Status ≠ Received, an excluded Gift Type, or a recurring link are dropped; a two-page read returns both pages; a gift with an empty donor link yields `donorIds: []`; `columnValues` shape for one row, with and without a GA link.
- [ ] **Step 2:** `pnpm test -- src/stewardship/results/monday.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** → PASS.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): Monday reads and writes for email results`

### Task 5: The daily run, wired into the cron

**Files:**
- Create: `mailchimp-sync/src/stewardship/results/run.ts`
- Modify: `mailchimp-sync/src/index.ts` (after the stewardship `try` block, its own `try`)
- Test: `mailchimp-sync/src/stewardship/results/run.test.ts`

**Interfaces:**
- Consumes: Tasks 2–4.
- Produces:
```ts
export interface EmailResultsSummary { outcome: 'done' | 'disabled' | 'skipped' | 'dry-run' | 'failed'; rows: number; created: number; updated: number }
export function runEmailResults(gate: BatchSkipContext, deps: { settings: StewardshipConfig | null; monday: EmailResultsMonday; db: D1Database; now?: Date }): Promise<EmailResultsSummary>;
```
Order: disabled if `settings?.results` is null → disposition → ledger reads from the first recompute month's first day (Pacific) → Monday reads over `[that day, today]` (gifts) and the matching ISO range (registrations) → `readBoard` and `readResultItems` → `computeResults` with `existing` = mapped keys → if dry-run, log and return → for each row, newest month first: find or create the group titled `"<Month> <YYYY>"` (e.g. `December 2026`), placed before the current top group; skip rows with `sent === 0` that have no mapped item; update the mapped item when its id is on the board, else create and `saveResultItem`. Item name is `settings.plan.labels[stage]`; GA campaign from `stewardshipCopy(stage).campaign`. Any read failure → `failed`, log `email-results-failed` with the error name/code, no writes.

- [ ] **Step 1: Failing tests** (fake Monday, real D1): `hold` writes nothing; `off` writes nothing and logs `email-results-would-write`; `on` creates one item per (stage, month) with sends and saves the mapping; a second run updates, not creates; a mapped id missing from `readBoard` is recreated; a `readGifts` throw writes nothing and returns `failed`; a new month gets a group created before the existing top group.
- [ ] **Step 2:** `pnpm test -- src/stewardship/results/run.test.ts` → FAIL.
- [ ] **Step 3: Implement** `runEmailResults`, and in `index.ts` call it with `createEmailResultsMonday((q, v, o) => transport.request(q, v, o))` in its own `try`, logging `mailchimp-sync email-results: run failed: …` through `redactEmails` on a throw, like its neighbors.
- [ ] **Step 4:** `pnpm test` (whole Worker) → PASS; `pnpm run typecheck` clean; `node ../scripts/check-log-safety.mjs` passes.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): daily member email results run`

### Task 6: Board setup script, markers, docs

**Files:**
- Create: `mailchimp-sync/scripts/email-results-board-lib.mjs`, `mailchimp-sync/scripts/email-results-board.mjs`, `mailchimp-sync/scripts/email-results-board-lib.test.mjs`
- Modify: `scripts/mark-read-only-columns.mjs` (`MARKED_COLUMNS['Member Email Results']`, every Worker-written column `locked`)
- Create: `docs/runbooks/member-email-results.md`
- Modify: `mailchimp-sync/README.md` (a "Member email results" section), `docs/runbooks/stewardship-emails.md` (a pointer)

**Interfaces:**
- Produces: CLI `node scripts/email-results-board.mjs --workspace <id> [--board <id>] [--apply]`, token from `MONDAY_API_TOKEN` in the shell. Without `--board` it plans a new board "Member Email Results"; with it, it adds what's missing. Prints a JSON `results` block (board id and column ids) to paste into the config.
- Lib: `planBoard(existingColumns: { id: string; title: string; type: string }[]) → { create: ColumnSpec[] }`, matching titles through `bareTitle`.

Columns (title → type): Email → status (one label per `stewardship.plan.labels` value), Month → date, Sent, Bounced, Reported as spam, Unsubscribed, Renewed, Gave a gift, Event registrations → numbers, Gift total → numbers (`$` unit), Google Analytics → link, Updated → date; formula Bounce rate `ROUND({Bounced}/{Sent}*100,1)` and Unsubscribe rate `ROUND({Unsubscribed}/{Sent}*100,1)` (check the formula column's settings JSON against `get_column_type_info` before relying on it; if the API can't set the formula, the runbook says to add them by hand). Board description: what each column counts, the 30-day window, and "people can count under more than one email, so don't add a column up across emails". Refuses `--apply` without `--workspace`, and refuses a `--board` that isn't in that workspace.

- [ ] **Step 1: Failing tests** for `planBoard`: an empty board plans every column; a board with "🔒 Sent" plans no Sent; a wrong-type column with a right title is reported, not duplicated.
- [ ] **Step 2:** `node --test mailchimp-sync/scripts/email-results-board-lib.test.mjs` → FAIL.
- [ ] **Step 3: Implement** lib and CLI; add the `MARKED_COLUMNS` entry; write the runbook (apply migration `0015` to both D1s before deploying, build in the sandbox, paste the block into `config/sandbox.json`, set `results`, deploy sandbox, run the cron by hand, check the board; then production in workspace 18201685; then `node scripts/mark-read-only-columns.mjs`) and the README section.
- [ ] **Step 4:** `node --test` on the lib test and `node --test scripts/` → PASS; `pnpm test` in `mailchimp-sync` still passes.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): setup script and runbook for the member email results board`

Applying the script to the sandbox, filling `config/sandbox.json`, and the production build are operator steps in the runbook, done after merge with the user's go-ahead, not part of this plan's commits.
