# Stewardship emails from mailchimp-sync — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** mailchimp-sync sends the five stewardship emails itself, as "Silicon Valley Bicycle Coalition &lt;membership@bikesiliconvalley.org&gt;", with a member-mail-only unsubscribe, instead of setting a label for Monday Sequences.

**Architecture:** The daily cron keeps `planStewardship` as the decision. For each planned email it claims a D1 row, renders the email from a TypeScript copy module, sends it through the Cloudflare Email Service `send_email` binding, then writes the 🔒 Stewardship Email label and a People timeline entry. A new public route on a custom domain handles the unsubscribe, which ticks a new People checkbox, Member Emails Off.

**Tech Stack:** TypeScript Worker (Hono, D1, Vitest with `@cloudflare/vitest-pool-workers`), monday GraphQL through the copied transport, Cloudflare Email Service.

**Spec:** `docs/superpowers/specs/2026-11-29-stewardship-email-from-worker-design.md`

## Global Constraints

- From `membership@bikesiliconvalley.org`, name `Silicon Valley Bicycle Coalition`, reply-to `membership@bikesiliconvalley.org`; all three from config `stewardship.email`, never source.
- Subjects, exactly: `Welcome: day after` "You’re Making a Difference—Welcome to SVBC!"; `Welcome: 3 weeks` "Together, We’re Building a Community"; `Renewal: 3 weeks before` "Your Continued Support Makes Safer Streets Possible"; `Renewal: 1 week before` "Renew Your Support. Move Our Mission Forward."; `Renewal: day of` "Today, Your Support Moves Us Forward".
- Greeting "Hi {First Name}," and "Hi there," when First Name is blank.
- Footer link text "Unsubscribe from member emails". Headers `List-Unsubscribe: <https://…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
- Opt-outs that stop a send: Member Emails Off, Do Not Solicit, and the plan's existing rules (no gift, recurring gift, not Active, Lifetime). Mailchimp status does not.
- Never twice: one D1 row per `(item_id, stage, cycle_key)`; `cycle_key` = Member Since for welcomes, Member Until for renewals.
- Write switch `mailchimp-sync:writes`: `off` = log `stewardship-would-send`, no D1 row, no send; `hold`/`unknown` = skip; `on` = send.
- No email address in any log line (`node scripts/check-log-safety.mjs`).
- Sandbox: `send_email` locked to `sandbox@bikesiliconvalley.org` by `allowed_destination_addresses` and by the wrapper `sandboxEmailBinding`; `config/split.test.ts` checks both.
- SVBC values in `config/*.json`; the copy lives in one place (`mailchimp-sync/src/stewardship/emails.ts`).

## Review Focus

- A person whose First Name, Last Gift Amount or Member Until has odd text ("1,250.00", a date already past) — the email still renders sensibly. Test in Task 2.
- A run that dies after `EMAIL.send` and before `markSent` — the next run must not resend. Test in Task 4 (`pending` row = never retried).
- Mail scanners fetching the unsubscribe URL — a `GET` must not unsubscribe. Test in Task 6.
- A forged or truncated token, or one for another item — `POST` must refuse and change nothing. Test in Task 6.
- Production deploy before launch — no label and no email until `stewardship` is set at launch. Covered by Task 1's config and its test.

---

### Task 1: Stop production labels until launch

**Files:**
- Modify: `mailchimp-sync/config/svbc.json` (`"stewardship": null`)
- Modify: `mailchimp-sync/config/split.test.ts`

- [ ] **Step 1:** Add test `it('production stewardship stays off until launch', …)` asserting `production.stewardship === null`. Run `cd mailchimp-sync && npm test -- config/split.test.ts`; expect FAIL.
- [ ] **Step 2:** Set `"stewardship": null` in `config/svbc.json`. Keep the removed block in the runbook (Task 8 updates it). Run the test; expect PASS. Run `npm test` and `npm run typecheck`.
- [ ] **Step 3:** Commit `fix(mailchimp-sync): keep production stewardship off until the Worker sends`. This task ships as its own PR first, before the rest.

### Task 2: The email copy module

**Files:**
- Create: `mailchimp-sync/src/stewardship/emails.ts`, `emails.test.ts`
- Create: `mailchimp-sync/src/stewardship/format.ts`, `format.test.ts`
- Modify: `scripts/build-stewardship-emails.mjs`, `scripts/build-stewardship-emails.test.mjs` (import the Worker module through Node type stripping, as CLAUDE.md describes; keep writing `docs/email-branding/stewardship/*.html` as previews with sample values)
- Modify: `.github/workers.json` (if the script's test path needs `mailchimp-sync/src/stewardship/**` in `extraPaths`)

**Interfaces:**
- Produces: `type StageKey = 'welcomeDayAfter' | 'welcome3Weeks' | 'renewal3Weeks' | 'renewal1Week' | 'renewalDayOf'`
- Produces: `interface EmailValues { firstName: string; lastGiftAmount: string; memberUntil: string; unsubscribeUrl: string }`
- Produces: `renderStewardshipEmail(stage: StageKey, values: EmailValues): { subject: string; html: string; text: string }`
- Produces (format.ts): `formatGiftAmount(text: string): string` (moved from plan.ts, returns `'1,250.00'` style without `$`, `''` when no gift) and `formatMemberUntil(iso: string): string` (`'2026-08-12'` → `'Aug 12, 2026'`, UTC).

- [ ] **Step 1: Tests.** In `emails.test.ts`, for each stage: `subject` equals the Global Constraints string; `html` contains `Hi Jordan,` for `firstName: 'Jordan'` and `Hi there,` for `''`; the welcome-day-after html contains `$50.00` for `lastGiftAmount: '50'`; renewal html contains `Aug 12, 2026` for `memberUntil: '2026-08-12'`; html contains exactly one `>Unsubscribe from member emails</a>` whose `href` is the given `unsubscribeUrl`; `html` contains no `{pulse.` and no `data-unsubscribe`; every `bikesiliconvalley.org` link ends with the stage's `utm_campaign` (`new-member-welcome-1`, `new-member-welcome-2`, `membership-renewal-3wk`, `membership-renewal-1wk`, `membership-renewal-dayof`); `text` contains the greeting, the gift or date, and the unsubscribe URL; HTML-special characters in `firstName` (`<b>&`) are escaped. In `format.test.ts`: `formatGiftAmount('1,250.00') === '1,250.00'`, `('$50') === '50.00'`, `('0') === ''`; `formatMemberUntil('2026-08-12') === 'Aug 12, 2026'`, `('') === ''`.
- [ ] **Step 2:** Run `npm test -- src/stewardship/emails.test.ts src/stewardship/format.test.ts`; expect FAIL (module missing).
- [ ] **Step 3:** Port `scripts/build-stewardship-emails.mjs`'s `EMAILS` and `renderEmail` into `emails.ts`, with the merge values substituted and escaped (`escapeHtml` copied from `dtd-sync/src/email/escapeHtml.ts`), the footer anchor as a plain link to `unsubscribeUrl`, and a text part built from the same paragraphs. Move `formatGiftAmount` from `plan.ts` to `format.ts` and import it back into `plan.ts`.
- [ ] **Step 4:** Rewrite the script to import `renderStewardshipEmail` and write previews with `{ firstName: 'Jordan', lastGiftAmount: '50', memberUntil: '2027-01-15', unsubscribeUrl: 'https://email.bikesiliconvalley.org/stewardship/unsubscribe?t=sample' }`; update its test to compare committed files with fresh output. Regenerate the five files.
- [ ] **Step 5:** `npm test`, `npm run typecheck` (mailchimp-sync) and `node --test scripts/build-stewardship-emails.test.mjs` pass. Commit `feat(mailchimp-sync): stewardship email copy as a Worker module`.

### Task 3: Opt-outs and the data the emails need

**Files:**
- Modify: `mailchimp-sync/src/types.ts` (`StewardshipConfig`), `src/config.ts`, `src/config.test.ts`
- Modify: `mailchimp-sync/src/stewardship/plan.ts`, `plan.test.ts`, `run.ts` (`readPeople` only), `run.test.ts`
- Modify: `mailchimp-sync/config/sandbox.json`

**Interfaces:**
- Produces: `StewardshipConfig.columns` gains `firstName: string` and `memberEmailsOff: string`; loses nothing. `StewardshipConfig` loses `renewalOptOutTag`, `renewalInterest`, `welcomeInterest`; gains `email: { from: string; fromName: string; replyTo: string; unsubscribeBaseUrl: string; sandboxSink: string | null }` and `maxSendsPerRun` (renamed from `maxWritesPerRun`).
- Produces: `StewardshipPerson` gains `firstName: string`, `memberEmailsOff: boolean`. `StewardshipWrite` gains `stage: StageKey`, `cycleKey: string`, `firstName: string`, `lastGiftAmount: string`, `memberUntil: string` (empty for `clear`). `StewardshipPlan` gains `skippedOptOut: number`.

- [ ] **Step 1: Tests.** plan: a due renewal with `memberEmailsOff: true` yields no write and `skippedOptOut: 1`; a due welcome likewise; a renewal write carries `stage: 'renewal1Week'`, `cycleKey` equal to Member Until and the person's values; a welcome write's `cycleKey` equals Member Since; clearing after a renewal still works with `memberEmailsOff: true`. config: a `stewardship` block without `columns.memberEmailsOff`, `columns.firstName` or `email.from` fails; `email.from` must contain `@`; `unsubscribeBaseUrl` must start with `https://`; a block still carrying `renewalOptOutTag`, `renewalInterest` or `welcomeInterest` fails with a message naming the key, so a stale config can't look valid. run: `readPeople` maps the two new columns (checkbox text non-empty = true).
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement. Remove `checkMember`, `MailchimpMember`, `createMemberReader` and the `readMember` dependency (and their tests and the `index.ts` wiring). Fill `config/sandbox.json`'s new keys (sandbox column ids from the sandbox People board; `sandboxSink: "sandbox@bikesiliconvalley.org"`; production keeps `null` until launch per Task 1).
- [ ] **Step 4:** `npm test` and `npm run typecheck` pass. Commit `feat(mailchimp-sync): member-mail opt-out replaces the Mailchimp check`.

### Task 4: The never-twice ledger

**Files:**
- Create: `mailchimp-sync/migrations/0010_create_stewardship_sends.sql`
- Create: `mailchimp-sync/src/db/stewardshipSends.ts`, `stewardshipSends.test.ts`

**Interfaces:**
- Produces: `type SendState = 'pending' | 'sent' | 'failed' | 'written'`
- Produces: `claimSend(db, key: SendKey, nowISO): Promise<'claimed' | 'exists'>` — inserts `pending` (attempts 1) or, for an existing `failed` row with attempts < 3, flips it to `pending` and increments attempts; anything else returns `'exists'`.
- Produces: `markSent(db, key, nowISO)`, `markFailed(db, key, error: string)`, `markWritten(db, key, nowISO)`, `releaseClaim(db, key)` (deletes a `pending` row claimed this run when the send was classified `stop`), `unwrittenSends(db, limit): Promise<SendRow[]>` (state `sent`), `stuckSends(db): Promise<SendRow[]>` (state `pending`, older than 1 hour).
- `interface SendKey { itemId: string; stage: StageKey; cycleKey: string }`

- [ ] **Step 1: Tests** against the D1 test binding: a second `claimSend` for the same key returns `'exists'`; a different `cycleKey` claims; `failed` with attempts 1 re-claims, attempts 3 does not; `markSent` then `unwrittenSends` returns it; `markWritten` removes it from `unwrittenSends`; a `pending` row is never re-claimed; `releaseClaim` deletes only `pending`.
- [ ] **Step 2:** Run; FAIL. **Step 3:** Migration with primary key `(item_id, stage, cycle_key)`, columns `state`, `attempts`, `error`, `created_at`, `sent_at`, `written_at`; implement the store. **Step 4:** PASS, commit `feat(mailchimp-sync): ledger for stewardship sends`.

### Task 5: Sending

**Files:**
- Create: `mailchimp-sync/src/stewardship/send.ts`, `send.test.ts`
- Create: `mailchimp-sync/src/email/sendErrors.ts` (copy of `dtd-sync/src/outreach/sendErrors.ts`), `src/email/sandboxBinding.ts` (copy of `dtd-sync/src/email/sandboxBinding.ts`), with their tests copied
- Modify: `mailchimp-sync/wrangler.jsonc` (`send_email: [{ "name": "EMAIL" }]`; sandbox with `allowed_destination_addresses: ["sandbox@bikesiliconvalley.org"]`), `src/types.ts` (`Env.EMAIL: SendEmail`, `Env.STEWARDSHIP_UNSUBSCRIBE_SECRET: string`), `config/split.test.ts` (sink checks as in `dtd-sync/config/split.test.ts`)

**Interfaces:**
- Consumes: `renderStewardshipEmail`, `unsubscribeUrl` (Task 6 produces `unsubscribeToken`; this task takes the finished URL as a parameter to stay independent).
- Produces: `sendStewardshipEmail(binding: SendEmail, email: StewardshipConfig['email'], to: string, rendered: { subject: string; html: string; text: string }, unsubscribeUrl: string): Promise<void>` — sets `from: { email, name }`, `replyTo`, and the two List-Unsubscribe headers.

- [ ] **Step 1: Tests** with a fake binding: the message has `from.name === 'Silicon Valley Bicycle Coalition'` (from config), `replyTo`, `headers['List-Unsubscribe'] === '<' + url + '>'`, `headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click'`, both `html` and `text`; split test: sandbox `sandboxSink` equals `allowed_destination_addresses[0]`, production has no `allowed_destination_addresses`.
- [ ] **Step 2–4:** FAIL, implement, PASS. Commit `feat(mailchimp-sync): send stewardship email through Email Service`.

### Task 6: Unsubscribe

**Files:**
- Create: `mailchimp-sync/src/stewardship/unsubscribe.ts`, `unsubscribe.test.ts`
- Modify: `mailchimp-sync/src/index.ts` (mount routes), `wrangler.jsonc` (production `routes: [{ "pattern": "email.bikesiliconvalley.org", "custom_domain": true }]`; sandbox `routes: []`)

**Interfaces:**
- Produces: `unsubscribeToken(secret: string, itemId: string): Promise<string>` (HMAC-SHA256, base64url, `itemId.mac`), `verifyUnsubscribeToken(secret, token): Promise<string | null>` (item id or null, constant-time compare), `unsubscribeUrl(baseUrl, token): string`.
- Produces: `createUnsubscribeApp(deps: { secret: string; setMemberEmailsOff(itemId: string): Promise<void> }): Hono` with `GET /stewardship/unsubscribe` and `POST /stewardship/unsubscribe`.
- Produces on the Monday side (in `run.ts`'s `createStewardshipMonday`): `setMemberEmailsOff(settings, itemId): Promise<void>` (checkbox `{ checked: 'true' }`).

- [ ] **Step 1: Tests.** Token round-trips; a token with a changed id, a truncated mac or another secret returns null. `GET` with a valid token returns 200 with a form and does **not** call `setMemberEmailsOff`; `GET`/`POST` with a bad token returns 400 and doesn't call it; `POST` (form or one-click body `List-Unsubscribe=One-Click`) with a valid token calls it once and returns 200 with "You won't get member emails from SVBC. You'll still get the newsletter if you're subscribed."; a failed Monday write returns 503 and the page says to try again. The page uses design-system colours (`#F0EBE8` wrap, `#303030` text) and no external fonts.
- [ ] **Step 2–4:** FAIL, implement, PASS. Rate-limit the routes with the existing `REQUEST_RATE_LIMITER`. The write switch: under `hold`/`unknown`, `POST` returns 503 (try again later); under `on` and `off` it writes (an opt-out is never dropped because sending is off). Test all three.
- [ ] **Step 5:** Commit `feat(mailchimp-sync): member-mail unsubscribe page`.

### Task 7: The run

**Files:**
- Modify: `mailchimp-sync/src/stewardship/run.ts`, `run.test.ts`, `src/index.ts`
- Modify: `mailchimp-sync/src/types.ts` (`StewardshipConfig.timelineActivityId: string`)

**Interfaces:**
- Consumes: Tasks 2–6.
- `StewardshipDeps` becomes `{ settings; monday: StewardshipMonday & { createTimelineItem(entry: TimelineEntry): Promise<string> }; db: D1Database; email: SendEmail; unsubscribeSecret: string; isOutage; now? }`.
- `StewardshipSummary` replaces `optedOut` with `skippedOptOut` and adds `sent`, `rejected`, `stuck`, `repaired`.

- [ ] **Step 1: Tests** (fake Monday, fake binding, real D1): under `on`, a planned renewal claims, sends once, marks `sent`, writes the label and one timeline entry (title = subject, summary = stage label), then `written`; a second run the same day sends nothing; a `rejected` send marks `failed` and the label is not written; a `stop` error releases the claim, stops the run, and costs no attempt; an `unknown` error leaves `pending`, stops the run, and later runs log `stewardship-stuck` with the item id and never resend; a label write that throws after a send leaves `sent`, and the next run repairs it (label + timeline) without sending; under `off`, logs `stewardship-would-send` and touches neither D1 nor the binding; `clear` writes still only write the label; no log line contains `@`; at most `maxSendsPerRun` sends.
- [ ] **Step 2–4:** FAIL, implement, PASS. Wire in `index.ts`: the sandbox environment wraps `env.EMAIL` with `sandboxEmailBinding(env.EMAIL, settings.email.sandboxSink)`.
- [ ] **Step 5:** `npm test`, `npm run typecheck`, `node scripts/check-log-safety.mjs`. Commit `feat(mailchimp-sync): send the stewardship emails`.

### Task 8: Seeding, columns and docs

**Files:**
- Create: `mailchimp-sync/scripts/seed-member-emails-off.mjs`, `seed-member-emails-off.test.mjs`
- Modify: `mailchimp-sync/README.md`, `docs/runbooks/stewardship-sequences.md` (rename to `stewardship-emails.md` and leave a one-line pointer), `docs/manual/workers/mailchimp-sync.md`, `CLAUDE.md` (one line under operator tools for the seed script)

- [ ] **Step 1:** Seed script test: given Mailchimp members (fixtures) and People items, it plans Member Emails Off for members tagged `renewal-opt-out` or with Renewal Reminders (`986d6c84bf`) unticked, matched by Personal Email; dry run by default, `--apply` writes; output is counts and item ids only.
- [ ] **Step 2–3:** FAIL, implement, PASS.
- [ ] **Step 4:** Docs. Runbook: setup in order — DNS backup; onboard `bikesiliconvalley.org` in Email Sending, checking `_dmarc`, apex SPF and MX are unchanged; test send with SPF/DKIM/DMARC pass at Gmail and iCloud; custom domain `email.bikesiliconvalley.org` and its SBFM skip rule (memory note "Cloudflare zone SBFM skip rule"); `wrangler secret put STEWARDSHIP_UNSUBSCRIBE_SECRET`; add **Member Emails Off** (checkbox) to People, then `people-reclassification/scripts/match-people-columns.mjs --apply`; apply migration 0010; run the seed script; Felicia's approval; set `stewardship` in `config/svbc.json` with the full block; deploy; sandbox test to staff; retire the Sequences. README: replace the Sequences description, list the new config keys, secret, binding, route and log lines.
- [ ] **Step 5:** Commit `docs(mailchimp-sync): stewardship emails sent by the Worker`.
