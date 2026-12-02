# Stewardship Bounces Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `mailchimp-sync` reads Cloudflare Email Sending bounce and complaint events, adds a "Not delivered" timeline entry to the People item, and stops emailing a hard-bounced address until it changes.

**Architecture:** Each send stores the provider's message id and an HMAC fingerprint of the address on its ledger row. A new queue consumer matches an event to a ledger row, records it in a new D1 table and writes the timeline entry. The daily run drops planned sends whose current-address fingerprint (or item id, for a complaint) is in that table.

**Tech Stack:** Cloudflare Workers (TypeScript), D1, Queues event subscriptions, vitest. All commands run from `mailchimp-sync/`: `pnpm test -- <file>`, `pnpm run typecheck`, `node ../scripts/check-log-safety.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-01-stewardship-bounces-design.md`

## Global Constraints

- No email address is stored in D1 or written to a log. Reasons pass through `redactEmails` (`src/logSafe.ts`) and are capped at 400 characters.
- Fingerprint: `HMAC-SHA256(STEWARDSHIP_UNSUBSCRIBE_SECRET, "bounce:" + address.trim().toLowerCase())`, unpadded base64url.
- Kinds: `hard`, `soft`, `complaint`. A pause is a `hard` or `complaint` row (by address) or a `complaint` row (by item).
- Queue names: `mailchimp-sync-email-events`, `mailchimp-sync-email-events-sandbox`, each with `-dlq`. Subscription in production only.
- Event sender must equal `stewardship.email.from`, compared case-insensitively after taking the address out of `Name <address>`.
- The D1 record is written under write modes `on` and `off`; the Monday timeline write only under `on`; `hold`/`unknown` retry the batch.
- `src/flags.ts`, `src/monday/graphql.ts` and `src/monday/outage.ts` are byte-identical copies: do not edit them.
- Conventional commits, each ending `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`.

## Review Focus

1. The binding's `messageId` may not be the id the event carries (docs show `<…@domain>` from the REST API and `0101…-msg-…` in events): a bounce must still match. Task 3 falls back to the recipient's fingerprint.
2. An event for another Worker's email from the same domain must change nothing. Task 3 test.
3. The same event delivered twice must add one timeline entry. Task 3 test.
4. A person whose address was corrected after a hard bounce must be emailed again. Task 4 test.
5. A D1 failure reading the pauses must not email a paused address. Task 4 test.

---

### Task 1: Migration and D1 helpers

**Files:**
- Create: `migrations/0014_stewardship_bounces.sql`, `src/db/stewardshipBounces.ts`, `src/db/stewardshipBounces.test.ts`
- Modify: `src/db/stewardshipSends.ts`, `src/db/stewardshipSends.test.ts`

**Interfaces (produces):**
- `markSent(db, key: SendKey, nowISO: string, copyVersion: string, delivery?: { messageId: string | null; addressHash: string }): Promise<void>`
- `findSendByMessageId(db, messageId: string): Promise<SendRow | null>`
- `findRecentSendByAddressHash(db, addressHash: string, beforeISO: string, withinDays: number): Promise<SendRow | null>`: latest row in state `sent`/`written` with `sent_at` in `[beforeISO − withinDays, beforeISO + 1 hour]`.
- `type BounceKind = 'hard' | 'soft' | 'complaint'`
- `interface BounceRecord { eventId: string; itemId: string; stage: StageKey; cycleKey: string; addressHash: string; kind: BounceKind; reason: string | null; bouncedAt: string }`
- `recordBounce(db, record: BounceRecord): Promise<{ writtenAt: string | null }>`: `INSERT … ON CONFLICT (event_id) DO NOTHING`, then returns the stored row's `written_at`.
- `markBounceWritten(db, eventId: string, nowISO: string): Promise<void>`
- `readPauses(db): Promise<{ addressHashes: Set<string>; itemIds: Set<string> }>`

- [ ] **Step 1:** Write `0014_stewardship_bounces.sql`: `ALTER TABLE stewardship_sends ADD COLUMN message_id TEXT;` and `ADD COLUMN address_hash TEXT;`, indexes on both, and `CREATE TABLE stewardship_bounces` with the columns in the spec's "The bounce record" (primary key `event_id`, indexes on `address_hash` and `item_id`). Header comment in the style of `0010`.
- [ ] **Step 2:** Failing tests in the existing style of `stewardshipSends.test.ts`: `markSent` stores `message_id` and `address_hash`; `findSendByMessageId` returns the row and `null` for an unknown id; `findRecentSendByAddressHash` returns the latest of two rows, ignores a `failed` row and one sent 8 days before with `withinDays` 7. In `stewardshipBounces.test.ts`: `recordBounce` twice with one `eventId` leaves one row and returns the first `writtenAt`; `readPauses` puts a `hard` row's hash in `addressHashes` only, a `complaint` row in both sets, and a `soft` row in neither.
- [ ] **Step 3:** Run `pnpm test -- src/db/stewardshipSends.test.ts src/db/stewardshipBounces.test.ts`; expect the new tests to fail.
- [ ] **Step 4:** Implement. `SendRow` gains `messageId: string | null` and `addressHash: string | null`.
- [ ] **Step 5:** Run the same command; expect pass. Commit `feat(mailchimp-sync): ledger columns and table for stewardship bounces`.

### Task 2: Fingerprint and message id at send time

**Files:**
- Create: `src/stewardship/addressHash.ts`, `src/stewardship/addressHash.test.ts`
- Modify: `src/stewardship/send.ts`, `src/stewardship/send.test.ts`, `src/stewardship/run.ts`, `src/stewardship/run.test.ts`

**Interfaces:**
- Produces: `addressHash(secret: string, address: string): Promise<string>`; `sendStewardshipEmail(...)` now returns `Promise<string | null>` (the binding result's `messageId`, `null` when absent or blank).
- Consumes: `markSent(..., delivery)` from Task 1.

- [ ] **Step 1:** Failing tests: `addressHash('s', ' Pat@X.org ')` equals `addressHash('s', 'pat@x.org')`, differs from `addressHash('t', 'pat@x.org')`, and matches `/^[A-Za-z0-9_-]{43}$/`. `sendStewardshipEmail` returns the fake binding's `messageId`. In `run.test.ts`, after a successful send the ledger row has the fake's `message_id` and a 43-character `address_hash`.
- [ ] **Step 2:** Run those three test files; expect failures.
- [ ] **Step 3:** Implement; in `run.ts` compute the hash before the send (inside the existing render `try`, so a failure releases the claim) and pass `{ messageId, addressHash }` to `markSent`.
- [ ] **Step 4:** Run the three files, then `pnpm run typecheck`; expect pass. Commit `feat(mailchimp-sync): keep the message id and an address fingerprint with each stewardship send`.

### Task 3: Bounce consumer and queue wiring

**Files:**
- Create: `src/stewardship/bounces.ts`, `src/stewardship/bounces.test.ts`
- Modify: `src/index.ts`, `wrangler.jsonc`, `config/split.test.ts` (only if it enumerates queues), `../scripts/flags.mjs` and its test (only if `queuesFor` is a hardcoded list)

**Interfaces:**
- Produces: `consumeEmailEvents(messages: readonly Message<unknown>[], deps: BounceDeps, gate: BatchSkipContext): Promise<void>` with `BounceDeps { settings: StewardshipConfig | null; db: D1Database; monday: Pick<StewardshipRunMonday, 'createTimelineItem'>; secret: string; isOutage: (err: unknown) => boolean; now?: () => Date }`; `bounceEntry(settings, row: SendKey, kind: BounceKind, reason: string | null, at: string): TimelineEntry`.
- Consumes: Task 1 helpers, `addressHash`, `stewardshipCopy`, `redactEmails`, `retryDelaySeconds` and `runDisposition` from `src/flags.ts`, `outageHintSeconds` from `src/monday/outage.ts`.

Per message, in order: `settings === null` → ack. Type not `cf.email.sending.message.bounced`/`.complained`, or sender mismatch → ack. Missing `payload.eventId`, or missing both `payload.messageId` and `payload.recipient` → `console.warn` `stewardship-bounce-unparsed` with `Object.keys(payload)` only, ack. Find the row by `findSendByMessageId`; if none and `payload.recipient` is a string, by `findRecentSendByAddressHash(db, await addressHash(secret, recipient), eventTimestamp, 7)`. Still none → `message.retry({ delaySeconds: 60 })` while `message.attempts < 3`, else log `stewardship-bounce-unmatched` (event id only) and ack. Kind: `complaint`, else `payload.bounce.type === 'hard' ? 'hard' : 'soft'`. Reason: `redactEmails(payload.bounce?.reason ?? payload.delivery?.smtpResponse ?? '').slice(0, 400)`, `null` when empty. `recordBounce` with the ledger row's `addressHash` (fall back to the recipient's hash for a row from before Task 2). Then: `writtenAt` set → ack; gate `hold`/`unknown` → retry with `retryDelaySeconds(message.attempts)`; gate `off` → log `stewardship-bounce-would-write`, ack; `on` → `createTimelineItem(bounceEntry(...))`, `markBounceWritten`, log `stewardship-bounce-recorded` `{ itemId, stage, kind, eventId }`, ack. A thrown Monday or D1 error → log the error name, `message.retry({ delaySeconds: retryDelaySeconds(message.attempts, outageHintSeconds(err)) })`.

`bounceEntry` titles and content are the spec's "The timeline entry", verbatim; `(<reason>)` is omitted when the reason is `null`.

- [ ] **Step 1:** Failing tests, one per Review Focus line 1–3 and per branch above: matched by message id writes one entry titled `Not delivered: <subject>` and a `hard` row; id unknown but recipient fingerprint matches a send from 2 days earlier → matched; sender `other@bikesiliconvalley.org` → no row, no entry, acked; same event twice → one `createTimelineItem` call; `"Name" <MEMBERSHIP@bikesiliconvalley.org>` sender accepted; complained event → title `Reported as spam: <subject>`, kind `complaint`; `bounce.type` `soft` → kind `soft`; unmatched at attempts 1 → retried with 60, at attempts 3 → acked; payload without `eventId` → warn lists key names and no values; gate `off` → row written, no entry, acked; gate `hold` → retried, nothing written to Monday; Monday throws → row exists, `written_at` null, retried; no log line or stored reason contains `@`.
- [ ] **Step 2:** Run `pnpm test -- src/stewardship/bounces.test.ts`; expect failures.
- [ ] **Step 3:** Implement `bounces.ts`.
- [ ] **Step 4:** In `index.ts` `queue()`: route `queueName === 'mailchimp-sync-email-events'` to `consumeEmailEvents` (main queue) and, for its DLQ, log `stewardship-bounce-dead-letter` with the event id and ack. In `wrangler.jsonc` add the consumer for both environments (`max_retries: 100`, `retry_delay: 60`, `max_concurrency: 1`, `dead_letter_queue`) plus a DLQ consumer with `max_retries: 2`, mirroring the existing entries; no producer. Update `split.test.ts` / `flags.mjs` rosters if they list queues by name.
- [ ] **Step 5:** `pnpm test`, `pnpm run typecheck`, `node ../scripts/check-log-safety.mjs`, `node ../scripts/check-wrangler-configs.mjs`, and `node --test ../scripts` if `flags.mjs` changed; expect pass. Commit `feat(mailchimp-sync): consume Email Sending bounce and complaint events`.

### Task 4: Pause in the daily run

**Files:**
- Modify: `src/stewardship/run.ts`, `src/stewardship/run.test.ts`, `src/stewardship/staffPage.ts`

**Interfaces (consumes):** `readPauses`, `addressHash`. `StewardshipSummary` gains `skippedBounced: number`.

After `planStewardship` and before `sendOrder`, when not a dry run: read the pauses once. For each write with `kind !== 'clear'` and a non-null stage, drop it when `pauses.itemIds.has(itemId)` or `pauses.addressHashes.has(await addressHash(secret, write.email))`; count `skippedBounced`, log `stewardship-skipped-bounced` `{ itemId, stage }`. Dropped writes are not `deferred`. If `readPauses` throws: log `stewardship-pauses-read-failed`, drop every send (clears still run) and add them to `deferred` so the cursor holds. With both sets empty, skip the hashing.

- [ ] **Step 1:** Failing tests: a person with a `hard` row for their current address is not sent, `skippedBounced` is 1, no ledger claim, cursor advances; the same person after their address changes is sent (Review Focus 4); a second item sharing the paused address is skipped; a `complaint` row for the item skips it even with a new address; a `soft` row skips nothing; `readPauses` failing sends nothing, `deferred` equals the planned sends and the cursor is not written (Review Focus 5); a label clear still runs for a paused person.
- [ ] **Step 2:** Run `pnpm test -- src/stewardship/run.test.ts`; expect failures.
- [ ] **Step 3:** Implement; add one sentence to `staffPage.ts` beside the existing "Nobody is emailed at an address that bounces" line: a bounced address is paused until Personal Email is corrected.
- [ ] **Step 4:** `pnpm test` and `pnpm run typecheck`; expect pass. Commit `feat(mailchimp-sync): stop stewardship emails to a bounced address`.

### Task 5: Docs

**Files:** Modify `../docs/runbooks/stewardship-emails.md`, `README.md`, `../docs/superpowers/specs/2026-12-01-stewardship-bounces-design.md` (add the recipient-fingerprint fallback to "Matching a bounce to a send").

- [ ] **Step 1:** Runbook section "Bounces": the rollout order (migration `0014`; `wrangler queues create` for the four queues; `wrangler queues subscription create mailchimp-sync-email-events --source email.sending --events message.bounced,message.complained --zone-id <zone id> --domain bikesiliconvalley.org`; `node scripts/flags.mjs retention --env <env>`; then deploy), a totals query (`SELECT kind, count(*) FROM stewardship_bounces GROUP BY 1`), and releasing a pause (`DELETE FROM stewardship_bounces WHERE item_id = ?`).
- [ ] **Step 2:** README: the queue, the table, the pause rule and `skippedBounced`, beside the existing stewardship section.
- [ ] **Step 3:** Commit `docs(mailchimp-sync): bounce handling runbook and README`.
