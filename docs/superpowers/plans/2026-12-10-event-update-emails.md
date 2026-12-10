# Event update emails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A fourth event email kind, `update` ("Event update"), sendable as numbered rounds until the event ends, each round reaching each person at most once.

**Architecture:** The `class_email_recipients` ledger gains a `round` column in its key (0 for the existing kinds). Store methods take a trailing `round = 0`; `planKind` takes a trailing `round = 0` and plans `update` against that round's rows plus the event's sent reminders. Routes accept `update: N` for `kind: 'update'`, and the queue message carries it to the timeline entry.

**Tech Stack:** Cloudflare Workers, Hono, D1, Queues, Vitest (`@cloudflare/vitest-pool-workers`), pnpm.

**Spec:** `docs/superpowers/specs/2026-12-10-event-update-emails-design.md`

All commands run from `eventbrite-sync/`. Tests: `pnpm test -- <file>`. Types: `pnpm run typecheck`.

## Global Constraints

- Kind id `update`; label `Event update`; numbered label `Event update N` (e.g. `Event update 2`).
- Existing kinds use round 0, and their behavior, refusals and audiences are unchanged.
- `update` eligibility: in the audience, Attendance `Registered`, address non-blank, and a `sent` reminder row for the registration or for another registration with the same (trimmed, lower-cased) address. One email per address, first registration wins.
- `update` refusals, in order: Eventbrite status allowlist (as today), no end time, `now >= endsAt`.
- A claim for `update` is accepted only for `N === latest` or `N === latest + 1`, `N >= 1`, `latest` read from the ledger at claim time (0 when no update rows).
- `update` has no follow-up step (no Attendance or People-link write); it writes only a timeline entry.
- Nothing personal in `console.*` (ids, counts, error class names only); `node ../scripts/check-log-safety.mjs` must pass.

## Review Focus

- Two tabs both start "the next update" at once: each person is claimed by exactly one tab (the key decides), neither errors. → Task 4 test `two claims of the next update split the recipients`.
- A person who cancelled after their reminder (Attendance `Canceled`) must not get the update. → Task 2 test `update skips a reminded registration no longer Registered`.
- Same address on two registrations, reminder sent to the first: the update goes to that address once. → Task 2 test `update reaches a shared address once`.
- `update` sent without `update: N`, or another kind sent with one: 400, nothing claimed. → Task 4 test `claim validates the update number`.
- Existing ledger rows survive the migration as round 0 and still block re-sends. → Task 1 test `rows default to round 0 and other kinds ignore update rounds`.

---

### Task 1: Ledger rounds (migration + store)

**Files:**
- Create: `migrations/0005_class_email_rounds.sql`
- Modify: `src/db/classEmails.ts`
- Test: `src/db/classEmails.test.ts`

**Interfaces:**
- Produces: `ClassEmailKind = 'reminder' | 'thank-you' | 'missed-you' | 'update'`; `ClassEmailRow.round: number`; `claim(eventId, kind, ids, claimedAt, round = 0)`, `resolve(eventId, kind, id, status, resolvedAt, round = 0)`, `resolveMany(eventId, kind, outcomes, resolvedAt, round = 0)`, `release(eventId, kind, ids, claimedBefore, round = 0)`. `listByEvent` returns rows ordered by `claimed_at, round, registration_item_id`.

- [ ] **Step 1: Write failing tests** in `classEmails.test.ts`:
  - `claim in different update rounds claims the same registration twice`: `claim('e1','update',['r1'],T0,1)` → `['r1']`; `claim('e1','update',['r1'],T1,2)` → `['r1']`; `claim('e1','update',['r1'],T2,2)` → `[]`.
  - `resolve and release touch only their round`: claim r1 in rounds 1 and 2; `resolve(...,'sent',T1,1)`; `release('e1','update',['r1'],T2,2)` → `['r1']`; `listByEvent` shows round 1 `sent`, no round 2 row.
  - `rows default to round 0 and other kinds ignore update rounds`: `claim('e1','reminder',['r1'],T0)`; row has `round: 0`; `claim('e1','reminder',['r1'],T1)` → `[]`.
  - Update existing `toEqual` row literals to include `round: 0`.
- [ ] **Step 2:** `pnpm test -- src/db/classEmails.test.ts` → FAIL.
- [ ] **Step 3: Migration** `0005_class_email_rounds.sql`: header comment (why, ids only), `CREATE TABLE class_email_recipients_new` with the 0003 columns plus `round INTEGER NOT NULL DEFAULT 0`, `PRIMARY KEY (event_id, kind, round, registration_item_id)`; `INSERT ... SELECT ..., 0 FROM class_email_recipients`; `DROP TABLE class_email_recipients`; `ALTER TABLE class_email_recipients_new RENAME TO class_email_recipients`.
- [ ] **Step 4: Store:** add the trailing `round = 0` parameter to the four write methods (interface and D1 class), `AND round = ?N` to every WHERE, `round` in the INSERT and `ON CONFLICT (event_id, kind, round, registration_item_id)`, `round` in the SELECT and mapping.
- [ ] **Step 5:** `pnpm test -- src/db/classEmails.test.ts` → PASS; `pnpm run typecheck` → clean (callers compile unchanged via the default).
- [ ] **Step 6: Commit** `feat(eventbrite-sync): number class email ledger rows by round`.

### Task 2: Plan the `update` kind

**Files:**
- Modify: `src/classEmails/plan.ts`, `src/classEmails/text.ts`
- Test: `src/classEmails/plan.test.ts`, `src/classEmails/text.test.ts`

**Interfaces:**
- Consumes: Task 1's `ClassEmailRow.round`, `'update'` kind.
- Produces: `planKind(kind, facts, roster, ledger, now, round = 0): KindPlan` (rows filtered by `kind` and `round`); `latestUpdate(ledger: ClassEmailRow[]): number` in `plan.ts`; `KIND_LABEL.update = 'Event update'`; `kindLabel(kind: ClassEmailKind, round: number): string` in `text.ts` → `'Event update 2'` for `update`, else `KIND_LABEL[kind]`.

- [ ] **Step 1: Write failing tests** in `plan.test.ts` (reuse the file's roster/ledger helpers; ledger rows now need `round`):
  - `update goes to Registered people whose reminder was sent`: r1 reminder `sent`, r2 Registered with no reminder → recipients `[r1]`.
  - `update skips a reminded registration no longer Registered`: r1 reminder `sent`, Attendance `Canceled` → `[]`.
  - `update reaches a shared address once`: r1 and r2 same address (different case/spaces), r1 reminder `sent` → recipients `[r1]`.
  - `update skips reminders that are only claimed or failed`.
  - `update rounds are independent`: r1 has update round 1 `sent`; `planKind('update', …, 2)` → `[r1]`; round 1 → `[]` with `sent: 1`.
  - `update allowed after start, refused at end`: now between start and end → `refusal: null`; now = endsAt → `'This event has ended, so an update can no longer be sent.'`; `endsAt: null` → `'This event has no end time, so an update cannot be sent.'`; status `canceled` → the existing status refusal.
  - `latestUpdate` → 0 for no update rows; 3 for rounds 1 and 3.
  - `text.test.ts`: `kindLabel('update', 2) === 'Event update 2'`, `kindLabel('reminder', 0) === 'Reminder'`.
- [ ] **Step 2:** `pnpm test -- src/classEmails/plan.test.ts src/classEmails/text.test.ts` → FAIL.
- [ ] **Step 3: Implement.** `ELIGIBLE_ATTENDANCE.update = ['Registered']`. In `refusalFor`, an `update` branch after the status check uses the two refusal strings above. In `planKind`, for `update` build `remindedAddresses` from roster entries whose registration has a `sent` `reminder` row (any round) and skip recipients whose normalized address isn't in it. Existing dedupe by address applies unchanged.
- [ ] **Step 4:** tests PASS; typecheck clean.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): plan event update emails`.

### Task 3: Queue message and timeline

**Files:**
- Modify: `src/consumer/processBatch.ts:70-80`, `src/consumer/processClassEmail.ts`
- Test: the existing consumer test for `processClassEmail` (find with `grep -rl processClassEmail src --include=*.test.ts`)

**Interfaces:**
- Consumes: `kindLabel` (Task 2).
- Produces: `ClassEmailQueueMessage` gains optional `update?: number` (set only for `emailKind: 'update'`).

- [ ] **Step 1: Failing tests:** a timeline message with `emailKind: 'update', update: 2` creates a timeline item whose summary starts `Event update 2 for ` and enqueues **no** follow-up; a `follow-up` message with `emailKind: 'update'` makes no Monday write.
- [ ] **Step 2:** run → FAIL.
- [ ] **Step 3: Implement:** summary uses `kindLabel(emailKind, message.update ?? 0)`; the follow-up is enqueued only for `thank-you` and `missed-you`; `followUp` returns early unless the kind is one of those two.
- [ ] **Step 4:** run → PASS; typecheck clean.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): timeline entries for event updates`.

### Task 4: Routes

**Files:**
- Modify: `src/classEmails/routes.ts`
- Test: `src/classEmails/routes.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces (HTTP): `GET` adds `kinds.update` (the plan for round `latestUpdate + 1`), `latestUpdate: number`, `updates: { number, sent, unresolved }[]` (one per round 1…latest, `sent`/`unresolved` as in `KindPlan`, sandbox-swapped). `claim`/`result`/`release` bodies accept `update: N`.

- [ ] **Step 1: Failing tests** (follow the file's existing fixtures):
  - `claim validates the update number`: `{kind:'update'}` → 400; `{kind:'reminder', update:1}` → 400; `{kind:'update', update:0}` / `1.5` / `'1'` → 400; nothing claimed.
  - `claim refuses an update number that is not latest or next`: no update rows, `update: 2` → 400 `'Only update 1 can be sent now.'`; after round 1 exists, `update: 1` and `update: 2` succeed, `update: 3` → 400 `'Only update 1 or 2 can be sent now.'`.
  - `two claims of the next update split the recipients`: two concurrent `claim` calls for `update: 1` → union of granted is all eligible, intersection empty.
  - `claim of the latest update hands out only who it has not reached`.
  - `GET lists earlier updates and plans the next one`.
  - `result records an update round and posts "Event update N"`: Events-item update starts `Event email: Event update 1, "` … ; queued messages carry `update: 1`, `step: 'timeline'`.
  - `release frees only that update round`, update text names `Event update N`.
- [ ] **Step 2:** `pnpm test -- src/classEmails/routes.test.ts` → FAIL.
- [ ] **Step 3: Implement** `roundOf(body, kind): number` beside `kindOf`: for `update` require a safe integer ≥ 1 (`'"update" must be a whole number from 1 up.'`); for other kinds require it absent (`'"update" is only for kind update.'`); returns 0 for other kinds. Thread `round` through `parseResult`/`parseRelease`, every store call, the ledger filters (`r.kind === kind && r.round === round`), `planKind`, the queue messages (`update: round` when kind is `update`) and every `KIND_LABEL[kind]` in update text (→ `kindLabel(kind, round)`). In `claim`, after the refusal check, enforce the latest/next rule. `planAll` plans `update` at `latestUpdate + 1`.
- [ ] **Step 4:** route tests PASS; full `pnpm test` PASS; `pnpm run typecheck` clean; `node ../scripts/check-log-safety.mjs` clean.
- [ ] **Step 5: Commit** `feat(eventbrite-sync): event update email routes`.

### Task 5: Docs

**Files:**
- Modify: `README.md` (the class email routes table near line 580 and "Who gets each email" / "At most once"), `docs/manual/workers/eventbrite-sync.md` if it lists the kinds.

- [ ] **Step 1:** Document `update`: audience, until-end refusal, numbering and the latest/next rule, `update` body field, GET's `latestUpdate`/`updates`, no follow-up, migration 0005 (apply to sandbox and production D1 before deploy).
- [ ] **Step 2: Commit** `docs(eventbrite-sync): document event update emails`.
