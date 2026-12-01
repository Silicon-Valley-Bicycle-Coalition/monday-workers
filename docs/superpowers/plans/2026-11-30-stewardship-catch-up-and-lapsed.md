# Stewardship catch-up and lapsed email Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After launch or any pause, each member gets the latest stewardship email they're due, and a new "Lapsed" email goes 7 days after Member Until.

**Architecture:** A `last_good_day` cursor in D1 widens the plan's window from a fixed `catchUpDays` to "since the last good run"; the pure planner picks only the latest due stage per person, with per-stage lateness caps. The lapsed stage is a sixth `StageKey` with its own window (M+7 to M+60) that ignores the cursor, so it can ship second.

**Tech Stack:** TypeScript Cloudflare Worker (`mailchimp-sync`), D1, Vitest with `@cloudflare/vitest-plugin`, Node 22.18+ type stripping for the operator script.

**Spec:** `docs/superpowers/specs/2026-11-30-stewardship-catch-up-and-lapsed-design.md`

**Two PRs.** Tasks 1–5 are PR 1 (catch-up), on this branch `claude/membership-renewal-drip-a3e977`. Tasks 6–8 are PR 2 (lapsed email), on a branch cut from PR 1's tip (`claude/stewardship-lapsed-email`), opened as a draft until Felicia approves the copy; merge by **2026-12-24**.

All commands run from `mailchimp-sync/` unless they start with `node scripts/…` from the repo root.

## Global Constraints

- `catchUpFrom` (production) = `"2026-11-01"`; sandbox = `"2026-11-30"`.
- `welcomeMaxDaysLate` = 60; `lapsedDaysAfter` = 7; `lapsedMaxDaysAfter` = 60; `lapsedStatusValue` = `"Lapsed"`; `labels.lapsed` = `"Lapsed: 1 week after"`.
- Every `stewardship` key is required (`src/config.ts` refuses missing ones), so a new key lands in `src/config.ts`, `src/types.ts`, `config/svbc.json`, `config/sandbox.json` and the runbook's step 10 block in the same task.
- Under writes `off` the run still advances the cursor (off = drop); it touches no other D1 table, the binding or Monday.
- `hold`/`unknown`, `send: false`, a People read failure: the cursor does not move.
- `src/stewardship/plan.ts` keeps **only type imports**, so `scripts/stewardship-preview.mjs` can import it under Node type stripping (precedent: `src/consent/plan.ts` and `scripts/consent-plan.mjs`).
- Logs: item ids, stages, dates and counts only, never an address (`node ../scripts/check-log-safety.mjs`).
- Type-check with `npm run typecheck`, never a bare `tsc`.
- Commits: conventional, ending `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **A person due a stage whose label is already past it** (e.g. label `Renewal: 1 week before`, window now includes the 3-week date): nothing is sent. Pinned in Task 2 (`never goes backwards`).
2. **A cursor in the future or garbage** (clock skew, hand-edited row): `windowFrom` must not go later than `today − catchUpDays`, and a non-date value counts as no cursor. Pinned in Task 2 and Task 3.
3. **A renewal between pause and resume** (Member Until moved a year out): the plan clears the label and sends nothing. Pinned in Task 2 (`renewed during the gap`).
4. **A backlog larger than `maxSendsPerRun`**: the cursor stays until a run finishes with no `deferred`, so day two still covers day one's window. Pinned in Task 4.
5. **Member Since or Member Until blank or unparseable**: no write, no throw. Already covered for renewals; Task 2 adds the welcome case with a cursor window.

---

### Task 1: The cursor table and its module

**Files:**
- Create: `migrations/0012_create_stewardship_state.sql` (written as `0011`; renumbered to `0012`, `IF NOT EXISTS`, when main took `0011`)
- Create: `src/db/stewardshipState.ts`
- Test: `src/db/stewardshipState.test.ts`

**Interfaces:**
- Produces: `readLastGoodDay(db: D1Database): Promise<string | null>` — the stored `YYYY-MM-DD`, or null when no row or the value isn't a date.
- Produces: `advanceLastGoodDay(db: D1Database, day: string, nowISO: string): Promise<void>` — upsert that never moves the value backwards.

- [ ] **Step 1: Write the failing tests** (apply `TEST_MIGRATIONS` in `beforeEach`, as `src/db/stewardshipSends.test.ts` does)

```ts
it('is null before any run', async () => { expect(await readLastGoodDay(env.DB)).toBeNull(); });
it('stores and reads the day', async () => {
  await advanceLastGoodDay(env.DB, '2026-12-01', '2026-12-01T15:05:00Z');
  expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
});
it('never moves backwards', async () => {
  await advanceLastGoodDay(env.DB, '2026-12-05', 'x');
  await advanceLastGoodDay(env.DB, '2026-12-03', 'x');
  expect(await readLastGoodDay(env.DB)).toBe('2026-12-05');
});
it('reads a non-date value as no cursor', async () => {
  await env.DB.prepare(`INSERT INTO stewardship_state (key, value, updated_at) VALUES ('last_good_day', 'junk', 'x')`).run();
  expect(await readLastGoodDay(env.DB)).toBeNull();
});
```

- [ ] **Step 2: Run** `npm test -- src/db/stewardshipState.test.ts` — Expected: FAIL (module/table missing).
- [ ] **Step 3: Write the migration** — `stewardship_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)`, with a header comment in the style of `0010` (one row, `last_good_day`, SVBC-time `YYYY-MM-DD`, advanced only by `runStewardship`).
- [ ] **Step 4: Implement both functions** in `src/db/stewardshipState.ts`; the upsert is `INSERT … ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE excluded.value > stewardship_state.value`.
- [ ] **Step 5: Run** the test file — Expected: PASS.
- [ ] **Step 6: Commit** `feat(mailchimp-sync): add the stewardship last-good-day cursor table`

---

### Task 2: Planner: latest-due stage over a window

**Files:**
- Modify: `src/stewardship/plan.ts`
- Modify: `src/stewardship/plan.test.ts`
- Modify: `src/config.ts` (stewardship validation), `src/types.ts` (`StewardshipConfig.plan`), `config/svbc.json`, `config/sandbox.json`, `src/config.test.ts`

**Interfaces:**
- Produces, in `plan.ts`:
  - `StewardshipPlanOptions` gains `from: string` (window start, `YYYY-MM-DD`), `welcomeMaxDaysLate: number`, `lateWelcomes: ReadonlySet<string>` (keys `${itemId}:${memberSince}` whose welcome 1 was claimed late). `catchUpFrom` is config only, not a plan option.
  - `StewardshipWrite` gains `due: string` (the stage's due date; `''` for a clear).
  - `windowFrom(lastGoodDay: string | null, catchUpFrom: string, today: string, catchUpDays: number): string` — `min(dayAfter(lastGoodDay ?? dayBefore(catchUpFrom)), addDays(today, −catchUpDays))`.
  - `addDays(date: string, days: number): string` exported (used by run.ts for the late-welcome set and late count).
- Config: `stewardship.plan.welcomeMaxDaysLate` (integer 1–365) and `stewardship.plan.catchUpFrom` (`YYYY-MM-DD`), both required.

Rules (from the spec's stage table; `R` = Member Until less `renewalMonthsEarly`, `M` = Member Until, `S` = Member Since):

- Renewals (status Active, not Lifetime, no recurring gift, email, not Do Not Solicit): due dates `R−21`, `R−7`, `R`. Pick the **latest** stage whose due date is in `[from, today]`, that comes after the current label, and only while `today ≤ M`. None → no write.
- Clear: unchanged (label is a renewal label and `R − today > 21`).
- Welcome 1 (Member Type New, label blank): due `S+1` in `[from, today]` and `today ≤ S + welcomeMaxDaysLate`.
- Welcome 2: label `welcomeDayAfter`, due `S+21` in `[today − catchUpDays, today]` (not widened by `from`), and `${itemId}:${S}` not in `lateWelcomes`.
- Gift check: replace the `formatGiftAmount` import with a local `hasGiftAmount(text)` (strip `$` and `,`, finite and > 0), and replace the `daysUntil` import with a local copy, so `plan.ts` has type imports only.

- [ ] **Step 1: Write the failing tests** in `plan.test.ts` (opts gain `from: '2026-11-29'` = today−2 for existing tests so they keep passing unchanged, `welcomeMaxDaysLate: 60`, `lateWelcomes: new Set()`). New cases, today `2026-12-01`, `from: '2026-11-01'`, `renewalMonthsEarly: 1`:

```ts
it('sends day-of, not the missed 3-week and 1-week, when R passed in the gap', () => {
  expect(stages(plan([person({ memberUntil: '2026-12-20' })], launch))).toEqual([['1', 'renewalDayOf', '2026-11-20']]);
});
it('sends day-of when R is in the gap and the 1-week date too', () => {
  expect(stages(plan([person({ memberUntil: '2026-12-28' })], launch))).toEqual([['1', 'renewalDayOf', '2026-11-28']]);
});
it('sends 1-week when the 3-week window passed in the gap', () => {
  expect(stages(plan([person({ memberUntil: '2027-01-05' })], launch))).toEqual([['1', 'renewal1Week', '2026-11-28']]);
});
it('sends no renewal reminder once Member Until has passed', () => {
  expect(plan([person({ memberUntil: '2026-11-30' })], launch).writes).toEqual([]);
});
it('never goes backwards: a label past the latest due stage sends nothing', () => {
  expect(plan([person({ memberUntil: '2027-01-05', label: LABELS.renewalDayOf })], launch).writes).toEqual([]);
});
it('renewed during the gap: clears the label, sends nothing', () => {
  expect(plan([person({ memberUntil: '2027-12-20', label: LABELS.renewal1Week })], launch).writes.map((w) => w.kind)).toEqual(['clear']);
});
it('welcomes someone who joined in the gap, late', () => {
  expect(stages(plan([person({ memberType: 'New', memberSince: '2026-11-12', memberUntil: '2027-11-12' })], launch))).toEqual([['1', 'welcomeDayAfter', '2026-11-13']]);
});
it('does not welcome past welcomeMaxDaysLate', () => {
  expect(plan([person({ memberType: 'New', memberSince: '2026-09-01', memberUntil: '2027-09-01' })], { ...launch, from: '2026-09-01' }).writes).toEqual([]);
});
it('sends no welcome 2 after a late welcome 1', () => {
  const p = person({ memberType: 'New', memberSince: '2026-11-10', memberUntil: '2027-11-10', label: LABELS.welcomeDayAfter });
  expect(plan([p], { ...opts, lateWelcomes: new Set(['1:2026-11-10']) }).writes).toEqual([]);
  expect(stages(plan([p], opts))).toEqual([['1', 'welcome3Weeks', '2026-12-01']]);
});
it('sends no welcome with a blank or bad Member Since, whatever the window', () => {
  expect(plan([person({ memberType: 'New', memberSince: '' }), person({ itemId: '2', memberType: 'New', memberSince: 'soon' })], launch).writes).toEqual([]);
});
describe('windowFrom', () => {
  it('starts the day after the cursor', () => expect(windowFrom('2026-11-20', '2026-11-01', '2026-12-01', 2)).toBe('2026-11-21'));
  it('starts at catchUpFrom with no cursor', () => expect(windowFrom(null, '2026-11-01', '2026-12-01', 2)).toBe('2026-11-01'));
  it('is never later than today − catchUpDays', () => expect(windowFrom('2026-12-05', '2026-11-01', '2026-12-01', 2)).toBe('2026-11-29'));
});
```

  (`launch` = `{ ...opts, today: '2026-12-01', from: '2026-11-01', renewalMonthsEarly: 1 }`; `stages(p)` maps writes to `[itemId, stage, due]`.) Add config tests: missing `welcomeMaxDaysLate` or `catchUpFrom` throws; `catchUpFrom: '11/01/2026'` throws.

- [ ] **Step 2: Run** `npm test -- src/stewardship/plan.test.ts src/config.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the rules above in `plan.ts`; the config keys in `config.ts`/`types.ts`; add `"welcomeMaxDaysLate": 60, "catchUpFrom": "2026-11-01"` to `config/svbc.json` and `"catchUpFrom": "2026-11-30"` (same `welcomeMaxDaysLate`) to `config/sandbox.json`.
- [ ] **Step 4: Run** `npm test` and `npm run typecheck` — Expected: PASS (whole suite; `run.ts` still compiles because Task 3 is where it starts passing `from`; until then pass `from: addDays(today, -catchUpDays)`, `lateWelcomes: new Set()`).
- [ ] **Step 5: Verify Node can import the planner:** `node -e "import('./src/stewardship/plan.ts').then(m => console.log(typeof m.planStewardship))"` — Expected: `function`.
- [ ] **Step 6: Commit** `feat(mailchimp-sync): plan the latest stewardship email due over a window`

---

### Task 3: Run: read the cursor, late welcomes, and advance

**Files:**
- Modify: `src/stewardship/run.ts`
- Modify: `src/db/stewardshipSends.ts`
- Modify: `src/stewardship/run.test.ts`, `src/db/stewardshipSends.test.ts`

**Interfaces:**
- Consumes: Task 1's `readLastGoodDay`, `advanceLastGoodDay`; Task 2's `windowFrom`, `addDays`, `StewardshipWrite.due`, the new plan options.
- Produces: `welcomeClaims(db: D1Database): Promise<{ itemId: string; cycleKey: string; createdAt: string }[]>` in `stewardshipSends.ts` (every `welcomeDayAfter` row).
- Produces: `StewardshipSummary` gains `windowFrom: string`, `late: number`, `cursorAdvanced: boolean`.

Behaviour:

- After the People read and before planning: `readLastGoodDay` (a D1 error → log `stewardship-cursor-read-failed`, plan with `from = today − catchUpDays`, and don't advance at the end). Under `off`, skip the read and plan with `from = today − catchUpDays`.
- Late welcomes (not under `off`): from `welcomeClaims`, the keys `${itemId}:${cycleKey}` where `todayIn(TIME_ZONE, new Date(createdAt))` is later than `addDays(cycleKey, 1 + catchUpDays)`. A read error → empty set and log `stewardship-welcome-read-failed`.
- `late` counts sends (and, under `off`, would-sends) whose `due` is before `today − catchUpDays`.
- A run is *settled* when `deferred === 0` and no send this run was rejected or failed to render (count these as `retryable`). A missing merge value and an unknown-outcome send don't count: neither is retried.
- At the end: if settled and the cursor read didn't fail, `advanceLastGoodDay(db, today, now)` (also under `off`); a write error logs `stewardship-cursor-write-failed`. Set `cursorAdvanced`.
- `stewardship-run` logs `windowFrom`, `late`, `cursorAdvanced` with the rest.

- [ ] **Step 1: Write the failing tests** in `run.test.ts` (existing helpers `monday()`, `deps()`, `gate()`, `rows()`):

```ts
it('plans from catchUpFrom on the first run and advances the cursor', async () => { /* people due on 2026-11-20; expect sent day-of, summary.windowFrom '2026-11-01', late 1, cursorAdvanced true, readLastGoodDay = today */ });
it('plans from the day after the cursor', async () => { /* seed cursor 2026-11-25; a stage due 11-20 is not sent */ });
it('keeps the cursor when the send cap defers anyone', async () => { /* maxSendsPerRun 1, two due; cursorAdvanced false; cursor unchanged */ });
it('keeps the cursor after a rejected send', async () => {});
it('keeps the cursor on hold, send: false and a failed People read', async () => {});
it('under off advances the cursor and touches no other table', async () => {});
it('sends no welcome 2 to someone whose welcome 1 was claimed late', async () => { /* ledger row welcomeDayAfter created 6 days after S */ });
```

  Update the existing `'under off, logs what it would send and touches neither D1 nor the binding'` test: under `off` the only D1 statement is the cursor upsert (with the throwing `prepare`, the outcome is still `'done'` and `cursorAdvanced` false). In `stewardshipSends.test.ts`: `welcomeClaims` returns only `welcomeDayAfter` rows.

- [ ] **Step 2: Run** `npm test -- src/stewardship/run.test.ts src/db/stewardshipSends.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the behaviour above; update the header comment of `run.ts` (the write-switch bullet and a new cursor bullet).
- [ ] **Step 4: Run** `npm test`, `npm run typecheck`, `node ../scripts/check-log-safety.mjs` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): catch up stewardship emails since the last good run`

---

### Task 4: Backlog preview script

**Files:**
- Create: `scripts/stewardship-preview-lib.mjs`, `scripts/stewardship-preview-lib.test.mjs`
- Create: `scripts/stewardship-preview.mjs`

**Interfaces:**
- Consumes: `planStewardship`, `windowFrom` from `../src/stewardship/plan.ts`; `MondayGraphQL` from `../src/monday/graphql.ts`.
- Produces (lib): `toPerson(item: { id: string } & Record<string, string>, columns): StewardshipPerson` (the same field rules as `createStewardshipMonday().readPeople`: checkbox = text non-empty); `summarize(writes, { today, catchUpDays, maxSendsPerRun }) → { byStage: Record<string, number>, cleared: number, late: number, runs: number }` (`runs` = `ceil(sends / maxSendsPerRun)`).

Usage line: `MONDAY_API_TOKEN=... node scripts/stewardship-preview.mjs --config config/<env>.json [--from YYYY-MM-DD]`. `--from` is the stored cursor's next day if the operator has one (`npx wrangler d1 execute svbc-mailchimp-sync --remote --command "SELECT value FROM stewardship_state"`); without it, `windowFrom(null, catchUpFrom, today, catchUpDays)`. Read-only; prints the window, counts per stage, skipped no-gift/opt-out, `late` and `runs`; never an address. It can't see the ledger, so say in its output that counts are an upper bound (anyone already emailed is still counted).

- [ ] **Step 1: Write the failing lib tests:** `toPerson` maps a checked box to `true` and a blank one to `false`; `summarize` counts two day-of and one welcome, `late` 2 for dues before today−2, `runs` 2 with `maxSendsPerRun` 2.
- [ ] **Step 2: Run** `npm test -- scripts/stewardship-preview-lib.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Implement** the lib and the CLI (People read copied from `scripts/seed-member-emails-off.mjs`).
- [ ] **Step 4: Run** the lib test — PASS; then `MONDAY_API_TOKEN=$(…sandbox…) node scripts/stewardship-preview.mjs --config config/sandbox.json` from `mailchimp-sync/` (token from `monday-workers/.env.sandbox`) — Expected: prints counts, exits 0.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): add a read-only stewardship backlog preview`

---

### Task 5: Runbook and PR 1

**Files:**
- Modify: `docs/runbooks/stewardship-emails.md`, `mailchimp-sync/README.md` ("Stewardship emails")

- [ ] **Step 1: Runbook edits:** replace "How it behaves at launch" with the catch-up rule (latest due only, per-stage caps, `catchUpFrom`, cursor); add to "Turning it off": pause with `send: false` or `hold`, which catch up; `off` drops; add the preview step and the migration `0011` apply commands (sandbox then production, as step 7); add the new keys to the step 10 block.
- [ ] **Step 2: Run** `npm test`, `npm run typecheck`, `node ../scripts/check-log-safety.mjs --staged` — PASS.
- [ ] **Step 3: Commit** `docs(mailchimp-sync): document stewardship catch-up`
- [ ] **Step 4: Open PR 1** per `.github/pull_request_template.md`. Opener says it needs migrations `0011` and `0012` applied in production before the deploy (`npx wrangler d1 migrations apply svbc-mailchimp-sync --remote`), and to run the preview first.

---

### Task 6: Lapsed stage in the planner and config (PR 2)

**Files:**
- Modify: `src/stewardship/plan.ts`, `plan.test.ts`, `src/config.ts`, `src/types.ts`, `src/config.test.ts`, `config/svbc.json`, `config/sandbox.json`
- Modify: `src/stewardship/emails.ts` (only `StageKey` gains `'lapsed'`; copy is Task 7)

**Interfaces:**
- Produces: `StageKey` includes `'lapsed'`; `StewardshipLabels.lapsed`; plan options `lapsedStatusValue`, `lapsedDaysAfter`, `lapsedMaxDaysAfter`; a lapsed write has `kind: 'renewal'`, `stage: 'lapsed'`, `cycleKey` = Member Until, `due` = `M + lapsedDaysAfter`.

Rule: status = `lapsedStatusValue`, not Lifetime, no recurring gift, email, not Do Not Solicit, label ≠ `labels.lapsed`, and `M + lapsedDaysAfter ≤ today ≤ M + lapsedMaxDaysAfter` — **independent of `from`**. The lapsed label joins the renewal labels for the clear rule. Config: `labels.lapsed` required and distinct; `lapsedDaysAfter` integer 1–30; `lapsedMaxDaysAfter` integer > `lapsedDaysAfter`, ≤ 365; `lapsedStatusValue` non-empty string.

- [ ] **Step 1: Failing tests:**

```ts
it('sends lapsed 7 days after Member Until, whatever the window', () => {
  expect(stages(plan([person({ membershipStatus: 'Lapsed', memberUntil: '2026-11-10' })], { ...launch, from: '2026-11-29' }))).toEqual([['1', 'lapsed', '2026-11-17']]);
});
it('sends no lapsed before day 7 or after day 60', () => { /* M 2026-11-28 and M 2026-09-30 → [] */ });
it('sends lapsed once: not to someone already labelled lapsed', () => {});
it('skips a lapsed person who is Lifetime, recurring, Do Not Solicit, opted out or giftless', () => {});
it('clears a lapsed label after a renewal', () => { /* label lapsed, M a year out → clear */ });
it('sends no renewal reminder to a Lapsed status', () => {});
```

  Config tests for each new key's bounds.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement**; add `"lapsed": "Lapsed: 1 week after"` and the three keys to both config files. **Step 4: Run** `npm test`, `npm run typecheck` — PASS (Task 7's copy test still pending: give `STAGES` a placeholder entry only if typecheck demands it, replaced in Task 7).
- [ ] **Step 5: Commit** `feat(mailchimp-sync): plan the lapsed stewardship email`

---

### Task 7: Lapsed email copy

**Files:**
- Modify: `src/stewardship/emails.ts`, `src/stewardship/emails.test.ts`
- Modify: `docs/email-branding/stewardship/` (regenerated)

Stage entry: `key: 'lapsed'`, `slug: 'lapsed'`, `sequence: 'Lapsed: 1 week after'`, `campaign: 'membership-lapsed'`, `photo`: the file Felicia picks (crop to 1120 px, upload to the `svbc-email-images` bucket with a content-hash name as the runbook describes; until she picks, the PR stays draft), subject, preheader, band and body **exactly** as in the spec's "Draft copy for Felicia" (or her edited version), built from the existing helpers `p`, `strong`, `link`, `RENEW_BUTTON`, `panel('The Impact of Giving:', \`Explore ${WHY}\`, \`Discover ${PERKS}\`)`, `THANKS`, `ALONGSIDE`. The support line is `p(strong(link(SUPPORT, 'Your support today makes this work possible') + '.') + ' Renewing takes just a minute.')` (not `SUPPORT_TODAY`, which lacks the second sentence).

- [ ] **Step 1: Failing tests:** renders subject `We Miss You on the Road—Renew Your Support of SVBC`; body contains `ended on <strong>Dec 1, 2026</strong>` for that Member Until and the gift amount; links carry `utm_campaign=membership-lapsed`; contains `Already renewed?`; escapes a `<` in First Name.
- [ ] **Step 2: Run** `npm test -- src/stewardship/emails.test.ts` — FAIL. **Step 3: Implement.** **Step 4: Run** — PASS; then `node ../scripts/build-stewardship-emails.mjs` — writes six previews.
- [ ] **Step 5: Commit** `feat(mailchimp-sync): add the lapsed stewardship email`

---

### Task 8: Monday label, runbook and PR 2

- [ ] **Step 1: Sandbox first.** Add the `Lapsed: 1 week after` label to the 🔒 Stewardship Email column on sandbox People, then from `people-reclassification/`: `node scripts/match-people-columns.mjs --config config/sandbox.json` and `--apply` until it reports no difference. Deploy the sandbox (`npm run deploy:sandbox`) and run it against a sandbox item with status Lapsed, a gift, and Member Until 8 days ago; confirm the email at the sink and the label and timeline entry.
- [ ] **Step 2: Runbook:** the sixth email in the list, its label and the both-boards step, `utm_campaign=membership-lapsed`, the new config keys in the step 10 block, and the 2026-12-24 merge date.
- [ ] **Step 3: Run** `npm test`, `npm run typecheck`, `node ../scripts/check-log-safety.mjs --staged` — PASS. **Commit** `docs(mailchimp-sync): document the lapsed email`.
- [ ] **Step 4: Open PR 2 as draft.** Opener: before merging, Felicia approves the copy and photo, and the production label is added to both People boards (same match script, `config/svbc.json`); merge by 2026-12-24.
