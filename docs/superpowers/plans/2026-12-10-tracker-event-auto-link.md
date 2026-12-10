# Tracker Event Auto-Link and Dated Event Names Implementation Plan

> **Status (2026-12-10):** Part 1 (auto-link) was built separately and merged first as PR #334
> (`src/tracker/link.ts`, migration 0006). This branch ships Part 2 (dated names) plus two matching
> fixes to that auto-link: a part-number guard and the every-word rule. The rest of this document
> is the original plan and is not updated for either.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The hourly tracker sweep links unlinked Bike Education Lifecycle Tracker rows to their one matching Eventbrite event, and Events items are named `YYYY-MM-DD <Eventbrite name>`.

**Architecture:** A pure matcher (`src/tracker/autoLink.ts`) plans links from tracker rows, candidate Events items and a D1 record of every link ever seen. `sweepTracker` reads the extra data, records new links, writes planned links under the existing write switch and re-read guard. Links made this run are qualified on the next run (one hour later). `mapEvent` produces the dated item name; a one-off script renames existing items.

**Tech Stack:** TypeScript on Cloudflare Workers, D1, Vitest (`@cloudflare/vitest-plugin`), Node `.mjs` scripts with `node:test`, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-10-tracker-event-auto-link-design.md`

## Global Constraints

- All work in `eventbrite-sync/` except Task 6 (`member-portal/`). Run commands from the Worker directory; `pnpm test`, `pnpm run typecheck` (never bare `tsc`).
- Config, not hardcoding: new column ids and limits go in `config/svbc.json` and `config/sandbox.json`, validated in `src/config.ts`.
- Item name format: `YYYY-MM-DD <Eventbrite name>`, date = Pacific start day (`classDate` from `mapEvent`). No date → bare name.
- Auto-link never overwrites or removes a link, and never adds a `(row, event)` pair already in the seen-links table.
- `autoLink.startDate` = `2026-11-24` and `autoLink.maxPerRun` = `10` in production config.
- Logs carry item ids and counts, never names (`check-log-safety.mjs`).
- `src/monday/graphql.ts`, `src/flags.ts`, `src/monday/outage.ts` are byte-identical copies: do not edit.
- Conventional commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. A class row planned before its listing exists, sharing its date with an unrelated public event → no link (score zero is dropped even when alone). Test in Task 3.
2. Staff clear an auto-made link → it is never re-added, also after a D1 record of a person-made link. Test in Task 4.
3. Staff link a row by hand between plan and write → the Worker's write is skipped (re-read guard). Test in Task 4.
4. An event whose Eventbrite name already starts with a date, or the rename script run twice → no doubled prefix. Tests in Tasks 5 and 7.
5. Volunteer shifts of one event still share the daily hours cap after the rename, including while some items still carry old names. Test in Task 5.

---

### Task 1: Auto-link config

**Files:**
- Modify: `eventbrite-sync/src/types.ts` (`TrackerConfig`)
- Modify: `eventbrite-sync/src/config.ts` (`validateTracker`)
- Modify: `eventbrite-sync/config/svbc.json`, `eventbrite-sync/config/sandbox.json`
- Modify: `eventbrite-sync/src/test/testConfig.ts` (`withTracker`)
- Test: `eventbrite-sync/src/config.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface TrackerAutoLinkConfig {
    startDate: string;              // YYYY-MM-DD
    maxPerRun: number;              // positive integer
    eventLabelColumn: string | null; // tracker "Event" status column
    modalityColumn: string | null;   // tracker "Modality" dropdown
  }
  // TrackerConfig gains: autoLink: TrackerAutoLinkConfig | null;
  ```

- [ ] **Step 1: Write failing tests** in `config.test.ts`: accepts `autoLink: null`; accepts a full object; rejects `startDate: '2026-1-1'`, `maxPerRun: 0`, `maxPerRun: 1.5`, `eventLabelColumn: 5`; rejects a missing `autoLink` key (must be explicit, like `tracker`).
- [ ] **Step 2: Run** `pnpm test -- src/config.test.ts` — expect the new cases to FAIL.
- [ ] **Step 3: Implement** the type and validation (`validateTracker` calls a new `validateAutoLink(raw.autoLink)`; column ids are a non-empty string or null). Config values:
  - `svbc.json`: `{"startDate": "2026-11-24", "maxPerRun": 10, "eventLabelColumn": "color_mm7n9qdc", "modalityColumn": "dropdown_mm7qtt3x"}`
  - `sandbox.json`: same dates and limit, both columns `null` (the rehearsal board 18441450135 has neither column).
  - `withTracker` in `testConfig.ts` adds `autoLink: { startDate: '2026-11-01', maxPerRun: 10, eventLabelColumn: 'tr_label_col', modalityColumn: 'tr_modality_col' }`.
- [ ] **Step 4: Run** `pnpm test -- src/config.test.ts config/split.test.ts` and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): config for tracker auto-link`

### Task 2: Seen-links store

**Files:**
- Create: `eventbrite-sync/migrations/0005_tracker_links.sql`
- Modify: `eventbrite-sync/src/db/tracker.ts`
- Modify: `eventbrite-sync/src/test/fakeStores.ts` (the fake tracker store)
- Test: `eventbrite-sync/src/db/tracker.test.ts` (create if absent, following other `src/db/*.test.ts`)

**Interfaces:**
- Produces on `TrackerStore`:
  ```ts
  // Every (tracker row, event) pair the sweep has seen linked, as `${trackerItemId}:${eventItemId}`.
  listSeenLinks(): Promise<Set<string>>;
  saveSeenLinks(links: { trackerItemId: string; eventItemId: string; madeBy: 'worker' | 'person' }[], seenAt: string): Promise<void>;
  ```
  and an exported helper `linkKey(trackerItemId: string, eventItemId: string): string`.

- [ ] **Step 1: Write failing tests:** a saved pair appears in `listSeenLinks()` as `linkKey(...)`; saving the same pair twice keeps the first `made_by` (`INSERT ... ON CONFLICT DO NOTHING`); `saveSeenLinks([])` makes no D1 call.
- [ ] **Step 2: Run** `pnpm test -- src/db/tracker.test.ts` — FAIL.
- [ ] **Step 3: Implement.** Migration: table `tracker_links (tracker_item_id TEXT NOT NULL, event_item_id TEXT NOT NULL, made_by TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (tracker_item_id, event_item_id))`, header comment in the style of 0004 (ids only, nothing personal). `saveSeenLinks` uses one `db.batch`.
- [ ] **Step 4: Run** the test and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): record tracker links the sweep has seen`

### Task 3: Matcher

**Files:**
- Create: `eventbrite-sync/src/tracker/autoLink.ts`
- Test: `eventbrite-sync/src/tracker/autoLink.test.ts`

**Interfaces:**
- Consumes: `TrackerRow` (Task 4 adds `name`, `eventLabel`, `modality` to it in `types.ts`; add them here first since this task tests against them), `linkKey` (Task 2).
- Produces:
  ```ts
  export interface LinkCandidate {
    itemId: string; name: string; program: string; status: string;
    date: string; end: string; eventbriteId: string; online: boolean; active: boolean;
  }
  export interface LinkPlan { links: { trackerItemId: string; eventItemId: string }[]; warnings: string[] }
  export function score(eventName: string, rowLabel: string): number;
  export function rowLabel(row: Pick<TrackerRow, 'name' | 'eventLabel'>): string;
  export function planLinks(
    rows: TrackerRow[], candidates: LinkCandidate[], seen: Set<string>,
    cfg: { startDate: string; skipStatusLabels: string[]; volunteerPrograms: string[] }
  ): LinkPlan;
  ```
  `TrackerRow` additions: `name: string; eventLabel: string; modality: string` (modality is `'in-person'`, `'virtual'` or `''`).

- [ ] **Step 1: Write failing tests** using real names from the board:
  - `score`: `('Smart Cycling Part 1: Traffic Skills', 'Smart Cycling Part 1') > 0`; `('Smart Cycling 1', 'Smart Cycling Part 1') > 0` (digits match "Part 1"); `('Winter Biking', 'Learn to Ride') === 0`; stop-words alone don't count: `('Bike Repair Class', 'Bike Commuting Class') === 0`.
  - `rowLabel`: label wins when set; else `'2027-03-04 Smart Cycling Part 1 (VTA) - in-person'` → `'Smart Cycling Part 1'`.
  - `planLinks`:
    - one same-day candidate with a matching name → linked.
    - **one same-day candidate with score 0 → not linked, warned** (Review Focus 1).
    - a row with no candidate on its date → not linked, not warned.
    - two matching candidates, one scores higher → the higher one linked.
    - equal scores, row `modality: 'virtual'`, one candidate `online: true` → the online one linked; row modality `''` → none linked, warned.
    - candidate excluded when: volunteer program, status `Canceled`, inactive, no Eventbrite id, date range not covering row date (multi-day `date..end` inclusive does cover).
    - row skipped when: already linked, status in `skipStatusLabels`, date blank or before `startDate`.
    - pair in `seen` → not linked; a different sole fit for the same row → linked.
    - two unlinked rows on the same date choosing the same event → neither linked, one warning naming both rows.
    - an event already linked from another row is still a candidate.
  - Warnings contain item ids and counts only, never names.
- [ ] **Step 2: Run** `pnpm test -- src/tracker/autoLink.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `score` = count of distinct significant words in `rowLabel` also in the event name, after lower-casing, replacing non-alphanumerics with spaces, and dropping `part`, `the`, `and`, `a`, `of`, `for`, `to`, `bike`, `biking`, `bicycle`, `class`, `in`, `person`, `virtual`, `online`. Warning text: `row <id>: <n> event(s) on <date>, none chosen` and `rows <id>, <id>: both chose event <id>; none linked`.
- [ ] **Step 4: Run** the test — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): plan tracker event links`

### Task 4: Wire auto-link into the sweep

**Files:**
- Modify: `eventbrite-sync/src/tracker/types.ts`, `eventbrite-sync/src/tracker/sweep.ts`
- Test: `eventbrite-sync/src/tracker/sweep.test.ts`

**Interfaces:**
- Consumes: `planLinks`, `LinkCandidate` (Task 3); `listSeenLinks`, `saveSeenLinks`, `linkKey` (Task 2); `TrackerConfig.autoLink` (Task 1).
- Produces: `TrackerSweepResult` gains `links: number`; `logTrackerSummary` reports it (`wrote N link(s)` / `N link(s) to write (dry run…)`).

- [ ] **Step 1: Write failing tests** in a new `describe('sweepTracker auto-link')`:
  - an unlinked row and one matching Eventbrite event on its date → `changeColumnValues(TRACKER_BOARD, rowId, { [crmEventColumn]: { item_ids: [Number(eventId)] } })`, `result.links === 1`, and the pair saved as `worker`.
  - existing links on rows are saved as `person` the first run they're seen; nothing saved on a run that sees no new pair.
  - **a pair already seen and now absent → no link written** (Review Focus 2).
  - **the row's link is set by the time of the re-read → no write, `links === 0`** (Review Focus 3).
  - `maxPerRun: 1` with two linkable rows → one written.
  - dry run → `links` counted, no Monday or D1 write.
  - `autoLink: null` → Events board not listed, no links.
  - a link made this run gets no totals or Grant this run.
- [ ] **Step 2: Run** `pnpm test -- src/tracker/sweep.test.ts` — FAIL.
- [ ] **Step 3: Implement** in `sweep.ts`:
  - `readRows` also reads `name` (item name), `autoLink.eventLabelColumn` (via `statusText`) and `autoLink.modalityColumn` (cell text) when not null.
  - After `readRows`, when `tracker.autoLink !== null`: `listBoardItems(eventsBoard, [eventbriteId, program, eventStatus, date, end, venue, address])` → `LinkCandidate[]` (`online` = venue and address both blank, which is how `mapEvent` leaves an online event; the spec's "Venue reads online" is not what the board holds). Run `withColumns` on it.
  - Save new seen pairs (`person`) before planning, then `planLinks`. Append plan warnings to `warnings`.
  - Link steps run **before** grant and row steps, capped at `maxPerRun`, counter `'links'`. Each re-reads the row with `getItems` and writes only if the link cell is still empty, then saves the pair as `worker` (Monday before D1, as elsewhere). Failures follow the existing consecutive-failure rule.
  - Qualification and planning use the rows as read, so new links take effect next run.
- [ ] **Step 4: Run** `pnpm test` and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): link tracker rows to their event in the hourly sweep`

### Task 5: Dated Events item names

**Files:**
- Modify: `eventbrite-sync/src/mapping/event.ts`, `eventbrite-sync/src/consumer/eventHours.ts`
- Test: `eventbrite-sync/src/mapping/event.test.ts`, `eventbrite-sync/src/consumer/eventHours.test.ts`

**Interfaces:**
- Produces: `export function datedName(name: string, classDate: string | null): string` in `mapping/event.ts` (also used by Task 7 through the script's lib). `EventMapping.itemName` is dated; `EventMapping.eventName` stays the bare Eventbrite name.

- [ ] **Step 1: Write failing tests:**
  - `mapEvent` for a start of `2027-01-15T02:00:00Z` (Pacific 2027-01-14) named `Winter Biking` → `itemName === '2027-01-14 Winter Biking'`, `eventName === 'Winter Biking'`.
  - No start → `itemName === 'Winter Biking'`.
  - `datedName('2027-01-14 Winter Biking', '2027-01-14') === '2027-01-14 Winter Biking'` (no doubling; Review Focus 4). A name starting with a *different* date still gets the prefix.
  - `eventHours`: Monday lookup is by Date column only (assert `findItemsByColumnValues` called with one match, the date); two shifts named `Park Cleanup` on one day, one Events item still under its old undated name → both counted (Review Focus 5); a same-day listing with a different Eventbrite name → not counted.
- [ ] **Step 2: Run** `pnpm test -- src/mapping/event.test.ts src/consumer/eventHours.test.ts` — FAIL.
- [ ] **Step 3: Implement.** `datedName` prefixes `${classDate} ` unless the name already starts with exactly that prefix. `eventHours` compares `m.eventName === own.eventName` instead of `itemName`. Grep `src/` and `scripts/` for other lookups of Events items by `name` (`columnId: 'name'`); none others are expected beyond `eventHours`; switch any found the same way.
- [ ] **Step 4: Run** `pnpm test` (class email, volunteer and processEvent tests may assert old names: update expectations to the dated name only where they read `itemName`) and `pnpm run typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): name Events items with their date`

### Task 6: Member portal shows the bare event name

**Files:**
- Modify: `member-portal/src/monday/client.ts` (registrations read, ~line 802)
- Test: `member-portal/src/monday/client.test.ts`

- [ ] **Step 1: Write failing test** beside the existing registrations test (~line 1471): an Events item named `2026-04-12 Bike Summit 2026` → `eventName === 'Bike Summit 2026'`; `Fall Gala` unchanged.
- [ ] **Step 2: Run** `pnpm test -- src/monday/client.test.ts` in `member-portal/` — FAIL.
- [ ] **Step 3: Implement** stripping a leading `/^\d{4}-\d{2}-\d{2} /` from `event.name`.
- [ ] **Step 4: Run** `pnpm test` and `pnpm run typecheck` in `member-portal/` — PASS.
- [ ] **Step 5: Commit** `fix(member-portal): show event names without their date prefix`

### Task 7: Rename script for existing items

**Files:**
- Create: `eventbrite-sync/scripts/date-event-names.mjs`, `eventbrite-sync/scripts/date-event-names-lib.mjs`
- Test: `eventbrite-sync/scripts/date-event-names-lib.test.mjs`

**Interfaces:**
- Consumes: `datedName` (Task 5), re-exported by the lib from `../src/mapping/event.ts` as `backfill-send-links-lib.mjs` does.
- Produces: `planRenames(items: { itemId: string; name: string; state: string; eventbriteId: string; date: string }[]): { itemId: string; name: string }[]`.

- [ ] **Step 1: Write failing `node:test` tests:** renames an active item with an Eventbrite id and a date; skips no Eventbrite id, no date, inactive, and already-dated (`datedName` returns the same name, so re-running plans nothing; Review Focus 4).
- [ ] **Step 2: Run** `node --test scripts/date-event-names-lib.test.mjs` — FAIL.
- [ ] **Step 3: Implement** the lib, and the CLI modelled on `backfill-send-links.mjs`: `MONDAY_API_TOKEN` from the shell, `--env sandbox`, `--dry-run`, `--limit`, `--pause-ms 100`; pages the Events board reading `eventbriteIdColumn` and `dateColumn`; writes with `change_multiple_column_values(... column_values: {"name": ...})`; prints counts and item ids, never names. Header comment says to run it once per environment right after the deploy.
- [ ] **Step 4: Run** the lib test, and `node scripts/check-log-safety.mjs` from the repo root — PASS.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): script to date existing Events item names`

### Task 8: Docs

**Files:**
- Modify: `eventbrite-sync/README.md` ("Class totals on the tracker": a paragraph on auto-link, the seen-links rule, `autoLink: null` to stop it; a note on dated names and the rename script), `docs/manual/workers/eventbrite-sync.md` (tracker row: CRM Event now written; Events item name format), `CLAUDE.md` operator-tools list if it lists per-Worker scripts (it doesn't today; leave it).

- [ ] **Step 1: Write the doc changes.**
- [ ] **Step 2: Run** `pnpm test` and `pnpm run typecheck` in both Workers one last time — PASS.
- [ ] **Step 3: Commit** `docs(eventbrite-sync): tracker auto-link and dated event names`

## After merge (operator, not agent work)

1. `wrangler d1 migrations apply` for 0005 in sandbox then production (CI's pending-migration check holds the production deploy until then).
2. Sandbox: run `date-event-names.mjs --env sandbox --dry-run`, then without `--dry-run`.
3. Production: same, right after the deploy; watch the next hourly run for `wrote N link(s)` and warnings.
4. Tell Bike Education staff what fills itself in and that the picker now shows dates.
