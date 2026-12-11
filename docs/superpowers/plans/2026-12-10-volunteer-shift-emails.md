# Per-shift volunteer emails and times Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Coordinators set each ticket type's start and end on Volunteers rows. The send page emails one Shift at a time with those times, and Hours uses them.

**Architecture:** Two new staff-editable Hour columns on Volunteers. A pure strip-only module
(`src/mapping/rowShift.ts`) turns Hour values into instants, hours and a per-Shift agreement. The
consumer copies agreed sibling times onto new rows and uses row times for Hours. The `/class-emails`
routes take an optional `shift`, which filters the roster, overrides the time fields and refusal
times, and scopes the one-per-address rule. The Apps Script page gets a Shift picker.

**Tech Stack:** TypeScript Cloudflare Worker (Hono, D1, Queues), Vitest, Monday GraphQL, Apps Script.

**Spec:** `docs/superpowers/specs/2026-12-10-volunteer-shift-emails-design.md`

## Global Constraints

- New config keys `attendeeSync.volunteers.startTimeColumn` and `endTimeColumn` are optional: the placeholder (`REPLACE_WITH_COLUMN_ID`) reads and writes nothing and doesn't count toward `volunteerBoardMode`.
- Column titles **Start Time** and **End Time**, type `hour`, no 🔒, not in `MARKED_COLUMNS`.
- The sync never writes the listing's own time into Start/End, and never writes Start/End on an existing item.
- Hours rule unchanged except: both row times set → End − Start (End ≤ Start adds 24 h), capped at `volunteerHoursCapPerDay`, rounded to 2 decimals. Never overwrite Hours already present.
- A Shift is (listing, exact 🔒 Shift text); blank Shift is the group `""`, shown as "(no ticket type)".
- Counting rows: not Canceled, both times set. Conflict = ≥2 distinct (start, end) pairs among them.
- Without `shift`, every route behaves exactly as today.
- Pacific time (`America/Los_Angeles`) everywhere. Nothing personal in `console.*` (`node ../scripts/check-log-safety.mjs`).
- Type-check with `pnpm run typecheck`, never bare `tsc`. Install with `pnpm install --frozen-lockfile`.

## Review Focus

1. A Shift whose rows all have blank times: page shows the listing's times, no conflict, send allowed. (Task 4 test `summarizeShifts with no counted rows`.)
2. A Canceled row holding stale times doesn't create a conflict. (Task 2 test `agreedTimes ignores Canceled`.)
3. A role running past midnight (`8:00 PM`–`12:30 AM`): the end instant falls on the next Pacific day, Hours is 4.5. (Task 2 tests.)
4. A DST-change day (2026-11-01, 2027-03-14): instants use that day's Pacific offset. (Task 2 test.)
5. `shift` sent for a class (non-volunteer) event, or for a value matching nobody: 400, nothing claimed. (Task 5 tests.)

---

### Task 1: Config keys and the Volunteers columns

**Files:**
- Modify: `eventbrite-sync/src/types.ts` (volunteers block, after `shiftTimeColumn`)
- Modify: `eventbrite-sync/src/config.ts` (`VOLUNTEER_COLUMN_KEYS`, the optional-columns comment)
- Modify: `eventbrite-sync/src/test/testConfig.ts` (`startTimeColumn: 'vol_start_col'`, `endTimeColumn: 'vol_end_col'`)
- Modify: `eventbrite-sync/config/svbc.json`, `config/sandbox.json` (both keys = `REPLACE_WITH_COLUMN_ID`)
- Modify: `eventbrite-sync/scripts/setup-volunteers-board-lib.mjs` (+ test), `scripts/backfill-volunteers.mjs` (`UNWRITTEN_COLUMN_KEYS`)

**Interfaces:**
- Produces: `config.attendeeSync.volunteers.startTimeColumn: string`, `.endTimeColumn: string`.

- [ ] **Step 1:** In `setup-volunteers-board-lib.test.mjs`, extend the `columnConfig` keys test to include `startTimeColumn` and `endTimeColumn`. Add a test that `VOLUNTEER_COLUMN_SPECS` has `{ key: 'startTimeColumn', title: 'Start Time', type: 'hour' }` and the End Time one right after `shiftTimeColumn`. Add a test that the Upcoming by event view spec includes the Eventbrite Listing, Start Time and End Time columns after Shift. In `config.test.ts`, add: a config with both keys as placeholder loads, and `volunteerBoardMode` is unaffected.
- [ ] **Step 2:** Run `pnpm test -- scripts/setup-volunteers-board-lib.test.mjs src/config.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Add the keys and specs. In `backfill-volunteers.mjs`, add both keys to `UNWRITTEN_COLUMN_KEYS` (that script never writes them).
- [ ] **Step 4:** Run `pnpm test` and `pnpm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(eventbrite-sync): config and setup for volunteer Start/End Time columns`.

### Task 2: `rowShift.ts`, the pure time and agreement logic

**Files:**
- Create: `eventbrite-sync/src/mapping/rowShift.ts` (import-free, strip-only TypeScript, like `volunteerHours.ts`)
- Test: `eventbrite-sync/src/mapping/rowShift.test.ts`

**Interfaces:**
- Produces:
  - `type HourValue = { hour: number; minute: number }`
  - `parseHourValue(raw: string | null): HourValue | null`: Monday's stored hour JSON (`{"hour":8,"minute":0}`). `null`, unparsable or out of range gives null.
  - `hourValueJson(v: HourValue): { hour: number; minute: number }`: what `change_multiple_column_values` takes.
  - `shiftInstants(listingStartsAt: string, start: HourValue, end: HourValue): { startsAt: string; endsAt: string }`: ISO instants on the listing start's Pacific date. If end ≤ start, the end is on the next day.
  - `rowShiftHours(listingStartsAt: string, start: HourValue, end: HourValue, capPerDay: number): number`
  - `interface ShiftRow { shift: string; status: string; start: HourValue | null; end: HourValue | null }`
  - `type Agreement = { kind: 'none' } | { kind: 'agreed'; start: HourValue; end: HourValue } | { kind: 'conflict'; pairs: { start: HourValue; end: HourValue }[] }`
  - `agreedTimes(rows: ShiftRow[]): Agreement`: rows are already one Shift. A row counts when its `status` isn't `'Canceled'` and both times are set.
  - `formatHour(v: HourValue): string`: `8:00 AM`, `12:30 PM` (no narrow no-break space).

- [ ] **Step 1: Write the failing tests**

```ts
expect(parseHourValue('{"hour":8,"minute":0}')).toEqual({ hour: 8, minute: 0 });
expect(parseHourValue(null)).toBeNull();
expect(parseHourValue('{"hour":25,"minute":0}')).toBeNull();
expect(shiftInstants('2026-06-13T15:00:00Z', { hour: 12, minute: 0 }, { hour: 16, minute: 0 }))
  .toEqual({ startsAt: '2026-06-13T19:00:00.000Z', endsAt: '2026-06-13T23:00:00.000Z' });
// past midnight
expect(shiftInstants('2026-06-13T15:00:00Z', { hour: 20, minute: 0 }, { hour: 0, minute: 30 }).endsAt).toBe('2026-06-14T07:30:00.000Z');
// listing starting 5 PM Pacific = next UTC day: date is still the Pacific one
expect(shiftInstants('2026-06-14T00:00:00Z', { hour: 18, minute: 0 }, { hour: 20, minute: 0 }).startsAt).toBe('2026-06-14T01:00:00.000Z');
// DST: PST on 2026-11-02
expect(shiftInstants('2026-11-02T16:00:00Z', { hour: 8, minute: 0 }, { hour: 12, minute: 0 }).startsAt).toBe('2026-11-02T16:00:00.000Z');
expect(rowShiftHours('2026-06-13T15:00:00Z', { hour: 20, minute: 0 }, { hour: 0, minute: 30 }, 8)).toBe(4.5);
expect(rowShiftHours('2026-06-13T15:00:00Z', { hour: 6, minute: 0 }, { hour: 18, minute: 0 }, 8)).toBe(8);
expect(agreedTimes([])).toEqual({ kind: 'none' });
// 'agreedTimes ignores Canceled': a Canceled 9–1 row beside two 8–12 rows → agreed 8–12
// half-set row (start only) is ignored
// two different pairs → conflict, pairs listed once each, in first-seen order
expect(formatHour({ hour: 0, minute: 30 })).toBe('12:30 AM');
```

- [ ] **Step 2:** Run `pnpm test -- src/mapping/rowShift.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement. For the Pacific wall time → UTC conversion: take the Pacific `YYYY-MM-DD` of `listingStartsAt` (an `en-CA` formatter), build the naive UTC ms `Date.UTC(y, m-1, d, hour, minute)`, read that instant's offset with `Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })` (`GMT-07:00`), subtract it, then re-read the offset at the result and correct once if it differs (DST edge).
- [ ] **Step 4:** Run the tests. Expected: PASS.
- [ ] **Step 5:** Commit `feat(eventbrite-sync): pure shift time, hours and agreement helpers`.

### Task 3: Consumer — copy sibling times on create, Hours from row times

**Files:**
- Modify: `eventbrite-sync/src/consumer/processVolunteer.ts`
- Modify: `eventbrite-sync/scripts/backfill-volunteer-hours-lib.mjs`, `backfill-volunteer-hours.mjs` (+ test)
- Test: `eventbrite-sync/src/consumer/processVolunteer.test.ts`, `scripts/backfill-volunteer-hours-lib.test.mjs`

**Interfaces:**
- Consumes: Task 1's config keys; Task 2's `parseHourValue`, `hourValueJson`, `agreedTimes`, `rowShiftHours`.
- Produces: `siblingShiftTimes(eventId: string, shift: string, deps): Promise<{ start: HourValue; end: HourValue } | null>`, exported from `processVolunteer.ts`. It reads `attendeeStore.listByEvent(eventId)` item ids, then `getItems` for Shift, Status, Start and End. Only active items with exactly this Shift text count, and it returns the times only when `agreedTimes` is `agreed`.

- [ ] **Step 1: Write the failing tests** in `processVolunteer.test.ts`:
  - `new item copies agreed sibling times`: two sibling items, same listing, Shift "Valet", both 12:00–16:00. A new "Valet" attendee is created with `vol_start_col: { hour: 12, minute: 0 }` and `vol_end_col: { hour: 16, minute: 0 }`.
  - `new item gets no times when siblings disagree, have none, or are another Shift`: no start/end keys in the create.
  - `existing item never gets Start/End`: an update for an existing item carries neither key, even when siblings agree.
  - `Hours from row times`: an existing item that becomes Attended with Hours blank and row values 20:00/00:30 writes `'4.5'`, and `eventHours` is not called.
  - `Hours falls back when a row time is missing`: only start set → whole-event value, as today.
  - Placeholder keys: no sibling read, and no extra columns are requested.
- [ ] **Step 2:** Run `pnpm test -- src/consumer/processVolunteer.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. On an existing item, add start/end to the `readColumns` already fetched (when not placeholder) and use `current.values`. Compute row Hours with `rowShiftHours(event.start.utc, …)` before falling back to `eventHours`. On create, call `siblingShiftTimes` only when both keys are configured and the attendee's ticket class name is known.
- [ ] **Step 4:** Backfill script: `planHours` takes each row's start/end raw values. When both parse, use `rowShiftHours` with the row's listing start; otherwise use today's rule. Add a lib test for each branch. Run `pnpm test`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(eventbrite-sync): copy agreed shift times to new sign-ups and credit row-time hours`.

### Task 4: Roster and planner learn Shifts

**Files:**
- Modify: `eventbrite-sync/src/classEmails/plan.ts`, `roster.ts`
- Create: `eventbrite-sync/src/classEmails/shifts.ts`
- Test: `plan.test.ts`, `roster.test.ts`, `shifts.test.ts`

**Interfaces:**
- Consumes: Task 2's `ShiftRow`, `agreedTimes`, `shiftInstants`, `formatHour`.
- Produces:
  - `RosterEntry` gains `shift: string` (`''` on Event Registrations rows and when `ticketTypeColumn` is a placeholder), `start: HourValue | null`, `end: HourValue | null`.
  - `ClassFacts` gains `shift?: string` (audience filter) and `shiftConflict?: string | null` (refusal text).
  - `interface ShiftSummary { shift: string; label: string; recipients: number; blankRows: number; startTime: string | null; endTime: string | null; conflict: string[] | null }` (`label` is `"(no ticket type)"` for `''`; conflict entries read `8:00 AM–12:00 PM`).
  - `summarizeShifts(roster: RosterEntry[]): ShiftSummary[]` sorted by `label`.
  - `shiftFacts(event: EventRow, roster: RosterEntry[], shift: string): { startsAt: string | null; endsAt: string | null; conflict: string | null }`: the agreed instants, the listing's own times when nothing is agreed, and conflict text when rows disagree.

- [ ] **Step 1: Write the failing tests**
  - `roster.test.ts`: a Volunteers roster entry carries `shift`, `start`, `end` from the configured columns.
  - `plan.test.ts`:
    - `facts.shift` limits recipients to that Shift.
    - The same address on two Shifts gets one recipient per Shift (a ledger row from the other Shift doesn't make it "taken").
    - `checkedIn` and the nobody-checked-in refusal count only that Shift.
    - Missed-you still skips an address that attended on another Shift.
    - `shiftConflict` set → `refusal` is that text and there are no recipients.
    - No `shift` → output identical to today's for an existing fixture.
  - `shifts.test.ts`:
    - `summarizeShifts with no counted rows`: start/end null, conflict null, `blankRows` = row count.
    - Agreed times format as `12:00 PM`.
    - A conflict lists both pairs.
    - Canceled rows are excluded from `recipients`.
    - `shiftFacts` past midnight gives a next-day `endsAt`.
- [ ] **Step 2:** Run `pnpm test -- src/classEmails`. Expected: FAIL.
- [ ] **Step 3:** Implement. In `planKind`, when `facts.shift !== undefined`, the audience is `roster.filter((e) => e.shift === facts.shift)`. Ledger `rows`, `byId`, `sent`, `unresolved`, `taken` and `checkedIn` use that audience. `attendedAddresses` stays on the full roster.
- [ ] **Step 4:** Run `pnpm test` and `pnpm run typecheck`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(eventbrite-sync): per-shift roster, planning and summaries for event emails`.

### Task 5: Routes take `shift`

**Files:**
- Modify: `eventbrite-sync/src/classEmails/routes.ts`
- Test: `eventbrite-sync/src/classEmails/routes.test.ts`

**Interfaces:**
- Consumes: Task 4's `summarizeShifts`, `shiftFacts`, `ClassFacts.shift/shiftConflict`.
- Produces (HTTP):
  - `GET /class-emails/:eventId?shift=<value>` adds `shifts: ShiftSummary[]` (`[]` for non-volunteer events). With `shift`, `fields` and `kinds` are for that Shift.
  - `POST .../claim|result|release` bodies accept `shift?: string`.

- [ ] **Step 1: Write the failing tests**
  - GET on a volunteer event returns `shifts` with each Shift's times.
  - GET with `?shift=Valet` returns `fields['Start Time'] === '12:00 PM'`, `'Arrival Time' === '11:55 AM'`, and recipients only from Valet.
  - Claim with `shift: 'Valet'` claims only Valet registrations.
  - Claim for a Shift in conflict returns `{ refusal: <conflict text>, recipients: [] }` and claims nothing.
  - A reminder with `shift` uses that Shift's start. With the listing starting at 08:00 and the Valet Shift at 12:00: at 11:00 it is allowed, and at 12:30 it is refused.
  - `shift` on a class event → 400 `"shift" applies only to volunteer events.`
  - `shift` matching no active row → 400 `"shift" matches nobody on this event.`
  - `shift` not a string → 400.
  - The result update text starts `Event email: Reminder (Valet), …` when `shift` is given.
  - Every existing test passes unchanged.
- [ ] **Step 2:** Run `pnpm test -- src/classEmails/routes.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement `shiftOf(body | query): string | undefined` beside `kindOf`. In GET and claim, after loading the roster, validate `shift`, then build facts from `factsOf(event, item)` overridden by `shiftFacts` (`startsAt`, `endsAt`, `shift`, `shiftConflict`). Pass `{ ...event, startsAt, endsAt }` to `classFields` for the per-Shift `fields`. Result and release use `shift` only for the update text.
- [ ] **Step 4:** Run `pnpm test`, `pnpm run typecheck` and `node ../scripts/check-log-safety.mjs`. Expected: PASS, no findings.
- [ ] **Step 5:** Commit `feat(eventbrite-sync): per-shift event email routes`.

### Task 6: Docs

**Files:**
- Modify: `eventbrite-sync/README.md` ("Class email routes" table and "Who gets each email"; "Volunteers board" columns; the "Hours" paragraph, including the note that two tickets are credited twice)
- Modify: `docs/manual/workers/eventbrite-sync.md` (staff steps: filter Upcoming by event by Eventbrite Listing and Shift, batch-set times, one draft per role, pick the Shift on the page)

- [ ] **Step 1:** Write both, linking the spec. **Step 2:** Commit `docs(eventbrite-sync): per-shift volunteer emails and times`.

### Task 7: Send page Shift picker (`monday-migration`)

Run in its own `monday-migration` worktree (`../monday-migration-shift-emails`, branch `feat/shift-emails`). That repo's convention applies.

**Files:**
- Modify: `scripts/apps-script/class-email-page/Code.gs`, `Page.html`, `README.md`
- Test: `scripts/apps-script/class-email-page/class-email-page.test.mjs`

**Interfaces:**
- Consumes: Task 5's HTTP shapes.

- [ ] **Step 1: Write the failing tests:**
  - The page's load passes `?shift=` when one is picked and omits it for "All shifts".
  - `claim` posts `{ kind, shift }`.
  - Changing the Shift resets the test-send gate.
  - A Shift with `conflict` shows the pairs and disables send.
  - A Shift's `blankRows > 0` shows "N rows in this shift have no times set".
- [ ] **Step 2:** Run `node --test scripts/apps-script/class-email-page/class-email-page.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the picker (hidden when `shifts` has fewer than two entries and none has times) and thread `shift` through `worker_` calls.
- [ ] **Step 4:** Run the tests. Expected: PASS. **Step 5:** Commit `feat(class-email-page): send to one volunteer shift`.

### Task 8: Rollout (operator, after PR review; not for an agent to run)

- [ ] Sandbox v4: `node scripts/setup-volunteers-board.mjs --env sandbox` creates the columns. Put the ids in `config/sandbox.json`, open the PR, label it `deploy-sandbox`, sign up test attendees on two ticket types, set times, send a reminder per Shift to the sandbox recipient, complete one, and check Hours.
- [ ] Production after the go-ahead: create the columns, set the config ids, merge (CI deploys), add Eventbrite Listing, Start Time and End Time to Upcoming by event, Completed by event and Recent events by hand, then push the Apps Script page (its README's deploy steps).
