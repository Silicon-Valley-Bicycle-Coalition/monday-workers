# donation-rollups

**Staff UAT script:** [`docs/uat/donation-rollups.md`](../docs/uat/donation-rollups.md) — what a non-technical tester can try in the sandbox and what they should see. Keep it in step with this README.

**Status (2026-11-02):** the sandbox config targets the **CRM Sandbox v4** workspace (18210301)
since 2026-10-28 (4fe2c97, [GL!251](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/merge_requests/251)). The production config was filled 2026-11-01 from
`salesforce-import`'s production load (1526652; Donor Roll Call board added 2026-11-02, fdba786);
this repo doesn't record a production deploy yet. The sandbox is one workspace (CRM Sandbox v4) since 2026-11-11; every Worker's `config/sandbox.json` names the v4 boards. Older history follows.
**Running as `svbc-donation-rollups-sandbox` since the 2026-09-20 move onto the sandbox
environment** (`pnpm run deploy:sandbox`; own D1 `svbc-donation-rollups-sandbox`, queues
`donation-rollups-recompute-sandbox` and `-sandbox-dlq`, secrets under `--env sandbox`; the
production name `svbc-donation-rollups` is retired until cutover — sandbox design §9). The move:
D1 created and migrations 0001–0007 applied, every table copied from `svbc-donation-rollups` with
counts verified equal (37,367 links, 37,367 gifts, 3,838 pending, 1,349 baseline rows, 18
summaries, 30 runs, 12 owner recomputes), secrets set, deployed, both Donations-board webhooks
pruned and re-subscribed at the `…-sandbox` URL by `scripts/setup-webhooks.mjs`, one recompute
proven end to end on the new Worker (donor 12896376818 unchanged at This Year 200 / 4), no rows
newer than the snapshot in the old D1, and the old Worker deleted (its consumer bindings on both
queues removed first — Cloudflare refuses to delete a consumer Worker). Its D1 and queues
survive for the cutover deploy. One finding: the ~300,000 row writes of the copy went through
`wrangler d1 execute --file` without hitting the Free tier's 100k/day cap — that cap has only
ever bitten Worker-binding writes here, so the operational finding below still stands.
**Repointed at the single archive-in-place Donations board ("sandbox v2"), 2026-08-31** —
config now targets ONE Donations board (id `18428131791`, with a real `fiscalYear` column at
last) plus the three v2 owner boards, replacing the 9-era-board layout that docs/20 in the
private planning repo retired. D1 re-bootstrapped from `salesforce-import`'s run artifacts
(37,286 donation→owner links — see `scripts/bootstrap-links-from-artifacts.mjs` and "Why the
bootstrap reads artifacts now" below), owner boards provisioned with the full 12-column rollup
set (`scripts/setup-owner-columns.mjs`). Webhooks drop from 18 subscriptions to 2
(`create_item` + `change_column_value` on the one board, shared secret in the URL; Monday signs
only app-created webhooks, see "APIs & auth"); subscribe/prune via `scripts/setup-webhooks.mjs` after deploying the
Worker with the matching `MONDAY_WEBHOOK_SECRET`. **Scoped entirely to the CRM Sandbox** —
every board id in `config/sandbox.json` is a sandbox board,
not a production one (production doesn't exist yet; real cutover is October — `config/svbc.json`
is the production placeholder file until then), so nothing this Worker does can touch live donor
data. The era-board deployment was verified end-to-end 2026-08-25 (webhook → D1 → queue →
consumer → Monday fetch → recompute → write-back, correct cross-board totals); re-verify the
same flow against the v2 board after the webhook cutover.

**Archived donations and this Worker:** most gifts on the v2 board are archived in place.
Archived items reject all writes and their `board_relation` columns read empty, but they remain
readable by id — which is exactly what the recompute path does (`items(ids: [...])`), so
historical gifts still count. Corollary: `donation_links` rows for archived donations can never
be re-derived from Monday — the importer's artifacts are their only source (docs/20).

**When a gift leaves an owner (issue [GL#26](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/26)).** An empty Donor link means one of three things, and
the consumer asks Monday for the item's `state` to tell them apart:

- **Archived:** the gift still counts. The D1 owner is used as before.
- **Deleted, or active with the link cleared:** the gift no longer counts for anyone. Its
  `donation_links` row is dropped, the `gifts` row is soft-removed (`removed_at`, migration 0008),
  and the owner it left is recomputed. Every total and projection ignores removed rows. A restore
  or re-link clears `removed_at` on the next recompute, with provenance intact.
- **Moved to a different owner:** `upsertLink` returns the previous owner. The consumer queues an
  owner-keyed recompute for it (`RecomputeQueueMessage.ownerItemId`), which is never coalesced.
  The recompute is queued, not run inline, to stay inside the per-invocation subrequest
  budget `max_batch_size` is sized for.

**When an active gift's Date is cleared** (a gift entered as Received, then corrected to Pledged),
the gift keeps its owner but counts for nothing until it has a Date again, whatever its Status says.
The recompute leaves it out of Lifetime Giving and soft-removes its `gifts` row (`removed_at`), so
it also leaves Gift History, the Gift Ledger JSON, membership activity, the affiliation and
Organizational Giving totals it fed, the annual summaries, the ledger's side of the roll call and
the year-end archive's work list. Its `donation_links` row stays, so setting a Date restores the row with its
provenance. Only an active item whose Date cell came back empty is removed. An archived gift, one
Monday didn't return, one with only its Amount blank, and one that read back without the Date
column keep their stored row. As with a deleted gift, membership dates already written to the
donor's record aren't pulled back.

Deletes only arrive if the board is subscribed to `item_deleted`, so `scripts/setup-webhooks.mjs`
now also subscribes `item_deleted`, `item_archived` and `item_restored`. Re-run it once on
existing boards; it only adds the missing subscriptions.

**Deploy order for [GL#26](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/26):** apply `0008_gifts_removed_at.sql` to the remote D1 database
(`wrangler d1 migrations apply svbc-donation-rollups --remote`) **before** merging. `refreshFacts`
and every ledger total name `removed_at`, so an unmigrated database breaks every consumer message
the moment the build goes live, the same hazard as 0007 below. Then re-run `setup-webhooks.mjs`.

**Migration 0015 (issue [GL#90](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/90))** only adds indexes (for the requeue duty's `listStuck` and the
sponsorships backfill's scan); no code depends on it, so it can go before or after the deploy.
Apply it with the same `migrations apply` command.

**Priority:** Post-migration, non-blocking — the initial correct values ship as part of
`salesforce-import`'s one-time load; this Worker is what keeps them from going stale afterward.
**Owner:** David (decided 2026-10-09).
**Stack:** Hono + TypeScript + D1 + Cloudflare Queue (`npm create cloudflare@latest`).

## Status and verification — operational findings, 2026-09-17

Two problems were investigated read-only on 2026-09-17 (D1 via `wrangler d1 execute --remote`,
Cloudflare GraphQL analytics via the wrangler OAuth token, Monday `activity_logs`). Findings and
the proposed fixes; nothing on the sandbox was changed.

### 1. 2,865 `pending_recomputes` rows stuck in `queued` — D1 Free-tier daily write cap

**What the rows are.** They are not one flood but two, and neither is the migration load you'd
guess from the timestamps:

| Window (UTC) | Monday events on the Donations board | Pending rows | Outcome |
| --- | --- | --- | --- |
| 2026-09-03 19:19–19:21 | 3,753 `update_column_value` on a temporary text column (`text_mm6v2fvg`, created then deleted the same minute — a throwaway bulk write, not a rollup input) | 3,427 (602 written, 3 failed, 2,822 queued) | consumer stalled 20:09 |
| 2026-09-09 01:34–01:45 | 402 items: 77 `create_pulse` + 325 `board_relation` updates (the sandbox v2 load) | 401 (358 written, 43 queued) | consumer stalled 01:58 |

Every queued row has `owner_item_id NULL` and no `written_at`: the consumer never got far enough
to record anything, not even `failed`. The 3 `failed` rows carry
"Too many subrequests by single Worker invocation" (the 50/invocation Free-plan budget, shared by
every message in a batch).

**Root cause — D1's Free-tier daily row-write limit, enforced since 2026-09-01.** Cloudflare began
failing D1 queries on Workers Free accounts that exceed 100,000 rows written per day on
2026-09-01 (changelog "D1 enforces free tier daily query limits"; error text "Your account has
exceeded D1's free tier daily row write limit… wait until tomorrow (midnight UTC)"). This
account was on Workers Free at the time (it's on Workers Paid now, confirmed 2026-09-29). D1 analytics for this database:

| Day | Rows written | Write queries | Consumer invocations |
| --- | --- | --- | --- |
| 2026-08-31 (bootstrap, pre-enforcement) | 298,611 | 149 | fine |
| 2026-09-03 | 133,084 | 49,022 | 4,618 ok · 74 exceededResources · 1,437 threw |
| 2026-09-09 | 139,070 | 47,499 | 629 ok · 108 threw |

The minute-level signature is unambiguous on both days: rows written run at 1–5k/min while the
consumer works, then drop to **zero** (09-03 at 20:09, 09-09 at 01:58) while every queue
invocation flips to `scriptThrewException` at 25–50/min until the backlog has burned its
retries (09-03 20:09–20:39; 09-09 01:58–02:01). Once D1 rejects writes, `processRecomputeBatch`'s
catch block calls `pendingStore.updateStatus(…, 'failed')`, which is itself a D1 write, so the
exception escapes the loop, the whole batch is retried, and after `max_retries: 3` the messages
land in `donation-rollups-recompute-dlq`. The DLQ had **no consumer** (until fix 5), so there
was nothing to read or replay from it (`wrangler queues info donation-rollups-recompute-dlq`:
0 producers, 0 consumers). The D1 rows were never touched again.

**Queue retention, corrected 2026-09-18.** Both donation-rollups queues were created on 08-25
with a `message_retention_period` of **1 day**, not the 4-day default this section first
assumed (the main queue's settings were never modified after creation; the funraise-sync queues
created 09-18 show the 4-day default). And the platform evidently does not delete an expired
message until it tries to deliver it: when the fix-5 consumer first attached, ~2,700 messages
from the 09-03/09-09 floods — two weeks past a 1-day retention — were dropped in that minute,
while ~300 from the previous day were delivered. So for three weeks the DLQ's contents were
simply unobservable. Settings since 2026-09-18 21:00 UTC: DLQ retention **14 days** (the
maximum — a safety net if delivery is ever paused or the consumer breaks), main queue **4 days**
(fix 4 can defer a quota-hit message up to 12 h, and a second deferral would have crossed a
1-day retention and been dropped before its retry):

```sh
pnpm exec wrangler queues update donation-rollups-recompute-dlq --message-retention-period-secs 1209600
pnpm exec wrangler queues update donation-rollups-recompute --message-retention-period-secs 345600
```

**Why one flood writes 100k+ rows.** Nothing else wrote to D1 on either day (every 09-03/09-09
row in `gifts` and `donation_links` has `source = 'webhook'`). The volume is the consumer's own
amplification: `giftsStore.refreshFacts` upserts **every** gift of the owner on every recompute
(~3 rows written per gift: row + `idx_gifts_owner` + `idx_gifts_fy`), and a bulk edit that
touches all of a big owner's donations recomputes that same owner once per donation. The top
owners hold 619 and 557 gifts, so one of their recomputes is ~1,800 rows written; the 09-03
flood repeated that dozens of times per owner. The 2,865 stuck rows map (via `donation_links`)
to 1,349 owners.

**Secondary cause, same days:** 74 consumer invocations on 09-03 died with `exceededResources`
(Free-plan CPU/memory limit) between 19:45 and 20:08, each after its D1 writes landed but before
the status update — the same big-owner recomputes. Those messages also retried into the DLQ.

**Impact on rollups: none detected.** The 09-03 bulk write was to a column this Worker does not
read, and the nightly reconcile (`custodian_runs`, every night 09-08 → 09-17) reports zero
Lifetime Giving or Gift Ledger JSON mismatches across all 6,887 owners. The stuck rows are
bookkeeping debt, and a warning that the next real flood (production cutover, a Funraise
backfill) would silently lose recomputes the same way.

**Proposed fix (not yet applied):**

1. ~~**Workers Paid is the decisive fix.**~~ **Done — the account is on Workers Paid (Project
   Galileo, confirmed 2026-09-29):** D1 has no daily write cap (50M rows written/month are
   included, then $1 per million), CPU goes to 30 s by default, subrequests to
   10,000/invocation. Everything below is hardening that is worth doing regardless — more so
   now that a flood costs money instead of stalling.
2. ~~**Stop rewriting unchanged gifts.**~~ **Done (branch `fix/rollups-diff-only-refresh-facts`):**
   `refreshFacts` now reads the stored facts for the gifts it was handed (one `IN (…)` query per
   100 ids) and upserts only the new or changed ones, returning `{ changed }`; the consumer logs
   "N of M gift facts changed" when N > 0. A recompute of an owner whose history is already
   right costs reads, not rows written — O(changed gifts) instead of O(gifts). An absent
   `giftType` still means "keep stored" and is not a change.
3. ~~**Coalesce redundant recomputes per owner.**~~ **Done (branch `feat/rollups-owner-coalescing`,
   migration 0006 — apply to the sandbox D1 before deploying):** `owner_recomputes` records, per
   owner, when a successful recompute *fetched* Monday and when its write landed. A message is
   coalesced (pending row marked `written`, no fetch, no write) only when **both** hold: the
   owner's last fetch is at/after the pending row's `received_at` (fetch time, not completion —
   a recompute that started before the edit read stale data), **and** this donation's link
   already existed unchanged before that fetch (a recompute only reads the donations D1 links
   to the owner at that moment, so a new or re-owned link can't have been covered — the sketch
   above missed this). `upsertLink` became diff-aware for that check and now costs no write
   when unchanged. The row is recorded only after the owner write *and* the gift term stamps,
   so a partial failure retries in full instead of being coalesced away. A 3,700-webhook flood
   now costs ~1 recompute per owner plus two Monday reads and three small D1 ops per skipped
   message; the consumer logs each coalesced donation.
4. ~~**Make D1 outages retry later instead of burning the DLQ.**~~ **Done (branch
   `fix/rollups-d1-quota-retry`):** the consumer's `failed` status write is guarded so a D1 error
   there can no longer escape the batch loop; a D1 daily-quota error (`src/consumer/quota.ts`
   matches D1's fixed "exceeded D1's free tier daily row read/write limit" text) retries the
   message with `delaySeconds` to the next midnight UTC (capped at Queues' 12 h — a message
   further out comes back once mid-way, fails without touching Monday, and defers again), and
   once one message in a batch hits it the rest of that batch is deferred to the same moment
   without any Monday calls. Monday rate-limit and complexity-budget errors get the same
   batch-wide deferral (issue [GL#27](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/27)): `delaySeconds` of 60 s doubling per delivery attempt, never
   less than Monday's `retry_in_seconds` / `Retry-After` hint, capped at 12 h; a
   `DAILY_LIMIT_EXCEEDED` with no hint defers to midnight UTC (Monday's daily reset) exactly like
   the D1 quota. A message deferred behind a failing batch sibling still spends one of its own
   retries (either path); if that exhausts them it lands in the DLQ, is marked `failed` there,
   and can be re-driven. Other errors still retry immediately. `max_batch_size` is 2: D1
   queries count against the 50-subrequest budget and a full recompute costs ~16–26, so two
   worst-case recomputes fit and three don't (the default 10 is what produced the three
   "Too many subrequests" rows). Raised to 10, with `max_concurrency` 3, on Workers Paid
   (cap 1,000) on 2026-10-28; `cloudflare.config.ts` has the sizing and the sandbox measurements.
   Concurrency > 1 needs the per-owner lease (migration `0010_owner_leases.sql`, see "Concurrent
   gifts"): apply it to each remote D1 **before** deploying a build that takes the lease, or every
   recompute fails on the missing table.
5. ~~**Give the DLQ a consumer … add a custodian duty `requeue-stuck`.**~~ **Done (branch
   `feat/rollups-dlq-requeue`):** the Worker now also consumes `donation-rollups-recompute-dlq`
   (`src/consumer/processDeadLetters.ts`): a dead message marks its pending row `failed` with
   `dead-lettered after retries: <last consumer error>` and each batch posts one alert on
   `custodian.alertItemId` naming the donations, so a dead message is visible in D1 and on
   Monday instead of expiring unseen. Nothing is re-driven from there — a dead-lettered row is a
   human's signal; `scripts/redrive-pending.mjs --status failed` is the tool once the cause is
   fixed. The nightly custodian duty **`requeue`** (also `POST /custodian/run/requeue`)
   re-enqueues `queued`/`received` rows older than 24 h, oldest first, up to 3,500 per run in
   batches of 100, with `received_at` left alone so fix 3's coalescing turns every message after
   the first per owner into a two-read skip — a flood's worth of stuck rows costs ~one recompute
   per owner, with no per-owner planning or bookkeeping SQL. It reports `ok: false` (one alert)
   whenever it found anything, because stuck rows mean the consumer lost work earlier. The
   2,865 rows this was designed to repair were drained by hand first (below), so the duty is
   preventative: it should report "no stuck recomputes" every night.
   **First-deploy incident (2026-09-18 20:38 UTC):** attaching the consumer delivered the DLQ's
   remaining backlog at once. Most of it (~2,700 messages) was dropped by the platform as past the
   queue's then 1-day retention (expiry is enforced lazily, on delivery — see "Queue retention,
   corrected" above), but ~300 messages from the previous day's hand re-drive were
   delivered — and their rows had since been written. The consumer marked them `failed` and
   posted 35 alerts in two minutes before delivery was paused (`wrangler queues pause-delivery`).
   The rows were restored (`status='written', error=NULL` where `written_at` was set; 300 rows)
   and the consumer now treats a message sent at or before the row's `written_at` — or carrying
   no timestamp — as stale: acked, row untouched, not alerted. Re-deployed with that guard, then
   `wrangler queues resume-delivery`.

**Update — drained 2026-09-17 20:24–22:15 UTC, ahead of fixes 4–5.** The 2,865 rows were
re-driven by what became `scripts/redrive-pending.mjs`: one synthetic
`POST /webhooks/monday/donations` per distinct owner (1,349 owners + 14 rows with no D1 owner =
1,363 messages), in chunks of 50 behind a 5-owner canary, each chunk waited on in D1 before the
next. All 1,363 settled `written`, 0 failed, ~50 owners per 4 minutes at `max_concurrency: 1`,
against the build deployed at 20:05 UTC (version `db2aea17`). The daily D1 write cap did not
trip: the drain costs one recompute per owner, where the 09-03 flood cost one per donation. The
other ~1,500 rows of already-recomputed owners were then marked `written` by hand with
`scripts/redrive-pending-bookkeeping.sql` (09-18 00:20 UTC), and the 3 `failed` rows from 09-03
were re-driven individually on 09-18 19:38 UTC and settled in under 20 s each. Table now: 3,830
`written`, 0 `queued`, 0 `failed`. The "do not re-enqueue" warning stands as the rule for the
*next* flood until fixes 4–5 land; the script's canary, per-chunk settle, and 20 % failure-rate
abort are what made a one-off hand run safe. Usage:

```sh
MONDAY_WEBHOOK_SECRET=... node scripts/redrive-pending.mjs \
  --worker-url https://rollups.workers.bikesiliconvalley.org --dry-run   # plan only
# then without --dry-run; add --bookkeep to mark each owner's other rows written once settled,
# and --mode sandbox to read the sandbox's D1 (the default is production's)
```

### 2. "No pending row since 09-09" — webhooks are delivering; the evidence was cleaned up

The two subscriptions (`630667357` create_item, `630667362` change_column_value) **are working.**
Correlating Monday's activity log with Cloudflare analytics for the 2026-09-17 test:

| UTC | Source | What happened |
| --- | --- | --- |
| 17:36:24 | wrangler deployments | membership-enabled build deployed (version `a4d2d379`, same D1 binding) |
| 17:37:00–17:38:44 | Monday activity_logs | item 13071939814 created, then 8 column edits (Amount, Term Start/End, Membership Type ×2, Salesforce Owner ×2) |
| 17:37–17:38 | Workers analytics | 12 invocations, all `success`, 50 Monday subrequests |
| 17:37:12 | Monday activity_logs | Term Start / Term End / Membership Type stamped on the new item — a write only this Worker's membership path makes |
| 17:37–17:38 | D1 analytics | 64 write queries, 131 rows written; `gifts` rows for donor 12895278456 refreshed at 17:38:52 with `source = 'webhook'` (the consumer's recompute path, reachable only via a queue message, which the webhook route only sends after inserting the pending row) |
| 17:40:18 | Monday activity_logs | item 13071939814 deleted |
| 17:40 | D1 analytics | 4 write queries, 4 rows, **with no Worker invocation that minute** — a hand `wrangler d1 execute` cleanup (one row each from `pending_recomputes`, `donation_links`, `gifts`, `membership_baseline` fits exactly) |

So the row was created and written, then deleted along with the test item's other D1 traces at
17:40, which is why a later status count shows nothing after 09-09. The secret rotation on 08-31
did not orphan the subscriptions (they were recreated after it), and Monday did not disable them.
The 19:27 synthetic POST that "worked" was the same path the real webhooks had taken two hours
earlier. **No `setup-webhooks.mjs` re-run is needed.**

(A re-run happened anyway at 19:52 UTC on 2026-09-17, before this analysis was in: `--prune
18428131791` deleted `630667357`/`630667362` and re-subscribed as **`638989616`** (create_item)
and **`638989691`** (change_column_value) — same URL and secret, so harmless, but those are the
live subscription ids now. A throwaway item created at 20:07 UTC produced its pending row within
a second and was deleted afterwards.)

Two things worth knowing from this exercise:

* Monday under-delivered on 09-03: 3,753 events on the board produced 3,427 pending rows (~9 %
  short). Whether Monday dropped them or the Worker 5xx'd is not recoverable now (Workers Logs
  retention was 3 days on Free; it's 7 on Paid). Expect some loss under a burst; the owner-coalescing in fix 3
  plus the reconcile duty are what make that tolerable.
* **How to verify delivery without trusting D1 row counts:** Cloudflare GraphQL
  `workersInvocationsAdaptive` grouped by `datetimeMinute` for `svbc-donation-rollups`, compared
  against the board's `activity_logs` for the same minute. It worked with the local Wrangler
  OAuth token (the Workers Observability log API did not — that token lacked the
  `workers_observability` scope, and a tail is live-only). For a live check, run
  `pnpm exec cf observability tail --worker svbc-donation-rollups` while creating one throwaway item, confirm the `POST /webhooks/monday/donations`
  and the queue invocation, then check `pending_recomputes` **before** cleaning up.

## The ask

`salesforce-import` computes `Lifetime Giving`, `First Gift`, and `Gift Count` once, at migration
time — correct on day one, but static. Everything else NPSP's legacy rollup engine used to keep
current — **This Year / Last Year giving, Largest/Smallest/Average gift, Last Gift date and
amount** — has no Monday-side equivalent at all once Salesforce retires, and none of the six
fields above stay accurate as new donations come in after cutover unless something recomputes
them. This Worker is that something: it recomputes a donor's (or org-donor's) full rollup set
every time one of their Donations changes, live, not on a nightly batch — a permanent fix for the
"stale by up to a day" problem the old NPSP rollups had, not just a one-time replacement of it.

Full background: `docs/07-migration-gotchas.md` gotcha #10, `docs/05-migration-script-requirements.md`
§8 (private planning repo).

## Data flow

```
Monday.com (the single Donations board — config/sandbox.json (or svbc.json for production))
  │  webhook, on Donation item create / column change
  ▼
Cloudflare Worker (webhook handler)
  │  1. echo the challenge verbatim during webhook-subscription setup (one-time handshake,
  │     needed once per subscribed board — Monday webhooks are board-scoped)
  │  2. upsert into D1 `pending_recomputes`, keyed on the *Donation item id* plus which
  │     board it came from — a later event for the same donation replaces the pending
  │     row instead of queuing a redundant duplicate
  │  3. enqueue a Cloudflare Queue message referencing the donation item id + board id
  ▼
Cloudflare Queue → consumer Worker
  │  1. resolve the Donation's linked owner (Donor or Organization item) using *that
  │     board's own* column ids (kept per-board in config, since every Monday board has
  │     independently generated column ids)
  │     — no owner linked yet → nothing to recompute, ack and skip (not a retry candidate)
  │  2. record this donation→owner link in D1 `donation_links` (the reverse index — see
  │     "Why a D1 reverse index" below for why this exists at all)
  │  3. ask Monday which board the owner itself lives on (People / People Historical /
  │     Organizations — three separate boards, three independent column-id namespaces)
  │  4. read every donation id `donation_links` has on record for this owner, grouped by
  │     which Donations board each one lives on, and fetch those specific items by id
  │  5. recompute the full rollup set from scratch (not an incremental delta — see below)
  │  6. write all twelve fields back in one change_multiple_column_values call
  │  on failure at any step, Queues retries automatically and, once exhausted, routes to
  │  a Dead Letter Queue instead of a donor's totals silently drifting out of date
  ▼
People / People (Historical) / Organizations board (ids + column ids in config/sandbox.json (or svbc.json for production))
```

## Why a D1 reverse index — the sandbox test that changed the design

The obvious design — filter the Donations board by its Donor connect column, server-side —
**doesn't work**. Confirmed directly against the CRM Sandbox, 2026-08-24:
`items_page_by_column_values` rejects `board_relation` columns outright
(`"Column of type board-relation is not yet supported as a filter"`), and
`get_column_type_info` confirms there's no supported filter for that column type at all
(`filter: null`). The only alternative that returns *anything* — `items_page` with a text match —
matches against the linked item's **rendered display name**, not its id. Unsafe here: this data
has confirmed donor name collisions (seven "Michael Smith"s, etc. — see `docs/10` in the private
planning repo), so a name-based match would silently merge two different people's giving.

A fresh mirror/connect-back column on the Donor board doesn't solve this either — tested that too:
creating one doesn't retroactively populate from the ~40,000 already-existing forward links: it
starts empty regardless of what already points at that item from the other side.

So this Worker keeps its **own** reverse index instead of asking Monday to filter for it:
`donation_links` (donation item id → owner item id, grouped by which Donations board it's on),
populated incrementally as webhooks arrive and bootstrapped from `salesforce-import`'s run
artifacts via `scripts/bootstrap-links-from-artifacts.mjs` before this Worker can be trusted for
a real donor's totals. Recompute then fetches specific donation ids directly
(`items(ids: [...])`, which *does* work — even for archived items — no filter needed) instead of
asking Monday to find them.

**Why the bootstrap reads artifacts now.** The original `scripts/bootstrap-links.mjs` (kept for
reference) walked the boards with `items_page` — impossible under archive-in-place, where most
donations are archived: `items_page` never returns archived items, and an archived item's
`board_relation` column reads empty anyway. The importer's `payloads.ndjson` + `ledger.ndjson` +
`boards.json` are the authoritative donation→owner record including every archived gift, which
is why doc 20 treats those artifacts (and their durable copies in the private planning repo's
`rehearsal-artifacts/`) as infrastructure, not migration leftovers.

**Full recompute, not incremental.** Every run re-pulls and re-sums *all* of an owner's Donations
rather than adjusting a running total. Simpler, self-healing (a missed webhook or a bad prior
write can't compound), and correct at SVBC's donation volume — an owner with dozens to low
hundreds of gifts is a cheap query, not hundreds of thousands. Revisit only if per-owner Donation
counts grow enough that this stops being cheap.

**No coalescing across donations for the same owner.** Two Donations for the same donor changing
within moments of each other queue two independent recompute jobs, not one. Each is a correct,
idempotent full recompute on its own — mildly redundant work, not a correctness bug — so this
wasn't worth the added complexity of a per-owner dedup layer for v1.

**Bootstrap history.** 2026-08-25: first bootstrap from the era boards via the API walker
(37,278 links, 9 boards, 7,893 owners; Dan King spot-check exact). 2026-08-31: re-bootstrapped
for the single v2 board from the archive-in-place rehearsal's artifacts — **37,286 links, all on
board `18428131791`** (17 anonymous gifts and 11,231 excluded-owner gifts skipped by design),
`pending_recomputes` cleared. Re-run `bootstrap-gifts-from-artifacts.mjs` (it writes both
`bootstrap-gifts.sql` and `bootstrap-affiliations.sql`), then
`pnpm exec wrangler d1 execute svbc-donation-rollups --remote --file bootstrap-gifts.sql -y` and
`pnpm exec wrangler d1 execute svbc-donation-rollups --remote --file bootstrap-affiliations.sql -y` — the
`-y` matters: without a TTY, wrangler's confirm prompt silently cancels with exit 0 — after any
fresh load, since item ids change between loads. These two stay on Wrangler (still a devDependency,
with its own `wrangler login`; set `CLOUDFLARE_ACCOUNT_ID` to the `accountId` in `cloudflare.config.ts`,
since there is no wrangler.jsonc to name the account): `cf` has no D1 file import, and the files are
too large to pass to `cf d1 query --sql`.

## Membership — the activity rule (spec `docs/superpowers/specs/2026-10-09-membership-activity-rule-design.md`)

A person is a member when they have **given at least $1 or volunteered at least 1 hour in the
last 13 months** — **12 months** for activity dated on or after `termChange.fromISO`
(2027-01-01; see "The 12-month term" below). This Worker keeps eight membership columns on every People / People
(Historical) item true to that rule from the person's full history, as one more step of the
recompute (after the rollups), and stamps Term Start / Term End / Membership Type on each
post-cutover qualifying gift. Gated on `donationRollups.membership` (null = off) and on an owner
board having a `membership` column block; Organizations never get a term. Volunteer activity
never touches the giving rollups.

**What counts as an activity:**

| Kind | Source | Qualifies when | Date |
|---|---|---|---|
| gift | Donations (D1 `gifts`) | Status = Received, Gift Type in `eligibleGiftTypes` (`["Donation", "Donor Advised Fund", "Board Donations"]`), amount ≥ `minAmountCents` ($1.00), a valid date — no date gate: a qualifying gift before `fromISO` counts too (as ordinary activity — Lifetime only when the gift is dated on/after `fromISO`) | Gift date |
| migrated term | Donations dated **before** `fromISO` | a pre-`fromISO` gift that does not itself qualify, with a migrated Term Start, counts on that Term Start — **regardless of its amount, type or status** | Term Start |
| volunteer check-in | Event Registrations (D1 `volunteer_activity`) | Role ∈ `volunteerRoleLabels` (Volunteer) and Attendance ∈ `countedAttendanceLabels` (Attended); Hours ≥ 1, or **blank, which counts as 1**; an explicit 0 or 0.5 does not | the linked Event's Start (a registration has no date of its own) |
| historical shift | Volunteers board, 2014–2020 (read once, by the post-cutover recompute) | Status ∈ `countedStatusLabels` (Completed) and Hours ≥ 1 | the shift's Date |

A blank Hours value counts only for the Event Registrations source and, when `columns.historical` is configured, for non-Historical Volunteers rows; it never counts for a Historical row, so migration 0009's `hours` comment ("NULL = blank = counts as 1 hour") does not hold for Historical rows.

Migrated terms are trusted as stamped because Salesforce never booked membership revenue as
Opportunity amounts and comp terms have no gift at all — an amount gate over history would
un-member people who were members. `fromISO` (the cutover date) is therefore the boundary between
*migrated history, trusted as stamped* and *the live rule, amount-gated*, not an exclusion.

**Runs.** Sort an owner's activities by date (ties by kind, then item id, so the order is
stable). Each activity reaches `addMonths(date, termMonthsOn(date))` (13, or 12 from the term
change; Feb 29 and month-end overflow roll to the 1st). An activity dated on or before the
previous one's reach extends the current run to the later of the two reaches (a run's end never
moves earlier); a later one starts a new run. A run's start is its first activity's date and its end is its
last activity's date + 13 months; the last run is the current one, the rest are earlier. A gap of
exactly 13 months to the day is still one run.

**The eight owner columns:**

| Column | Derivation |
|---|---|
| Member Since | first run's start — min with the board value (never later than what staff or the import wrote) |
| Current Term Start | the current run's start — written outright |
| Member Until | blank if Tier = Lifetime; else the current run's end, max with the board value (comps survive) |
| Membership Tier | Lifetime if any qualifying gift is ≥ `lifetimeThresholdCents` — Lifetime only when the gift is dated on/after `fromISO` — or the board already says Lifetime; else Member; untouched when the owner has no activity and no board membership |
| Membership Status | Active if Tier = Lifetime or the written Until ≥ today (UTC); else Lapsed |
| Lapse Count | the number of earlier runs — written outright. A currently lapsed member's own lapse is not counted until they come back and start a new run |
| Last Lapsed | the last earlier run's end, blank when Lapse Count is 0 — written outright |
| Member Type | `anniversary` = Current Term Start + 13 months. **Continuing** if today ≥ anniversary **and** the run's end is past the anniversary (the run holds more than one activity — otherwise a single-activity run would read Continuing for the one day it is both past its anniversary and still Active). Else **New** if Lapse Count = 0, else **Lapsed renewal**. On lapse the last value stays; Status already says Lapsed |

Member Type and Status are the columns that depend on today without an event, which is why the
nightly `membership` duty exists (below).

**Per-gift stamps** apply to post-`fromISO` qualifying gifts only: Term Start = gift date, Term
End = gift date + 13 months (blank for a Lifetime gift), Membership Type = **New** if the gift
starts the owner's first run, **Lapsed renewal** if it starts a later run, **Continuing** if it
extends a run, **Lifetime** for a Lifetime gift (`typeLabels` keys `new` / `continuing` /
`lapsedRenewal` / `lifetime`; the same labels serve the owner's Member Type). A gift that lands
while the owner is already Lifetime gets no stamp (Salesforce's "already a life member" exit).
Migrated per-gift terms (before `fromISO`) keep their 12-month ends and old labels — only the
owner columns are recomputed over history. Volunteer activities stamp nothing.

**Merge with the board** is **extend-only** for Since (min), Until (max, blank for Lifetime) and
Tier (never downgrades), so a staff-granted comp or Lifetime is never shortened; shorten by hand
if you mean to. Current Term Start, Lapse Count, Last Lapsed and Member Type are derived facts
**written outright** — a staff edit to them is overwritten on the next recompute. All eight
writes, and the gift stamps, are compare-before-write. The gift's Term Start, Term End and
Membership Type columns are in the webhook's ignored set (issue [GL#89](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/89)), so a stamp's own webhook
triggers no recompute at all; a staff edit to one is corrected on the gift's next recompute rather
than immediately. The owner write is also hash-skipped: the rollup values and the
description are each hashed (`owner_recomputes.values_hash` / `description_hash`, migration 0014)
and a write identical to the last one that landed is skipped (issue [GL#88](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/88)).

Per-gift Monday cost (issue [GL#89](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/89)): the Donor link and its owner's board come back in one query; a
webhook for a non-link column carries its `columnId`, so when D1 already links the gift and the
owner was fetched since, it is coalesced with no Monday call; and each webhook is enqueued with a
20 s delay so a burst of edits lands before the first read and the rest coalesce on it.

* **Enabling — order matters.** Migration `0009_membership_activity.sql` (`volunteer_activity`,
  `gifts.term_start`, `pending_recomputes.kind`) must be applied **before deploying the build
  that reads it** — the same ordering lesson as 0005/0006, and stricter: the webhook insert
  writes `kind` and the ledger refresh reads and writes `term_start` whether or not the
  membership block is on, so deploying first breaks every recompute, not just membership. 
  Both `config/sandbox.json` and `config/svbc.json` carry the full block with real ids. For any
  other database (a fresh fork, the production cutover) the safe first deploy
  sets `donationRollups.membership` to `null` until 0009 is applied and the ids are filled. In
  order:
  1. `pnpm exec cf d1 migrations apply <database id>` (the `DB` binding's `id` in `cloudflare.config.ts`)
  2. `MONDAY_API_TOKEN=… node scripts/setup-membership-columns.mjs <peopleBoardId> [<peopleBoardId> …] [--registrations <eventRegistrationsBoardId>]`
     — finds the four existing columns by title, creates Current Term Start, Member Type, Lapse
     Count and Last Lapsed, and (with `--registrations`) an Hours column on Event Registrations;
     prints config-ready blocks. The Donations board's `termStart` / `termEnd` /
     `membershipType` column ids are unchanged, but its Membership Type status needs the labels
     New / Continuing / Lapsed renewal / Lifetime.
  3. set `donationRollups.membership`, the eight-key `membership` block under each People board
     in `ownerColumnsByBoard`, `volunteerBoards` and `historicalVolunteerBoards` in
     `config/<env>.json`, then deploy:

  ```json
  "membership": {
    "fromISO": "2026-10-30",
    "eligibleGiftTypes": ["Donation", "Donor Advised Fund", "Board Donations"],
    "minAmountCents": 100,
    "termMonths": 13,
    "termChange": { "fromISO": "2027-01-01", "termMonths": 12 },
    "lifetimeThresholdCents": 100000,
    "statusLabels": { "active": "Active", "lapsed": "Lapsed" },
    "tierLabels": { "member": "Member", "lifetime": "Lifetime" },
    "typeLabels": { "new": "New", "continuing": "Continuing", "lapsedRenewal": "Lapsed renewal", "lifetime": "Lifetime" }
  }
  ```
  `fromISO` is the cutover date; set it to the real one when fixed. With the block on, every
  board that has a `membership` entry must carry all eight column ids, `volunteerBoards` may be
  empty (a gifts-only rule) but not absent, and `hours: null` is accepted while the Event
  Registrations Hours column does not exist (blank counts as 1 hour either way).
* **Webhooks.** `scripts/setup-webhooks.mjs` now also subscribes `create_item`,
  `change_column_value`, `item_deleted` and `item_restored` on every `volunteerBoards[]` board
  (a check-in, an Attendee re-point, a deletion or a restore must reach the consumer — a
  restored registration is re-read), to the same route; the Worker accepts a registration event
  only for `create_item`, `item_deleted` and `item_restored` (neither carries a `columnId`, so
  both always enqueue) and `change_column_value` on the configured Attendee,
  Event, Attendance, Role and Hours columns, and acknowledges everything else. The historical
  Volunteers board gets **no** subscription — it is record-keeping. An Attendee re-point
  recomputes both the old and the new person. A registration with no Event link or no Event Start
  is stored as non-qualifying, not a fault; an archived registration keeps its last read (archived
  items read empty board relations — the same trap as archived gifts, issue [GL#26](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/26)), and one read
  back with state `deleted` is treated as deleted. The all=true load stores archived and deleted
  registrations as non-qualifying, so a row loaded earlier stops counting.
* **The `membership` duty.** Every run (nightly at 09:00 UTC, and first thing in every all=true
  run) recomputes everyone whose 13-month anniversary of Current Term Start fell since the last
  run's `anniversariesThroughISO` — normally just today; after missed nights it catches up, at
  most 31 days back — so Member Type moves from New to Continuing without an event, tens of
  people a night. The same run then sets **Membership Status to Lapsed** on everyone still Active,
  not Lifetime, whose Member Until is before today (UTC), re-reading each by id first so a gift
  recomputed since the board read isn't lapsed back. Status only, at most
  `LAPSE_WRITES_PER_RUN` (500) a night within the run's write budget. No native Monday automation
  does this: the one the 2026-09-15 spec assumed was never set up on the production People board,
  and nothing else recomputes a member the day after their term ends (the anniversary recompute
  lands on Member Until itself, and owners with only migrated terms are never recomputed). On
  demand, it is the **post-cutover
  recompute**, run once after the cutover load and the webhook subscriptions, before Gate C and
  before the November Board Elections export:

  ```
  POST /custodian/run/membership?all=true[&since=<ISO>]   (Authorization: Bearer $CUSTODIAN_SECRET)
  ```

  Call it with a long client timeout (the HTTP request returns only when the run's slice
  finishes; a 120 s timeout recorded no run on the sandbox). Repeat it — or leave it to the
  09:00 UTC cron, which continues an unfinished pass — until `detail.remaining` is `0`. Three
  phases, in order, each idempotent:
  1. `load-volunteers` — the historical Volunteers board and every Event Registrations item
     (with each registration's Event Start) into `volunteer_activity`, 50 rows per D1 batch.
     Reads only on Monday; runs once at the start, in the first run.
  2. `backfill-terms` — reads the migrated Term Start of every pre-`fromISO` gift into
     `gifts.term_start` (archived gifts included — the webhook path never reads them),
     `BACKFILL_PER_RUN` = 5,000 gifts a run, cursored (~37,000 gifts, so about eight runs).
  3. `enqueue` — one owner-keyed recompute for every owner with a gift on a membership board,
     plus everyone with a qualifying check-in, `ENQUEUE_PER_RUN` = 3,500 owners a run with an
     owner-id cursor. Never-donors with no check-ins are not recomputed by this pass — there is
     nothing to derive for them, and their board membership stays as imported. It skips only
     owners recomputed after phases 1–2 finished (`detail.loadedAtISO`) — a recompute before
     then read incomplete history — or after `since`, whichever is later. The runbook order is
     phases 1–2 first, then the sweep: a sweep recompute after the load is skipped here
     automatically, so people the sweep covered are not recomputed twice (`since` only ever
     moves the skip instant later). Owner-keyed messages bypass the `owner_recomputes`
     coalescing (each one is a full recompute); the daily D1 write quota still applies.

  A run that crashes mid-way records no `detail`, so there is nothing to continue from: re-issue
  `?all=true` (passing `since` again — the restart loses it), which restarts at phase 1
  (idempotent). Because the pass is just the normal
  recompute per owner, there is no separate 12→13-month migration: the fold rewrites every owner
  column from history, the extend-only merge keeps anything staff set higher, and nobody loses
  status (13 months is longer than 12). Re-running it on the same inputs writes nothing.
* **Known limits.** A staff comp that only extends Until does not bridge two runs, so a person
  comped across a gap still counts one lapse — if a comp should count as activity, log it as a
  volunteer registration. Migrated terms on the 6,619-term placeholder Opportunity have no Term
  Start and so do not seed runs; Member Since still comes from the board, through min.
* **Auto-lapse** stays a native board automation ("When Member Until arrives … set Membership
  Status to Lapsed"); this Worker agrees with it by construction. `mailchimp-sync` picks up the
  People changes through its own webhook; the donor portal reads the same columns.
* **Funraise gifts** qualify only because `funraise-sync` stamps Gift Type = Donation on the
  items it creates (see that README) and only once its Date column transform lands — a gift
  with an empty Date never starts a term.
* **Donor Advised Fund gifts** qualify like a Donation ([GL#56](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/56)). Staff entered DAF checks as Donation
  before that Gift Type existed, and those renewed; leaving the new type out would lapse the same
  donors. Matching is an exact string, so the label has to be typed as written.
* Not replicated: Salesforce's inconsistent Lifetime firing, and the Matching Donation terms
  staff created by cloning gifts. Add `"Matching Donation"` to `eligibleGiftTypes` if that
  practice should continue.
* **Recurring donors:** every recurring charge is a Received Donation of at least $1, so a
  monthly donor extends their run with each charge; their Member Until is always 13 months past
  the latest charge.
* **Expiry-day boundary:** the Worker counts Member Until = today as Active; the native
  automation lapses on that day. A recompute on the expiry date can flip Lapsed back to Active
  for that one day. The Worker's "today" is UTC, the automation's is the account timezone.
* **Lifetime Term End:** post-cutover Lifetime gifts have a blank Term End; migrated Lifetime
  history carries 2122-01-01. Sorting "Membership payments" by Term End mixes the two.
* **Refunds:** a gift flipped to Failed drops out of the fold but keeps its stamped term columns;
  the owner's Until is recomputed from what remains but, being extend-only, never shortens below
  what the board already says — same as Salesforce. Shorten by hand if intended.
* **Concurrent gifts:** two gifts for one owner never recompute at once. Each recompute holds a
  per-owner lease in D1 (`owner_leases`, migration 0010) from before its Monday read to after its
  write; a second message for that owner retries 30 s later and re-reads, often coalescing away.
  Before 2026-10-28 they could interleave: the recompute that read first could write last and
  overwrite fresher totals, and a plain amount edit sends no further webhook to repair that.
  A lease whose holder died expires after 5 minutes.
* **The 12-month term (Volunteer's Journey spec, automation 6; decided Dec 17, cutover chosen Dec 19, 2026).**
  `membership.termChange` = `{ "fromISO": "2027-01-01", "termMonths": 12 }` in both configs. An
  activity (gift or Completed shift) dated on or after `termChange.fromISO` earns 12 months;
  anything earlier keeps `termMonths` (13). Nothing already earned moves earlier: a run's end is
  the latest reach of its activities, Member Until stays extend-only, and pre-change gift stamps
  are not rewritten (a stamp is recomputed from its own gift date). The Member Type anniversary
  and the nightly anniversary scan use the term of the run's first activity, so a run that
  started in 2026 turns Continuing at 13 months and one that started in 2027 at 12. Absent or
  `null` = one term for every date (forks). No backfill is needed: a recompute of someone with
  only pre-change activity writes exactly what it wrote before.
* **What changed from the 2026-09-15 write path:** the rule is activity-based (gift ≥ $1 or a
  volunteer hour) instead of "any Received Donation"; `termMonths` 12 → 13; `minAmountCents`
  added; the `typeLabels` keys `renewal` / `reacquire` became `continuing` / `lapsedRenewal`
  (Renewal and Reacquire no longer exist as labels); four owner columns added (Current Term
  Start, Member Type, Lapse Count, Last Lapsed); and the `membership_baseline` capture retired —
  a full-history fold is deterministic from the ledger, so the table (migration 0005) is no
  longer read and its per-owner reset runbook line is gone. The table stays; dropping it is a
  separate migration, not worth a deploy.

## Pending membership (Volunteer's Journey spec, automation 6; Dec 2026)

A person who has signed up to volunteer and is not a current member gets **Membership Status =
Pending**, so the member portal and staff can see the membership that their first shift will start.

* **A pending sign-up** is a Volunteers-board row whose status is in that board's
  `pendingStatusLabels` (`["RSVP", "Confirmed"]`), with a Volunteer link, dated today or later (or
  not dated yet). It is stored in `volunteer_activity.pending` (migration
  `0017_volunteer_pending.sql`) by every Volunteers-board load, nightly and `all=true`, and **never
  counts as activity**. Because "today or later" moves, the nightly diff sees a sign-up whose date
  has passed as changed and recomputes its owner: an RSVP nobody marked No-show does not stay
  Pending.
* **The rule** (`withPending` and `noActivityStatusValue` in `src/membership/derive.ts`):
  * someone with qualifying activity whose status works out Lapsed, and who has a pending sign-up,
    is written **Pending** instead (their other membership columns are written as usual);
  * someone with no qualifying activity at all gets **Pending** over a blank or Lapsed Status, and
    nothing else is written; when the sign-up ends with no shift, the recompute **clears** a
    Pending Status back to blank (Pending is only ever written here, so clearing it is safe);
  * an Active or Lifetime member is never made Pending;
  * a Completed shift is qualifying activity, so the recompute that counts it writes Active.
  The nightly lapse only ever moves Active to Lapsed, so it leaves Pending alone.
* **Config.** `membership.statusLabels.pending` (the label; absent = Pending is never written),
  `membership.pendingOwnerBoards` (the People boards whose Membership Status has that label;
  absent = every membership board; Monday refuses a label a column lacks) and
  `historicalVolunteerBoards[].pendingStatusLabels`. Set in both configs: the sandbox People board
  (18437342592) got the Pending label on Dec 19, 2026, and production People (18437909781) on
  Dec 21, 2026. Only a sign-up linked to People can make its person Pending; sign-ups made before
  Eventbrite sync linked at sign-up (Dec 18, 2026) are linked once by eventbrite-sync's
  `scripts/backfill-volunteer-links.mjs`.
* **Order.** Apply `0017_volunteer_pending.sql` before deploying the build that reads it (the
  upsert writes `pending` whether or not the feature is configured). The first nightly load after
  the deploy stores the pending flag on every upcoming sign-up and recomputes their owners.
* **Readers.** `mailchimp-sync` gives Pending no membership tag (not the lapsed one), and the
  member portal treats a Pending person with no tier like someone who has never been a member.

## Volunteer tiers (Volunteer's Journey spec, automation 7; plan PR 9; Dec 2026)

The custodian duty `tiers` counts each person's Completed shifts in the season and works out the
tier they hold. It runs nightly while `donationRollups.tiers` is configured (also
`POST /custodian/run/tiers`). Its report says how many people sit at each tier.

**Rules** (`src/tiers/compute.ts`). A tier needs a count of Completed shifts in the season and, for
some tiers, facts SVBC does not record yet: `portalSignIn`, `ambassadorSignUp`,
`ambassadorTraining`, `localTeamOrRide`. A fact with no source reads as false, so nobody reaches a
tier that needs one; the report counts those people as `heldByMissingFacts`. Shifts are the
qualifying rows in `volunteer_activity` from the boards in `shiftBoardIds` (the Volunteers board),
dated inside the season, both ends inclusive. Sign-ups never count.

**Writes** (`tiers.output`, only when `writes` is `true`). For each person on `peopleBoardId`:
- the tier column gets the tier's label; the tier is never lowered inside a season (`keptTier`,
  kept in D1 table `volunteer_tiers`, migration `0018_volunteer_tiers.sql`);
- the Rewards board gets one item per tier reached, lower tiers included, with Person, Tier,
  Season and the tier's text from `rewards.items` (`tier_rewards` makes sure a re-run adds none);
- every write draws on the run's write budget, and what it refuses waits for the next run;
- a create that may have committed without an id is recorded as `ambiguous`, never retried, and
  the duty alerts so a human can check the Rewards board.
Staff fill Size and move Status (To do, Ordered, Ready, Given, Not needed) on the Rewards board.

**Config.** `donationRollups.tiers`: `season` (`startISO`, `endISO`), `shiftBoardIds` (ids from
`historicalVolunteerBoards`), `levels` (`tier`, `shifts`, `requires`) and `output`. The sandbox
carries Zachary Kearsley's tiers and rewards of Dec 16, 2026 (labels Tier 1 to Tier 5 until names
are chosen), a tier year of Feb 1, 2026 to Jan 31, 2027, People (sandbox v4) column
`🔒 Volunteer Tier` and the private board `Volunteer Rewards (sandbox v4)`. Every bike parking shift
in the tier year counts, NFL game or not (Zachary, Dec 22: any bike parking shift throughout the
year counts). The year ends with the 49ers' conference championship weekend, Jan 31, 2027, so a
home playoff game counts, and the next year starts the day after. `season.startISO` is also the key
for `volunteer_tiers` and `tier_rewards`, so change the window only before the first write of a
year: a later change starts a new key and adds every reward item again.

Writes are on in the sandbox since Dec 26, 2026, after table 0018 was applied (Dec 22) and the
rename queue emptied (Dec 26). The sandbox Worker has no cron, so the duty writes only when someone
runs it (`POST /custodian/run/tiers` with the custodian secret). Production has no block, so the
duty is off there.

**Turning writes on (done for the sandbox, Dec 26, 2026; the same steps apply to production).**
1. Apply `0018_volunteer_tiers.sql` to the sandbox D1 (`pnpm exec cf d1 migrations apply <database
   id>`, the sandbox `DB` binding's `id` in `cloudflare.config.ts`). The report-only path never
   reads these tables, so deploying first is safe.
2. Wait until Monday API usage allows it (the rename queue and bulk limit): the first run writes
   about one tier per volunteer plus their reward items, a few hundred writes.
3. A PR sets `tiers.output.writes` to `true` in `config/sandbox.json`.

**Still open:** tier names; a source for each fact above; production boards and config.

## Membership periods and the Membership Terms board (plan "Membership on any date", Dec 2026)

People keeps one membership period per person: the latest. To answer "who was a member on date D"
(a board election list, a grant report), every recompute of a People owner also stores **all** of
that owner's periods ("runs") in D1 `membership_runs` (migration 0016) and mirrors each onto the
**Membership Terms** board, one item per run. Staff answer the question on that board alone
(the board-only way, chosen Dec 15, 2026): a saved view "Members on a date" filters **Start on or
before D** and **Covers until on or after D**, and its item count is the member count, because
one person has at most one run that covers a date. The view also filters **email is not
empty**, and a second view "Members on a date, no email" lists the rest for staff to reach another
way.

* **Election Runner export** (changed Dec 16, 2026). Election Runner's voter import takes only a
  CSV whose first row is exactly `name,voter_identifier,voter_key,email,vote_weight`, or the import
  fails. So the board's column titles are those words: the item name column is titled `name` and
  holds the person's own name (People's item name; the run key only when that is blank), Voter email
  is titled `email`, and `voter_identifier`, `voter_key` and `vote_weight` are empty text columns
  (blank means Election Runner makes a random login pair and gives one vote). The view shows those
  five columns, in that order, and hides the rest; its filters work on hidden columns. Staff export
  the view to Excel, delete the rows above the header row, and save as CSV.

* **The rule** (`runsWithBoard` in `src/membership/derive.ts`) is the activity rule above, run over
  the whole history: activities 13 months or less apart join into one run; a gap starts the next.
  The first run is New, later ones Lapsed renewal. Three merges with the People board keep the
  runs in step with what People shows:
  * a board Member Since earlier than any activity counts as one more activity on that date (one
    13-month term, not a bridge to the first gift);
  * a board Member Until later than the last run's end extends the last run;
  * a Lifetime owner's Lifetime run starts at the earlier of the run holding the first lifetime gift
    and the last run that began on or before `membership.fromISO`; later runs fold into it and its
    End is empty.

  A person with **no** qualifying activity gets one run from People's own dates
  (`runsFromPeople`, Kind **From People**, Activities 0): Member Since to Member Until, or Member
  Since onward for Lifetime. A Lifetime member with no Member Since starts on 1900-01-01, so every
  date finds them. No run when a non-Lifetime person lacks either date. People's membership
  columns are still never rewritten for these people.

  Checked on production data (Dec 15, 2026): Nov 16, 2026 gives the same 1,682 people as the board
  election list (1,643 with email, 39 without), 135 of them by People's dates alone.
* **Writes.** After the People write and the gift term stamps, `replaceForOwner` makes the stored
  runs exactly the derived ones: new rows inserted, changed rows updated, missing rows marked
  `removed_at`. Then `mirrorOwnerRuns` creates or updates each run's Terms item (name: the person's
  name, Person link, Start, End, Kind, Activities, Run key) and archives the item of a removed
  run. Each item also gets **Covers until** (End, or 2999-12-31 for Lifetime, so the view needs no
  OR filter), **First name** and **Last name**, and **Voter email** (Personal Email, else Household
  Email), read from People with the membership columns. A change on People shows on the Terms
  board after the person's next recompute. A mirror write that fails is logged and retried on the owner's next recompute; it never fails
  the recompute. A create whose answer was lost is found again by Run key before trying a second
  create. At most 10 board writes per recompute (production's most is 7 runs for one person).
* **Gate.** Nothing is stored or mirrored until `donationRollups.membershipTerms` is set:
  ```jsonc
  "membershipTerms": {
    "boardId": 0,
    "columns": { "person": "…", "start": "…", "end": "…", "kind": "…", "activities": "…", "runKey": "…",
                 "coversUntil": "…", "firstName": "…", "lastName": "…", "voterEmail": "…" },
    "kindLabels": { "new": "New", "lapsedRenewal": "Lapsed renewal", "lifetime": "Lifetime", "fromPeople": "From People" },
    // Per People board: where the name and emails are read.
    "contactColumnsByBoard": { "<People board id>": { "firstName": "…", "lastName": "…", "personalEmail": "…", "householdEmail": "…" } }
  }
  ```
  It needs the `membership` block. Run key must be a text column (the lost-create lookup searches it);
  Covers until a date column; Voter email an email column. Without the block, an owner with no
  qualifying activity costs no extra People read.
* **Order.** Apply `0016_membership_runs.sql` first (`pnpm exec cf d1 migrations apply
  <database id> [--mode sandbox]`, the `DB` binding's `id` in `cloudflare.config.ts` for that mode); the production deploy refuses to run
  until it is applied. Then set `membershipTerms`, deploy, and run the `membership` duty with
  `all=true&since=<the deploy time>` (so owners recomputed before the deploy are done again) to
  fill every owner's runs (about 9,000 Terms items on production, a few nights at the
  duty's enqueue rate). With `membershipTerms` set, that pass also pages People and enqueues
  everyone with a Member Since or a Lifetime tier, so members by People's dates alone get their
  From People run.
* **Write switch.** A dry run leaves `membership_runs` as the last live run left it and records the
  Terms board writes it would make.

## Ledger v2 + the custodian (docs/20 §5.1/§5.3)

D1 is the **authoritative gift ledger**, not just a reverse index: `gifts` (one row per gift —
amount in cents, date, fiscal year, status, provenance, archived state) and `annual_summaries`
(one row per closed fiscal year, restatement-stamped). Monday stays the working surface; staff
edits flow back via webhooks, and every recompute re-asserts the facts of every gift it reads,
so the ledger self-heals. Bootstrap: `scripts/bootstrap-gifts-from-artifacts.mjs` (37,286 gifts
loaded 2026-08-31; 32,739 Received, 33,541 archived).

The **custodian** runs its duties (listed below) from one daily cron (09:00 UTC; `dutiesForDate` gates them)
and mirrors each as an authenticated route — `POST /custodian/run/{archive|capacity|sweep|reconcile|requeue|classify|membership|recurring|rollcall|sponsorships|grants|tiers}`
and `GET /custodian/status` (last run per duty, from `custodian_runs`), each with
`Authorization: Bearer <CUSTODIAN_SECRET>` (issue [GL#63](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/63) — its own secret, never the webhook's,
which sits in Monday's webhook URL; a `?secret=` query parameter is ignored; unset = every
custodian route 401s):

```sh
curl -X POST -H "Authorization: Bearer $CUSTODIAN_SECRET" \
  'https://rollups.workers.sandbox.bikesiliconvalley.org/custodian/run/classify'
```

Alerts post as updates on one item per environment (`custodian.alertItemId`). Production:
[IT Requests](https://bikesiliconvalley.monday.com/boards/8846215481/pulses/13460707947).
Sandbox: [Worker Alerts (sandbox)](https://bikesiliconvalley.monday.com/boards/18438405821/pulses/13460723549).
Updates notify only that item's subscribers, so subscribe to be told. Don't reuse a request or
ticket as the sink, and don't close the production item.

The cron run shares two things across its duties (issue [GL#90](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/90)). **Reads:** each board several
duties page (People and People (Historical) for membership, recurring and rollcall; Donations for
classify and rollcall's credits) is read once, with the union of their columns
(`src/custodian/boardReads.ts`). **Writes:** one Monday write budget for the whole run,
`custodian.writesPerRun` (optional, default 500), on top of each duty's own cap. A duty refused a
write stops and reports the rest as `remaining`, and the next night continues it. A duty run by
hand over HTTP reads for itself and keeps only its own cap.

* **archive** (July 15 + on demand) — archives active gifts past the retention window
  (`custodian.activeFiscalYears`), then materializes closed-year summaries. Idempotent.
* **capacity** (Mondays) — every board in the workspace vs its item limit; alerts at
  `capacityAlertPct` (update posted to `custodian.alertItemId`). First live run immediately
  flagged Activities v2 at 90% — a true positive.
* **sweep** (July 1) — recomputes owners so This/Last Year splits roll over at the fiscal boundary
  (closes the staleness gap in Not-yet-done). Its messages carry `sweep: true`, so the consumer
  never coalesces them away, even when the owner's representative gift has an old open pending row.
  Scoped and paced for Monday's 10,000 calls/day account cap (issue [GL#88](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/88)): the fiscal-start sweep
  covers only owners with a live gift in the two fiscal years before the new one, the ones whose
  This/Last Year move (plus sponsorship owners when `sponsorships.yearBasis` is `fiscal`); a sweep
  on any other day, or `?all=true`, covers everyone. Each run enqueues at most
  `custodian.sweepOwnersPerRun` owners (optional, 1-3,500, default 1,500; each costs the consumer
  about 2-4 Monday calls) and the daily cron continues it until `remaining` is 0. Sandbox and
  production share the account cap and sweep on the same day, so `config/sandbox.json` sets 500:
  about 1,590 rollover owners each (measured 2026-11-12 for the 2027-07-01 sweep), production
  done in 2 days and sandbox in 4, with day 1 at most ~8,500 calls across both.
* **Bulk work is paced against the account's daily limit.** Sweep messages and a membership
  `?all=true` backfill carry `bulk: true`. Before the consumer recomputes one, it reads the
  account's usage for the UTC day (`platform_api` `daily_limit.total` and today's
  `daily_analytics.by_day`, at most once a minute per isolate,
  `src/consumer/bulkBudget.ts`). Once usage reaches `custodian.bulkDailyShare` of the limit
  (optional, above 0 and at most 1, default 0.6), every bulk message waits for midnight UTC; live
  recomputes (webhooks, the nightly requeue and anniversaries) never wait. Why: on 2026-12-15 a
  sandbox membership backfill queued 11,830 owners and spent about 40,000 calls in an afternoon,
  four times the 10,000/day limit that every Worker, sandbox and production, shares. From 2027
  Monday may fail calls over the limit. A failed read lets bulk work run (fail open); Monday's own
  daily-limit error still defers the batch. Both `config/svbc.json` and `config/sandbox.json` set
  0.3, because they read the same account total: live traffic alone spends about 3,200-4,200 calls
  a day (35-40%), so at the 0.6 default the 2026-12-16 membership rename backfill took the account
  to 10,800-19,900 calls a day from Dec 17 to Dec 22. Each wait is a queue retry: a backfill that
  takes three weeks spends about 40 of a message's 100 retries.
* **Midnight deferrals are spread over six hours.** Every hold to midnight UTC (this gate,
  Monday's daily-limit error, D1's daily quota) now aims at midnight plus a random offset of up
  to 6 hours (`MIDNIGHT_SPREAD_SECONDS`, `src/consumer/quota.ts`), so held work returns between
  00:00 and 06:00 UTC (4-10 PM Pacific) instead of all at 00:00. Why: on 2026-12-17 about 1,540
  held owners recomputed between 00:00 and 00:20 UTC, roughly 6,800 calls before the gate's next
  reading could close it, and the account passed 10,000 calls by 10:30 UTC. Queues caps a
  delay at 12 hours, so a hold made before 18:00 UTC first waits until 18:00 UTC and draws its
  offset then: one or two retries per held day, three for a hold made before 06:00 UTC.
* **reconcile** (nightly) — per-owner ledger cents vs Monday's Lifetime Giving (rounded-cents
  comparison — values written before issue [GL#27](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/27) carry float noise; since then every money column
  is written from integer cents as two-decimal text) plus summaries vs fresh ledger totals. First full
  pass 2026-08-31: 6,886 owners, zero mismatches. It reads every configured board's columns, since
  `owner_board_id` stays stale after an owner moves boards until their next recompute.
* **requeue** (nightly) — re-enqueues pending rows the queue never finished (`queued`/`received`
  older than 24 h); quiet when there are none, alerts when there were (fix 5 in "Status and
  verification" above). It also prunes (issue [GL#90](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/90)) `written`/`dropped` pending rows older than 30
  days and `custodian_runs` rows older than 180 days, always keeping each duty's latest run.
* **classify** (nightly + on demand) — fills the four chartable gift labels on the Donations board,
  plus Acknowledgment Tier where configured (see "Chartable gift labels" below), and a blank Fiscal
  Year Ending (see "A blank Fiscal Year Ending cell" above). Capped per run;
  re-run until `detail.remaining` is `0`.
* **recurring** (nightly) — keeps People's **Has Active Recurring Gift** checkbox in step with the
  Recurring Gifts board, which the Postal appeal list filters on (monday-migration docs/35 §3.1).
  Recurring Gifts isn't a Donations board, so no webhook reaches this Worker when a subscription
  starts or lapses; each night it reads every Recurring Gifts item (Status + Donor) and every
  flagged People board, and writes only the cells that disagree, at most 500 a run (the rest
  next night). Off until `donationRollups.recurringGifts` is configured. `salesforce-import`
  seeds the column at migration, so the first night writes little.
* **grants** (nightly + on demand) — lists every grant on **Grants & Contracts** whose Status is
  in `grantGifts.statusLabels` (Awarded, Completed) and whose **FY Secured** is the current fiscal
  year or one of the `fiscalYearsBack` before it, and that no Donations gift links to (its
  Donations column, the two-way twin of Donations' **Opportunity (Grants)**). The Donor Roll Call
  board is built from Donations only, so such a grant is missing from it (Felicia, 2026-12-14). It
  reads one board and writes nothing. It alerts only when a grant is newly missing since the last
  run, and on Mondays while any are still missing; every run lists them all in `detail.missing`.
  To clear one, add the gift on Donations and link it in the grant's Donations column. Off until
  `donationRollups.grantGifts` is configured.
* **rollcall** (nightly + on demand) — maintains the **Donor Roll Call** board (see "Donor Roll Call
  board" below) from the D1 ledger and the donor boards. Off until `donationRollups.rollCall` is
  configured; `rollCall: null` turns it off.

**Gift-history projections (docs/20 §5.5)** ride every recompute: each owner item gets a
`Gift Ledger (JSON)` text column — the full lifetime history as compact newest-first tuples
`[itemId, dateISO, cents, type, status, actingForItemId|'']` (the sixth element is the
affiliation model's — see below — empty string for a gift with no Acting for), sourced from the
D1 ledger so it includes archived gifts and their types — plus a markdown gift-history table in
the item description with a deep link per gift. The description write is **deliberately
non-fatal**: `set_item_description_content` returns a bare `Internal server error` for any
markdown on a board whose item view lacks the **Item description** widget, so a failure logs
"gift-history description skipped" and moves on rather than burning queue retries over a
redundant rendering of the JSON column. **Add that widget by hand to the item view of every owner
board** (open an item → **+** in the item view header → Item description) before the first sweep;
there is no API for it. Once it's there, writes succeed on items with no description yet (verified
on the sandbox 2026-10-30; the 2026-08-31 reading that the feature was off for the whole account
was wrong). The same bare error comes back past roughly 250 doc blocks, and every table cell is a
block, so a 70-row table fails at under 1KB (measured 2026-11-04; Monday doesn't document it). So
one description holds at most `DESCRIPTION_TABLE_ROW_BUDGET` table rows across its tables, and past
that Gift History shows the newest gifts with a line pointing at the JSON column. Provision the
column via `setup-owner-columns.mjs` (it's part of the 13-column set now).

**The Annual Giving Summary board (docs/20 §5.4)** — created by
`scripts/setup-annual-summary-board.mjs`, one item per closed fiscal year (Fiscal Year Ending, Total
Received, Gift Count, By Gift Type, Restated), written ONLY by the custodian's archive duty:
new years created once, and a closed year rewritten only when the ledger's totals changed (an
audit restatement — the Restated date is stamped). D1's `annual_summaries` stays authoritative;
the board is its staff-facing projection, wired via `custodian.annualSummaryBoardId` +
`annualSummaryColumns` in config.

Duties that touch many items **slice themselves** and report `remaining` + a cursor (re-run to
continue): the slices were sized for the Workers Free plan's 50 subrequests/invocation, Monday caps `items(ids:)`
at 100 ids — and note `items(ids:)` **silently returns 25 items unless you pass `limit: 100`**
(bit for real 2026-08-31: 75% of owners read back "missing"; the same default would silently
under-roll any donor with >25 gifts on one board — every batched read in `monday/client.ts`
now passes an explicit limit). The account is on Workers Paid now (confirmed 2026-09-29), so the per-run slice
constants in `custodian.ts` can grow — not yet done.

## Chartable gift labels and Donor Level (spec 2026-09-29)

**Chartable gift labels.** Monday charts group by status/dropdown columns, not formulas or text,
so the custodian's `classify` duty writes four status columns on each Donations board that has
`donationBoards[].columns.classification` configured: **Funding Stream** (Individual Giving,
Membership, Sponsorships, Grants & Contracts, Matching Donations, Other Program Revenue, Donor
Advised Funds, Event Tickets, Foundation & Corporate Gifts),
**Gift Size** (`< $100`, `$100–199`, `$200–999`, `$1k–4.9k`, `$5k+`), **Fiscal Quarter** and
**Gift Fiscal Year** (labels created on first write). Values come from `classifyGift` over the
gift's amount, date and type. It runs nightly and on demand
(`POST /custodian/run/classify` with the custodian Bearer secret), skips gifts already correct, and writes at most
`CLASSIFY_WRITES_PER_RUN` (300) gifts per run — repeat until `detail.remaining` is `0` (~13 runs
for the first ~3,800 gifts). Provision with `scripts/setup-classification-columns.mjs <donationsBoardId>`.

**Matched By Company (optional).** A relation column can't be a chart axis, but a status column can.
With `classification.matchingCompany` (a status column id, titled *Matched By Company*) and the
board's `columns.matchedBy` relation id both configured, classify copies the linked company's name
into that column on each gift and clears it when the gift has no Matched By link, so a chart can
group matching gifts by company. Create the column with no starter labels; classify creates one label
per company on first write. **Monday caps a status column at 40 labels**: a 41st distinct company's
write fails and is counted in the run's `failed` total, so watch that number as new matching
companies appear (about 30 on production at the time of writing). Left off, nothing changes.

**Acknowledgment Tier backstop.** With the optional `classification.acknowledgmentTier` column id
set, `classify` also keeps Donations' **Acknowledgment Tier** at **Major** for an Amount of $200
and up and **Standard** below (`acknowledgmentTier` in `rollups/classify.ts`). The board's own
automations set Tier when a gift is created and when its Amount changes; this is the nightly
backstop for any they miss. Production's first Worker-created gifts (`funraise-sync`, 2026-11-02)
all landed with a blank Tier, because the automations then fired only on an Amount *change*,
so a major online gift never reached "Major gifts to thank". A gift with no Amount keeps
whatever Tier it has; classify never clears the column. Both configs set it (production
`color_mm8qwcbp`, sandbox v4 `color_mm8j2m0m`).

**Webhook ignore rule.** The donation webhook drops any change to a classification column,
Acknowledgment Tier included (`ignored: classification column "<id>"`). Those columns are Worker-written, and Monday delivers
a webhook for every API write; without the rule each classify write would enqueue a recompute
for the gift's owner — the same self-inflicted flood as 09-03.

**Donor Level.** Every recompute also writes a **Donor Level** status column on People and
Organizations (`ownerColumnsByBoard[id].donorLevel`; created by `setup-owner-columns.mjs`):
**Leadership** when lifetime giving >= $5,000 (`leadershipLifetimeCents`); **Major** when lifetime
>= $500 (`majorLifetimeCents`) or largest gift >= $200 (`majorLargestCents`); otherwise **Donor**; no gifts, no level.
Thresholds and labels live in `donationRollups.donorLevel` (both configs); absent column id means
nothing is written. It is a status column, not a formula, so board views can group by it.

## Sponsorships section (spec `docs/superpowers/specs/2026-11-02-sponsorship-audit-history-design.md`)

Every Organizations recompute also writes a `## Sponsorships` section above `## Gift History` in
the item description: the paid (`Received`) cash and in-kind sponsorships of the last
`windowYears` years (calendar or fiscal, per `yearBasis`), one row each with date, event and
amount, plus per-year and overall totals (gift count in the Date column; cash and in-kind kept separate). It exists to be copied
into an email reply to a sponsor's auditor. **Organizations only**; People get no section. Every
sponsorship row is kept, and Gift History gets what's left of the description's row budget.
Prerequisite: the **Item description** widget on the Organizations item view (see "Gift-history
projections" above; there is no API for it).

**Config.** The `donationRollups.sponsorships` block: `organizationsBoardId`, `giftTypes` (cash
sponsorship types), `inKindGiftTypes`, `yearBasis` (`"calendar"` or `"fiscal"`), `windowYears`,
`pipelineBoards`. Three optional Donations-board columns feed it: `sponsorshipCycle` (text),
`inKindValue` and `sponsorshipPipelineLinks` (the reverse connect from Sponsorships). An absent
block changes nothing. `sponsorshipPipelineLinks` is **not configured yet in either
environment**: Sponsorships' reverse connect column doesn't exist until the board-linking backfill
(monday-migration `docs/29`) runs, so until then post-go-live sponsorships show `—` as their
event unless Sponsorship Cycle is typed.

**Event, in order:** the Sponsorship Cycle text; else the linked pipeline item's
`<event name> <group title>` (production configures Sponsorships and 2027 PROSPECTING - Sponsorships
with an empty event name, since their group titles such as `2027 BTWD` already name the event, so this
is just the group title);
else blank (`—`). Archived gifts keep their stored event (their
links read back empty). **In-kind value:** In-Kind Value, falling back to Amount when blank or 0.
Known limitation: a gift with a blank Amount is skipped by the recompute read entirely
(pre-existing), so staff must fill Amount on in-kind sponsorships.

**D1.** Migration `0012_gift_sponsorship_facts.sql` adds `gifts.sponsorship_event` and
`in_kind_value_cents` (NULL = not read yet; `''` / `0` = read and blank). The first recompute
after deploy rewrites each touched gift row once (`''` vs NULL), a one-time D1 write cost; the
account is on Workers Paid (see the operational findings above). `refreshFacts` and
`giftsForOwner` name both columns unconditionally, whether or not the `sponsorships` block is
configured, so every deployment, forks included, must apply 0012 before the new build goes live.

**Duties.** The custodian duty `sponsorships` backfills the facts nightly while there is work
(also `POST /custodian/run/sponsorships`; 5,000 gifts per run, repeat until `remaining: 0`). For
`yearBasis: "calendar"` a January 1 sweep rolls the Organizations' window over. It recomputes only
Organizations owners with a `giftTypes`/`inKindGiftTypes` gift (issue [GL#88](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/88): the full sweep costs tens
of thousands of Monday calls against the account's daily cap). With `yearBasis: "fiscal"` the
fiscal-start sweep includes them; a manual sweep on any other day, or with `?all=true`, covers
every owner.

**Owner check (read-only).** Sponsorships are only shown on Organizations, so check who owns the
paid sponsorship gifts (substitute the configured `giftTypes` plus `inKindGiftTypes`; `<database id>`
is the `DB` binding's `id` in `cloudflare.config.ts`, and the sandbox uses its own id and adds
`--mode sandbox`):

```sh
pnpm exec cf d1 query <database id> --sql \
  "SELECT owner_board_id, gift_type, COUNT(*) AS n FROM gifts WHERE status = 'Received' AND gift_type IN ('Sponsorship', 'In Kind Donation / Sponsorship') GROUP BY owner_board_id, gift_type"
```

Expected for `Sponsorship`: all but a handful on the Organizations board. Production load: 848 of
865; the other 17 are person-owned with no Organizations match, so list them for staff by item
id, year and amount only (no names in logs or tickets). That figure is for `Sponsorship` alone.
List them (substitute the configured `giftTypes`; `18437909779` is the production Organizations
board id):

```sh
pnpm exec cf d1 query <database id> --sql \
  "SELECT monday_item_id, substr(gift_date, 1, 4) AS year, amount_cents FROM gifts WHERE status = 'Received' AND gift_type = 'Sponsorship' AND removed_at IS NULL AND owner_board_id <> '18437909779' ORDER BY monday_item_id"
```

Many `In Kind Donation / Sponsorship` gifts are legitimately person-owned, because that Gift Type
also covers individuals' in-kind donations (which is why the section renders on Organizations
only); only the Organizations-owned in-kind rows matter for the section.

**Rollout, in order** (after merge; none of it is automated):

1. **Before merging or deploying**, apply migration 0012 to the remote D1s (sandbox
   `svbc-donation-rollups-sandbox` and production `svbc-donation-rollups`): `workers.yml`
   deploys the sandbox on merge to `main`, and an unmigrated D1 breaks every consumer message.
2. Confirm the Item description widget on the production Organizations item view.
3. Set `donation-rollups:writes` per `docs/runbooks/migration-hold.md` (`scripts/flags.mjs`).
4. Sandbox: migration 0012 already applied (step 1); `pnpm run deploy:sandbox`; run
   `POST /custodian/run/sponsorships` until `remaining: 0`, then `POST /custodian/run/sweep`
   until done; paste one company's section into a Gmail draft and confirm it stays a table.
5. Production: the same with `pnpm run deploy`; then spot-check three
   long-history sponsors against the sponsor history sheet.
6. Update the staff protocols in `monday-migration`: `reporting-grants-and-sponsorships.md` gets an
   "Answering a sponsor's audit request" part (in-kind sponsorships need Amount filled and the
   gift connected to its pipeline item); check `entering-payments.md` and
   `donor-data-entry-and-acknowledgement.md` say a sponsorship's Donor is the company and it is
   connected to its pipeline item. Copy them into their Box Notes, and point the Sponsorships
   board's "earlier years" description line at the company card.

## Employer Name from Affiliations

Adding or changing an affiliation updates the person's `Employer Name` to the organization's name,
gated on `config.affiliations.employerSync` (absent = off). The Affiliations board's webhooks reach
the same route as kind `affiliation`; only Person, Organization, Status and Primary count, so the
attributed totals below don't trigger it. The consumer reads all of the person's affiliations and
picks with `employerNameFor` (`src/affiliations/employer.ts`): `Current` only, the `Primary` one
first, then the one that just changed. With nothing current (`Draft` or `Former`) the column keeps
its value. Deleting an affiliation re-derives it from the person's remaining ones, and deleting
their last one clears it. A deleted item's Person link reads back empty, so the consumer finds the
person in D1: the `affiliations` table (this path now writes it too), else the owner on the
affiliation's last pending row. An affiliation the Worker never saw before it was deleted has
neither, and is logged and skipped. It runs on change only: people whose affiliations nobody
edits keep their Salesforce value, and a staff edit to the column lasts until the next affiliation
change. Re-run `setup-webhooks.mjs` after deploying to subscribe the board (`create_item`,
`change_column_value`, `item_deleted`, `item_restored`).

## Affiliation model (Plan 2)

A gift a Primary Contact drove **for an organization** — rather than personally — carries an
"Acting for" attribution to an Affiliation item (Person + Organization, on its own Affiliations
board). This model adds two new money rollups on top of phase 1's per-owner ones, gated entirely
behind `config.affiliations`: `null` (the default) turns off every behavior described here — the
consumer skips phase 2 outright, and the custodian skips reconcile legs 5/6. The one exception is
the bootstrap script, which populates the `affiliations` table from artifacts unconditionally
(it's not gated on this config flag) — see Bootstrap below.

**What phase 2 writes and reads.** After the phase 1 owner write, the consumer
(`src/consumer/processBatch.ts`) recomputes:

* **Attributed Giving / Attributed Gift Count / Last Attributed Gift** on the affiliation(s) a
  gift is tied to — its own affiliation, and, if the gift's "Acting for" just changed, the
  affiliation it moved away from too, so the old tenure's totals don't stay stale
  (`affectedAffiliations`). Lifetime totals, not fiscal-year split — there's no This/Last Year
  for an affiliation.
* **Organizational Giving** on every Person those affiliations belong to — the sum, across all
  of a person's affiliations, of what they've driven for every organization they're linked to
  (computed from the D1 ledger, like the attributed totals above). Which Person an affiliation
  currently belongs to is re-read fresh from Monday each time (`getAffiliationSummary`), since
  the Affiliation → Person link can be re-pointed on Monday directly; D1's `affiliations` table
  remembers the *previous* person for exactly that case, so a re-point still zeroes out the
  person who lost the tenure instead of leaving their total stuck at its last value.

Both are full recomputes from the D1 `gifts` ledger (via the new `acting_for_item_id` column and
the `affiliations` table, migration `0007_affiliations.sql`), the same self-healing design as
phase 1's owner rollups. The gift-history markdown gains a "Driven for organizations" section for
a Person who drives giving for one or more organizations (non-fatal like the rest of the
description write, and omitted — not shown as a $0 row — for an affiliation with no gifts). The
`Gift Ledger (JSON)` tuple format above already carries the affiliation this gift was attributed
to, so the ledger and the Attributed/Organizational rollups always agree on provenance.

**Archived-gift rule.** `gifts.acting_for_item_id` is kept unchanged for archived gifts — an
archived item's `board_relation` columns read empty on Monday (see "Why a D1 reverse index"
above), so re-deriving "Acting for" from a live fetch would silently blank out every archived
gift's attribution. The recompute path only refreshes `acting_for_item_id` from a Donation it can
still read the column on.

**Bootstrap.** Before merging the branch that adds this affiliation model, apply migration
`0007_affiliations.sql` to the remote D1 database **first**:
`wrangler d1 migrations apply svbc-donation-rollups --remote`. Apply it before the new code is
deployed — by `pnpm run deploy`, or on merge by `deploy-production`, now that it has a `production` entry
(root README, "Deploys") — because the consumer's `refreshFacts` names the `acting_for_item_id` column unconditionally (phase 1 or
not) — an unmigrated remote D1 breaks every consumer message the moment the new build goes live,
not just the affiliation-specific ones. Once the migration is applied,
`scripts/bootstrap-gifts-from-artifacts.mjs` writes two SQL files — gifts
(`--out`, default `bootstrap-gifts.sql`) and affiliations (`--out-affiliations`, default
`bootstrap-affiliations.sql`) — both applied the same way:
`wrangler d1 execute svbc-donation-rollups --remote --file <file> -y` (see "Bootstrap history"
above for the exact commands). It refuses, without `--force`, when a gift's "Acting for" target
or an affiliation's Person isn't a migrated People item — a superseded or incomplete artifact set,
the same guardrail reasoning as the existing owner/board checks.

**Provisioning.** `scripts/setup-affiliation-columns.mjs` (same shape as
`scripts/setup-owner-columns.mjs`) ensures the Affiliations board has `Attributed Giving`
(numbers, currency), `Attributed Gift Count` (numbers), and `Last Attributed Gift` (date),
locates its existing `Person` board_relation column (this one it never creates — it must already
exist, and the script errors if it's missing or the wrong column type), and ensures
`Organizational Giving` (numbers, currency) on every People board passed to it. It also reads the
Donations board id out of `config/sandbox.json` (or `svbc.json` for production) and looks up that board's `Acting for` column, so
the printed output is ready to paste straight into config — `affiliations`,
`organizationalGivingByBoard`, and a reminder with the `actingForLink` column id.

**Reconcile legs 5/6.** The custodian's nightly reconcile duty gained two more legs once
`config.affiliations` is set: leg 5 compares every affiliation's ledger total against its
`Attributed Giving` column, leg 6 compares every person's ledger total against their board's
`Organizational Giving` column. Both are sliced and cursored like the owner walk
(`affiliationCursor`/`personCursor` in the run's `detail`, 2,000 ids — 20 `getItemsColumnsText`
calls — per leg per run), and — unlike legs 3/4, which are cheap enough to ride along with an
owner slice — they only spend Monday subrequests in an invocation whose owner slice came back
empty, to stay under the Workers Free plan's 50-subrequest cap. Each run's `detail` report
carries `affiliationRemaining` and `personRemaining` to show progress; how many nights a full
cycle takes depends on the board sizes and is visible in `custodian_runs`, not a fixed number here.
An empty column against a $0 ledger total is not a mismatch, since most zero-total rows have never
been written. Leg 6 reads every configured board's `Organizational Giving` column rather than the
one `person_board_id` names, because that id stays stale after a person moves boards until the
affiliation next recomputes. Leg 5 runs once per pass, keeping its cursor until leg 6 finishes.
Now that the account is on Workers Paid (confirmed 2026-09-29), the per-run slice constants
(`RECONCILE_AFFILIATIONS_PER_RUN` and `RECONCILE_PERSONS_PER_RUN` in `src/custodian/custodian.ts`)
can grow to complete cycles faster — not yet done.

**Subrequest budget in the consumer.** `getAffiliationSummary` costs two Monday subrequests per
affiliation touched. A single gift touches at most two affiliations (its own, plus one it moved
away from), so this is nowhere near the Free plan's 50-subrequest cap — but a bulk re-point
(many gifts changing "Acting for" in one deploy) could approach it if it ever landed in one
consumer invocation. `cloudflare.config.ts`'s consumer `maxBatchSize` (10 on Workers Paid's
1,000-subrequest cap) keeps that bounded — phase 1 costs `4 + ceil(gifts / 100)` Monday
subrequests per message, plus phase 2 adds 3 calls per affected affiliation and 1 call per
affected person.

**Deferred.** Non-money rollups — registrations, volunteer hours, activities — are out of scope
for this plan; a Person's or Organization's non-giving activity isn't touched here. Also
deferred: re-pointing a gift's Donor link after cutover (bulk corrections), which belongs to the
resolver Worker in Plan 3, not this one.

## The Closed Won filter — read this before touching the Status column

The rollup filters on `Status === 'Received'` **exactly** (config: `donationRollups.receivedStatusLabel`).
This is deliberate and load-bearing: `salesforce-import` gives the 438 stale-stage `Closed Won`
records a *different* label — `'Received (Historical)'` — specifically so this Worker excludes
them from ongoing totals the same way `Salesforce.IsWon` already did in the original NPSP rollups
(`Closed Won` has `IsWon = false`; only `Posted` is `true` — see gotcha #10). **If the Donations
board's Status vocabulary is ever changed to merge those two labels back together, this Worker
will silently start over-counting Lifetime Giving again** by the same ~$40,659.59 that fix was
for. Don't rename `'Received (Historical)'` to `'Received'` without updating this filter (or
better, without re-deriving whether the two should really be merged) at the same time.

## Donor Roll Call board

The Annual Impact Report's donor roll call as a Monday board (spec
`../docs/superpowers/specs/2026-11-02-donor-roll-call-board-design.md`; the rules are
monday-migration `docs/40` §3). **Donor Roll Call** has one group per fiscal year (`FY2027 (in
progress)`, `FY2026`, newest first) and one item per donor per year: a household (people sharing
a **Household ID**), an individual, an organization, or the pooled Anonymous row. Columns: Name
(the Household Greeting, or Recognition Name for an organization, else Name), Fiscal Year, Tier
(`$50,000+` down to `Under $100`), Type, Listed (`Listed` / `Don't list`), Total, Gifts, People,
Organization, Review Note, Row Key (`2026|household:<Household ID>`, `2026|item:<itemId>`,
`2026|anonymous` — the identity the Worker matches on; don't edit it) and Household Name (the
item's Name again, as a cell that exports and sorting keep; optional `columns.householdName`,
spec §10.2, backfilled by the first runs after it's configured). Donors with **Don't List in
Recognition** checked stay on the board marked `Don't list`, so totals still add up; the saved
views leave them out. A person or household member with **Do Not Solicit** checked (it carries
Salesforce's Do Not Contact) makes the row `Don't list` too, decided 2026-11-02; its Review Note
still says "Do Not Solicit is checked on …". Organizations have no Do Not Solicit.

**Mailing Address** (optional `columns.mailingAddress`, spec §11) copies the donor's Address: for a
household, the first member who has one. Fix an address on the donor, not the board. The cell is
blank when no address is on file, or when any member has **Do Not Mail** checked, so an export
can't mail someone who opted out; the Review Note names them. The Review Note also flags household
members whose addresses differ and an address with no street number or ZIP. The Anonymous row has none.

**The duty.** `rollcall` runs nightly from the custodian cron, behind the `donation-rollups:writes`
switch. It reads the ledger (`gifts` for `firstFiscalYear` through the current year, archived gifts
included, so closed years recompute without touching Donations), refreshes `roll_call_credits`,
reads People, People (Historical) and Organizations, computes the rows, and diffs them against the
board by Row Key: only differing cells are written, at most `writesPerRun` (500) per run, with
`remaining` reported. Closed years recompute too, so a late correction to an old gift shows up.
On demand:

```sh
curl -X POST -H "Authorization: Bearer $CUSTODIAN_SECRET" \
  'https://rollups.workers.sandbox.bikesiliconvalley.org/custodian/run/rollcall'
```

**Mass-delete guard.** A run that would delete more than `max(10, 10% of the board's distinct
items)` rows (gone and duplicate deletes together; an item a paging race reads twice counts once
and is never its own duplicate), or whose computed rows are empty while the board has items, applies nothing and says
so in its report (a failed upstream read must never empty the board). Check the ledger and donor
reads, then re-run with `POST /custodian/run/rollcall?force=1` to apply anyway. A board Monday
doesn't return at all (deleted, or not visible to the token) fails the run outright, naming the
board id, rather than reading as empty. Gifts dated after the current fiscal year (a typo'd
Fiscal Year Ending) are ignored, so they never get a year group of their own.

**`roll_call_credits`** (migration `0011`). The ledger can't credit three kinds of gift: Matched By
isn't stored in `gifts`; gifts with no Donor never reach the ledger (the consumer finds a gift
through its Donor link); and the Anonymous Donor flag isn't stored. Rather than make
`gifts.owner_item_id` nullable (which touches every owner-keyed query), the duty owns a side
table: each night it pages the active Donations items and upserts a row for every gift whose
credit isn't simply its Donor — a Matching Donation with Matched By, anything marked Anonymous
Donor, anything with no Donor — plus an `unmatched_match` flag for an employer match with no
Matched By. A row is dropped when its gift no longer qualifies or is deleted. An Anonymous or
Matched By row is kept whether or not its gift counts tonight (any year, any status or gift type,
a blank Date), and only clearing the flag or deleting the gift drops it: the ledger keeps its own
copy of a gift's facts, which lags the board until the consumer's next recompute (or never
refreshes, for a gift whose Amount was cleared), so it may still count a gift the board says
doesn't. Dropping the row there would credit
the gift to its Donor by name. A gift whose Date was cleared leaves the ledger on that recompute;
its flagged row is still kept, for the nights before it and for when the gift is dated again. Whether a gift counts is decided once, when the roll call is
computed, from whichever copy it has. When a gift
archives its row is **kept** and stamped `archived_at` (an archived item's connect columns read
back empty, so it can't be recomputed from Monday); that keeps closed years reproducible. The first
night fills the table; no backfill is needed. A gift's year is its Fiscal Year Ending, or derived
from its Date when that cell is blank — the same fallback as the ledger (see "A blank Fiscal Year
Ending cell" below). If the Donations read comes back empty while live rows are stored, the run
refuses to refresh (a failed read, not every gift deleted at once). A flagged employer match whose
ledger row isn't there yet (the consumer hasn't recomputed it) isn't counted that night; the
report counts it as `pendingLedger`, which normally clears by the next run.

**Recognition Fiscal Year** (spec §10.1). A text column on Donations, set by staff, never by the
Worker. Blank counts the gift in its own fiscal year; `2026` or `FY2026` counts it in FY2026
instead (sponsors who prepay for next year's event). It moves the year, never the donor, and the
gift counts in exactly one year. A future year waits until that year begins; an unreadable value
is ignored and listed in the run's summary (`badRecognitionYears` in the detail). The value rides
on a `roll_call_credits` row (`recognition_fiscal_year`, migration `0013`), so it survives the gift
archiving. **An archived gift:** restore it (Donations → board menu → Archive → Restore), set the
column, and leave it active at least until the next nightly run has recorded it; it may then be
archived again by hand (the custodian never re-archives a restored gift itself, since the ledger
still marks it archived). Optional `donations.columns.recognitionFiscalYear`.

**In-kind value** (spec §10.3). A gift with no Amount counts its In-Kind Value, as the old
script did. The duty reads In-Kind Value on its nightly pass (the ledger's `in_kind_value_cents`
was never filled on production) and carries it on a credits row, kept when the gift archives.
Optional `donations.columns.inKindValue`; absent, Amount only.

**Dry runs.** With the write switch `off`, the duty runs against recording proxies, so
`refreshCredits`'s upserts to `roll_call_credits` aren't persisted either. The plan it logs is
computed from the table as stored, so for a gift whose credit changed since the last live run —
newly anonymous, newly Matched By, or the very first run, before the table is filled — a dry run's
rows can differ from what a live run would write.

### Setup

1. **Household columns.** The People boards need **Household ID** and **Household Greeting**.
   monday-migration's `scripts/copy-household-greetings.mjs --people <id> [--people-historical <id>]
   [--execute]` creates and fills them from Salesforce (dry run by default).
2. **Create the board and donor-side columns** (idempotent; same-titled columns are reused, so it
   is safe to re-run with `--board <id>`):

   ```sh
   MONDAY_API_TOKEN=... node scripts/setup-roll-call-board.mjs --workspace <id> [--name "Donor Roll Call"] \
     [--board <existingId>] --people <id>[,<id>] --organizations <id> --donations <id>
   ```

   It creates the board **private** (it holds donor names and giving totals; a public board is
   open to every member of the account), so **subscribe only the staff who need it**: whoever owns
   the report and whoever prints the roll call. To make an existing board private,
   a board owner or admin sets it in the Monday UI (board menu, then settings or permissions, then
   Private). The repo's `../scripts/make-boards-private.mjs` does the same, but only after its API
   pin is raised to 2026-10 (`change_board_kind` doesn't exist in 2026-07) and with an account
   admin's token; the sandbox integration token gets `USER_UNAUTHORIZED`. It creates
   the board with the ten columns (Tier, Type and Listed seeded with every label the duty
   writes, since the duty never creates labels), adds **Don't List in Recognition** (checkbox) to
   each People board and Organizations and **Recognition Name** (text) to Organizations, looks up
   the existing columns the duty reads, adds **Recognition Fiscal Year** (text) to Donations and
   **Household Name** (text) to the board (2026-11-03, spec §10), creates the three saved views, and prints the
   `donationRollups.rollCall` block for `config/{sandbox,svbc}.json`. Sandbox v4 (board
   `18438156633`) is in `config/sandbox.json`:

   ```json
   "rollCall": {
     "boardId": 18438156633,
     "firstFiscalYear": 2026,
     "excludedGiftTypes": ["Contracts", "Public Contract", "Contract Income", "Taxable Sales"],
     "writesPerRun": 500,
     "columns": { "fiscalYear": "text_mm8qzwa", "tier": "color_mm8q7wfp", "type": "color_mm8q99m",
       "listed": "color_mm8qk8ef", "total": "numeric_mm8qwz2e", "gifts": "numeric_mm8q7gh",
       "people": "board_relation_mm8qkvrn", "organization": "board_relation_mm8qqr7m",
       "reviewNote": "long_text_mm8qwxsq", "rowKey": "text_mm8qz41q", "householdName": "text_mm8rga06",
       "mailingAddress": "text_mm8s8km4" },
     "donations": { "boardId": 18437342657, "columns": { "amount": "numeric_mm8hn1b2", "date": "date_mm8hfsvm", "status": "color_mm8hshet",
       "fiscalYear": "text_mm8hpk76", "giftType": "color_mm9arcwx", "donorLink": "board_relation_mm8hhdk7",
       "matchedBy": "board_relation_mm8hs607", "anonymous": "boolean_mm8h4a5h",
       "inKindValue": "numeric_mm8hpt4q", "recognitionFiscalYear": "text_mm8rsesm" } },
     "people": {
       "18437342592": { "householdId": "text_mm8qmhc8", "householdGreeting": "text_mm8qzmk6",
         "householdEmail": "email_mm8hj3f8", "doNotSolicit": "boolean_mm8h1x0b", "dontList": "boolean_mm8qmb9v",
         "address": "text_mm8hf280", "doNotMail": "boolean_mm8h9h24" },
       "18437342607": { "householdId": "text_mm8qh43v", "householdGreeting": "text_mm8qqva9",
         "householdEmail": "email_mm8hzsdg", "doNotSolicit": "boolean_mm8h56b4", "dontList": "boolean_mm8qxc1f",
         "address": "text_mm8htsg", "doNotMail": "boolean_mm8h59aw" } },
     "organizations": { "boardId": 18437342579, "columns": { "recognitionName": "text_mm8q3rj", "dontList": "boolean_mm8qt96y",
       "address": "text_mm8ht7ja" } }
   }
   ```

   `firstFiscalYear` is the first year the board covers; `excludedGiftTypes` defaults to
   `["Contracts"]`; `writesPerRun` to 500. `columns.householdName`, `donations.columns.inKindValue`
   and `donations.columns.recognitionFiscalYear` are optional (absent = off), so a build can
   deploy before the setup run adds them. So is `columns.mailingAddress` (spec §11), which the setup
   run adds as **Mailing Address**; without it, the optional `address` and `doNotMail` ids under
   `people` and `organizations` aren't read. `"rollCall": null` (or omitted) turns the duty off.
3. **Deploy order: apply migrations `0011` and `0013` to the remote D1 BEFORE deploying** a build that carries
   the duty (`pnpm exec cf d1 migrations apply <database id>`), or the nightly run fails on the
   missing `roll_call_credits` table or its `recognition_fiscal_year` column. Then set the write switch `on` and trigger a first run
   with `POST /custodian/run/rollcall`.

### Saved views

`setup-roll-call-board.mjs` creates these three table views through `create_view_table` (filter
plus sort worked), each sorted by Total, largest first:

* **This year so far** — Fiscal Year is the in-progress year and Listed is `Listed`.
* **Last closed year** — Fiscal Year is the most recently closed year and Listed is `Listed`. This
  is the one to export for the report.
* **Needs review** — Review Note is not empty.

Neither year view filters on Tier: every listed donor from $1 up appears, and the Tier column still
shows each donor's level (including `Under $100`). Changed 2026-11-02 at the request of SVBC
development; the live views on both boards were already updated to match.

A filter can't say "the in-progress year", so the two year views name the fiscal years as of the
day the script ran (sandbox: 2027 and 2026). **Every July, edit the Fiscal Year value in those two
views** (and re-running the script won't — it leaves existing views alone).

## Fiscal year, not calendar year

`This Year` / `Last Year` bucket by SVBC's fiscal year (July–June, `Organization.FiscalYearStartMonth
= 7`) via the `Fiscal Year Ending` column `salesforce-import` already writes on every Donation
(`transform/fields.ts`'s `fiscalYear()`), not a fresh date computation here. `currentFiscalYear()`
in `src/rollups/compute.ts` reimplements the same July-rollover rule locally (this Worker doesn't
share code with `salesforce-import` — each Worker is self-contained per the root README) so "this
year" always means the fiscal year, matching the reporting basis decided for gotcha #1.

**A blank Fiscal Year Ending cell is treated as missing, not as year 0.** `getDonationsByIds`
falls back to `fiscalYearFromDate(Date)` whenever the column is unconfigured *or* the cell is
blank/whitespace — checked as text, the same way Amount is, because `Number('')` is `0` and a
gift bucketed into fiscal year 0 silently vanished from This Year / Last Year (observed live on
the CRM Sandbox 2026-09-17: a hand-created gift with no Fiscal Year cell wrote This Year Amount
$0 on its donor). This mattered post-cutover, not just for hand entry: until `funraise-sync`
stamped the column on create (same day), every Funraise gift would have hit it.

**Decision (2026-09-17): this Worker does not backfill the column.** Deriving from Date is
enough for correct rollups, and writing back to the Donations board it subscribes to would mean
a write-scoped token plus a `change_column_value` webhook re-triggered by our own write on every
new gift. The column exists for staff (board views/filters grouped by fiscal year, and the
`Fiscal Year Ending` grouping `salesforce-import` already stamps on every migrated gift), so
**the writer that creates the item should stamp it** — `funraise-sync` does, on create, from the
transaction's `createdAt` with the same July rule (see its README, "Field mapping"). Hand-entered
gifts, and any Funraise gift whose `createdAt` couldn't be parsed, roll up correctly via this
fallback but show a blank Fiscal Year Ending on the board **until the nightly `classify` duty fills
it** (added 2026-11-11, for the manual entry form: it has no writer to stamp the column). `classify`
fills only a blank (or whitespace) cell, from the date by the same July rule, and never overwrites a
stamped value, so the Decision above (rollups themselves don't backfill) stands. The write fires the
board's `change_column_value` webhook like any other edit, which queues one cheap recompute for that
donor.

## Config

`config/sandbox.json` holds real ids verified against the CRM Sandbox v2 boards (2026-08-31), not
placeholders — re-verify against production board ids before deploying for real, since the
sandbox gets rebuilt before cutover:

* `fiscalYear` — required, `{ "startMonth": 7, "timeZone": "America/Los_Angeles" }` for SVBC
  (July–June, named for the year it ends in, matching the Fiscal Year Ending column). "Today" for
  This/Last Year and for the custodian's sweep (day 1 of `startMonth`) and archive (day 15) is
  read in `timeZone` — before issue [GL#27](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/27) it was UTC, so This Year rolled over at 5pm Pacific on
  June 30. `startMonth` also derives a gift's fiscal year from its Date when the column is blank.
* `donationRollups.donationBoards` — now a single entry: the archive-in-place Donations board
  (docs/20 retired the 9-era-board split), with its `columns` block (Donor-link, Amount, Date,
  Status, and Fiscal Year Ending — `null` still supported for boards without one; this Worker derives it
  from Date instead in that case, and also whenever the cell is blank, see `fiscalYearFromDate`
  in `rollups/compute.ts` and "Fiscal year, not calendar year" above). `fiscalYear` must be
  the **text** column titled `Fiscal Year Ending` (`text_mm70czyd` on the sandbox v2 board),
  not the older numbers column titled `Fiscal Year` (`numeric_mm6jm0g4`) that `salesforce-import`
  stopped writing when it switched the title/type (its commit `219b47d`). The two coexisted on
  the board as of 2026-09-17 with the numeric one stamped only on pre-switch loads, so pointing
  here at the numeric column would leave every newer gift on the Date fallback. Either column
  type parses the same way — `getDonationsByIds` reads the cell's `text`, not its typed value.
  Whether the stale numeric column should be deleted from the board is an open question (see
  "Not yet done"), not something this Worker or its scripts do. The list
  stays an array on purpose — a second board (e.g. a future workspace split) is config + one
  `setup-webhooks.mjs` run, not code. **Every board id here needs its own webhook subscription**
  — Monday webhooks are board-scoped.
* `donationRollups.ownerColumnsByBoard` — keyed by the **real Monday board id** (a string), one
  entry per board a Donation's Donor connect column can point to. Confirmed against the sandbox
  this is three boards, not two — People, People (Historical), and Organizations — each with
  independently generated column ids for the same twelve rollup fields (Lifetime Giving, Gift
  Count, First Gift, This/Last Year amount+count, Largest/Smallest/Average, Last Gift date+amount).
  A donor whose owner board isn't a key in this map fails loudly (retried via the queue), not
  silently skipped — add the board before donors can land there, don't wait for the failure.
* `donationRollups.membership` (null = off), the per-board eight-key `membership` column ids
  under `ownerColumnsByBoard`, and the Donations board's `termStart`/`termEnd`/`membershipType`
  column ids together configure the membership activity rule — see "Membership — the activity
  rule" above.
* `donationRollups.membership.minAmountCents` — the "given at least $1" gate (100): a Received
  Donation below it neither starts nor extends a run after `fromISO`. Migrated terms before
  `fromISO` ignore it.
* `donationRollups.volunteerBoards` — **empty (`[]`) in SVBC's deployment**: volunteering is read
  from the Volunteers board alone (`historicalVolunteerBoards`, below), where eventbrite-sync
  writes Eventbrite volunteer sign-ups. The Event Registrations mechanism remains for forks:
  the Event Registrations board(s) whose check-ins count as volunteering: `boardId`; `columns` with `attendee` (the People link), `event` (the Event link),
  `attendance`, `role` and `hours` (`null` until the Hours column exists — blank counts as 1
  hour); `eventBoard` (`boardId` and `columns.start`, the Events board's Start date, which dates
  the check-in); `volunteerRoleLabels` (`["Volunteer"]`) and `countedAttendanceLabels`
  (`["Attended"]`). Required (may be an empty array) whenever `membership` is on. **Every board
  here needs its own webhook subscription**, as with `donationBoards` — `setup-webhooks.mjs`
  covers both lists.
* `donationRollups.historicalVolunteerBoards` — the Volunteers board(s): `boardId`,
  `columns` (`volunteer`, `date`, `hours`, `status`, and optional `historical`) and
  `countedStatusLabels` (`["Completed"]`). Required (may be `[]`) whenever `membership` is on.
  Read by the `membership` duty's `load-volunteers` phase on an `all=true` pass (the full
  recompute), and **every night** by the nightly membership run, which upserts the rows that
  are new or changed and enqueues only their owners (nothing, when the board is unchanged; at most
  3,500 owners a night, the rest next night). Owners are enqueued (delayed 120 s) before the rows
  are stored, so a failure re-sends rather than loses. There
  is **no webhook**, so new Eventbrite volunteering (a `Completed` row, dated by its Date column)
  counts by the next morning's run, up to a day later, not per webhook; a manual
  `all=true` remains the full recompute. Under write switch `off` the nightly load only computes
  and logs; under `hold` the duties are skipped. Canceled, RSVP and No-show rows, and rows with no Volunteer link, add
  nothing; several same-day rows extend a term once. With `columns.historical` (the Historical
  checkbox) configured, a row that is not Historical qualifies on status + Volunteer link + date
  with no Hours (Eventbrite has none), while a Historical row (the migrated 2014–2020 shifts)
  still needs Hours >= 1. Without it, every row needs Hours >= 1.
* `donationRollups.recurringGifts` — `null` or omitted keeps the `recurring` duty off. Otherwise
  `{ boardId, columns: { donorLink, status }, activeStatusLabel }`: the Recurring Gifts board, its
  Donor connect column and Status column, and the label that means active (`"Active"`). At least
  one `ownerColumnsByBoard` entry then needs `hasActiveRecurringGift`: the People board's
  **Has Active Recurring Gift** checkbox column id (People and People (Historical); Organizations
  has none). No webhook.
* `donationRollups.grantGifts` — `null` or omitted keeps the `grants` duty off. Otherwise
  `{ boardId, columns: { status, fiscalYear, donations, amount }, statusLabels, fiscalYearsBack }`:
  the Grants & Contracts board, its Status, FY Secured (labels like `FY2026`), Donations connect and
  Grant Amount columns, the Status labels that mean the money is coming, and how many fiscal years
  before the current one to check (optional, 0-10, default 1). No webhook.
* `affiliations` — `null` until the Affiliations board exists (every affiliation-model behavior is off); otherwise `{ boardId, columns: { personLink, attributedGiving, attributedGiftCount, lastAttributedGift } }` — the Person connect column and the three rollup columns on the Affiliations board (`scripts/setup-affiliation-columns.mjs` prints the block). When set, every `donationBoards[]` entry must have `columns.actingForLink` (the Donations board's "Acting for" connect column).
* `donationRollups.ownerColumnsByBoard["<board id>"].organizationalGiving` — optional, People boards only; an owner board without it (Organizations, or a People board before the setup script has run) is skipped with a `console.warn` naming the board — the consumer never retries over it, and reconcile leg 6 skips those persons.

## APIs & auth

* **Monday.com webhooks** — one pair (`create_item` + `change_column_value`) on the single
  Donations board, pointed at the deployment's `/webhooks/monday/donations` route
  (`https://rollups.workers.sandbox.bikesiliconvalley.org` for the sandbox environment;
  the production-named Worker once production boards exist) with the
  shared secret embedded in the URL (`?secret=`, matching the Worker's `MONDAY_WEBHOOK_SECRET`).
  Second factor (issue [GL#110](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/110)): with `MONDAY_SIGNING_SECRET` set, the `Authorization` JWT Monday
  signs app-created webhooks with is verified too, and `MONDAY_WEBHOOK_JWT_REQUIRED = "true"`
  (set in both environments since 2026-11-19) rejects unsigned deliveries; rollout table and operator steps in the root README, "Monday's
  signed webhook JWT". The URL secret is compared in
  constant time and **fails closed** since issue [GL#27](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/27): with the secret unset or empty every
  delivery — handshake included — gets a 401, so local dev needs it in `.dev.vars` too.
  Managed by `scripts/setup-webhooks.mjs`, which also prunes retired boards' subscriptions (the
  era boards' 18 old ones). Pass `--config config/sandbox.json` to subscribe the sandbox
  boards; the default reads `config/svbc.json`. The subscription-creation handshake POSTs `{"challenge": "..."}` to
  the webhook URL, which is echoed back verbatim — handled in `src/webhook/route.ts`, and is
  also what a new subscription's secret check has to pass, so a wrong secret at subscribe-time
  fails loudly rather than silently. Note the API cannot read back a webhook's URL, so a lost
  secret means rotate (`cf workers secrets update MONDAY_WEBHOOK_SECRET --worker svbc-donation-rollups`, redeploy, re-run
  `setup-webhooks.mjs`), not recover.
* **Custodian routes** — `CUSTODIAN_SECRET`, a separate random value sent as
  `Authorization: Bearer <secret>` (issue [GL#63](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/63)). It never appears in a URL, so it stays out of
  Monday's config and request logs, and rotating it (`cf workers secrets update CUSTODIAN_SECRET --worker svbc-donation-rollups`)
  touches no webhook subscription. Same constant-time, fail-closed check as the webhook.
* **Monday.com GraphQL API** — from the `monday-auth` broker, not a stored token. Both
  deployments bind `MONDAY_AUTH` (a worker binding in `cloudflare.config.ts`) to its `SyncToken` entrypoint — the
  *SVBC Staff Sync* OAuth app — which owns the token and its refresh;
  `src/monday/graphql.ts` `tokenProviderFor` asks it per request and re-asks once on a 401.
  Design: `docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md`.

  | Setting | Production (`svbc-donation-rollups`) | Sandbox (`--mode sandbox`, `svbc-donation-rollups-sandbox`) | Operator scripts (`scripts/*.mjs`) |
  | --- | --- | --- | --- |
  | Monday access | `MONDAY_AUTH` → `svbc-monday-auth` / `SyncToken` | `MONDAY_AUTH` → `svbc-monday-auth-sandbox` / `SyncToken` | `MONDAY_API_TOKEN` in the operator's shell; `setup-webhooks.mjs` prefers `MONDAY_AUTH_URL` + `START_KEY` (the broker's `/oauth/webhooks`, so deliveries are signed, [GL#110](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/110)) |
  | `MONDAY_API_TOKEN` secret | none (deleted 2026-11-19 after the cutover; do not add one back) | none (same) | — |
  | `MONDAY_WEBHOOK_SECRET`, `CUSTODIAN_SECRET` | `cf workers secrets update … --worker svbc-donation-rollups` | `cf workers secrets update … --worker svbc-donation-rollups-sandbox` | `setup-webhooks.mjs` needs `WEBHOOK_SECRET` |
  | `MONDAY_SIGNING_SECRET` (required, [GL#110](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/110)) | `cf workers secrets update … --worker svbc-donation-rollups` | `cf workers secrets update … --worker svbc-donation-rollups-sandbox` | — |

  With neither the binding nor the secret, building the Monday client throws a config error
  naming both, rather than sending an empty `Authorization` header. Local `cf dev` has no
  broker to call, so put a `MONDAY_API_TOKEN` in `.dev.vars` for it.

## Non-destructive by design

Every board id in `config/sandbox.json` is a CRM Sandbox v4 id (workspace `18210301`), and every
id in `config/svbc.json` is a production id, taken from `salesforce-import`'s production load.
`config/split.test.ts` fails if the two share any id, so the sandbox Worker can't write to a
production board. When boards are rebuilt, **re-verify every id in the affected config against
that workspace directly** before deploying. Don't assume sandbox and production share ids just
because the schema matches, and follow "Resetting for new board ids" below.

## Resetting for new board ids

When the boards this Worker reads and writes are deleted and rebuilt (a cutover retry — private
runbook, Rollback step 8 — or a sandbox rebuild), every Monday item id in D1 is dead. The
bootstrap (`bootstrap-*-from-artifacts.mjs`) replaces `donation_links`, `pending_recomputes`,
`gifts` and `affiliations` wholesale, but nothing replaces the rest: `volunteer_activity` is
upsert-only, so owners from the old boards would survive and count toward the membership rule,
and a kept `custodian_runs` row is the resume point of a sliced sweep or archive, which would
pick up partway through the new boards.

**First:** set the switch to `hold` (`node scripts/flags.mjs donation-rollups writes hold --env
production`): the daily custodian run is skipped and the recompute queue pauses, so nothing
writes back what this clears. Disable the old boards' webhooks (or delete the old boards).

```sh
# 1. Export, to somewhere outside the repo (it holds donor amounts and item ids). cf has no D1
#    export, so this one stays on Wrangler (still a devDependency; it has its own `wrangler login`,
#    and CLOUDFLARE_ACCOUNT_ID names the account, the accountId in cloudflare.config.ts).
CLOUDFLARE_ACCOUNT_ID=<account id> pnpm exec wrangler d1 export svbc-donation-rollups --remote --output <dir>/svbc-donation-rollups.sql

# 2. Clear every table keyed by an old item id, and the old summary items. <database id> is the
#    DB binding's id in cloudflare.config.ts.
pnpm exec cf d1 query <database id> --sql \
  "DELETE FROM donation_links; DELETE FROM pending_recomputes; DELETE FROM gifts; DELETE FROM affiliations; DELETE FROM volunteer_activity; DELETE FROM owner_recomputes; DELETE FROM owner_leases; DELETE FROM membership_baseline; DELETE FROM custodian_runs; UPDATE annual_summaries SET monday_item_id = NULL;"

# 3. Check: every column is 0. (One row of subqueries: D1 refuses a UNION ALL this long,
#    "too many terms in compound SELECT".)
pnpm exec cf d1 query <database id> --sql \
  "SELECT (SELECT COUNT(*) FROM donation_links) AS donation_links, (SELECT COUNT(*) FROM pending_recomputes) AS pending_recomputes, (SELECT COUNT(*) FROM gifts) AS gifts, (SELECT COUNT(*) FROM affiliations) AS affiliations, (SELECT COUNT(*) FROM volunteer_activity) AS volunteer_activity, (SELECT COUNT(*) FROM owner_recomputes) AS owner_recomputes, (SELECT COUNT(*) FROM owner_leases) AS owner_leases, (SELECT COUNT(*) FROM membership_baseline) AS membership_baseline, (SELECT COUNT(*) FROM custodian_runs) AS custodian_runs, (SELECT COUNT(*) FROM annual_summaries WHERE monday_item_id IS NOT NULL) AS summaries_with_an_item"
```

Sandbox: `svbc-donation-rollups-sandbox` — the sandbox mode's `DB` id with `--mode sandbox` on the
`cf` commands, and that database name in the Wrangler export.

| Table | Reset | Why |
|---|---|---|
| `donation_links`, `pending_recomputes`, `gifts`, `affiliations` | cleared | Old item ids. The bootstrap from the new load's artifacts refills them. |
| `volunteer_activity` | cleared | Old registration and owner ids; upsert-only, so nothing else removes them. The `membership?all=true` pre-pass reloads it from the new boards. |
| `owner_recomputes`, `owner_leases` | cleared | Per-owner bookkeeping for old owners. |
| `membership_baseline` | cleared | Retired (no longer read), but keyed by old owners. |
| `custodian_runs` | cleared | Each duty's last run, and a sliced sweep's or archive's resume point. Cleared, every duty starts from the beginning. `/custodian/status` reads empty until the first run. |
| `annual_summaries` | **kept, `monday_item_id` nulled** | The totals are restated by `archive`; the item ids are on the old Annual Giving Summary board, and `archive` fails with "Item not found in board" on a kept one. |

`d1_migrations` is untouched. A recompute message still on the queue for an old item fails once
the switch is back `on` and goes to the dead-letter queue; that's expected, so clear the DLQ
after the new boards' passes.

**Then**, in this order (cutover runbook step 4.0): deploy with the new ids, the provisioning
scripts, the bootstrap, `setup-webhooks.mjs --prune <old board ids>` (without `--prune` the old
boards' subscriptions are left in place), `writes on`, and the custodian passes.

Tested 2026-10-30 on a local D1 with every migration applied: rows seeded in the cleared
tables were removed, `annual_summaries` kept its totals with `monday_item_id` nulled, and the
check read 0. Not yet run against a deployed D1.

## Sandbox environment — inbound only, no outbound data

This Worker has a permanent sandbox mode (`cloudflare.config.ts`, `--mode sandbox`):
`pnpm run deploy:sandbox` deploys `svbc-donation-rollups-sandbox` against the CRM Sandbox
boards in `config/sandbox.json`, chosen at request time by the `ENVIRONMENT` text binding
(`src/environment.ts`). It has its own D1 (`svbc-donation-rollups-sandbox`), queues
(`donation-rollups-recompute-sandbox` and `-sandbox-dlq`, consumed by the same handler — see
`isDeadLetterBatch` in `src/index.ts`), and secrets (`cf workers secrets update … --worker svbc-donation-rollups-sandbox`);
it shares nothing with the production-named Worker. Local development against the sandbox uses `pnpm run dev:sandbox`; `pnpm run dev` targets the production config and, once production secrets exist in `.dev.vars`, would write to production sinks. This Worker writes only to Monday, so
there is no outbound sink to lock — the split exists so the sandbox and production deployments
can coexist after cutover. `config/split.test.ts` fails if any of the 60-odd sandbox column ids
appears in `config/svbc.json` or if the sandbox mode shares a resource with production. The
four operator scripts that read config (`setup-webhooks.mjs`, `bootstrap-links.mjs`,
`bootstrap-gifts-from-artifacts.mjs`, `setup-affiliation-columns.mjs`) take
`--config config/sandbox.json`. Design:
`../docs/superpowers/specs/2026-09-18-sandbox-environment-design.md`; the move of the existing
deployment onto this environment is its §9, run once from the runbook in the step 2 plan.
The sandbox mode's D1 id in `cloudflare.config.ts` is the one `wrangler d1 create` printed on
2026-09-19 — see the step 2 plan's Task 9.

**CI deploys the sandbox.** The `deploy-sandbox` job in `../.github/workflows/workers.yml` runs
`cf deploy --mode sandbox` (pnpm run deploy:sandbox) on each merge to `main` that touches this directory. It never
applies D1 migrations, so apply a new one to the sandbox D1 before merging. Token and re-runs:
[manual chapter 6](../docs/manual/06-ci-and-deploy.md#the-sandbox-deploy-token).

## Deploying: the write switch

Every Monday write (owner rollups, gift term stamps, affiliation totals, gift-history
descriptions, archive, Annual Giving Summary items, alerts), every fan-out enqueue onto
`donation-rollups-recompute`, and every D1 projection write is gated by the shared write switch
(spec `../docs/superpowers/specs/2026-10-26-write-switch-design.md`, module `src/flags.ts`, a
byte-identical copy of `member-portal/src/flags.ts`; the dry-run deps are `src/writeSwitch.ts`).
It is read from the `FLAGS` KV namespace (`cloudflare.config.ts` binds both namespace ids,
`FLAGS` and `sandbox-FLAGS`):

- `donation-rollups:writes` — `on` writes normally; `hold` writes nothing, keeps recompute
  messages on the queue (retrying at 1 minute doubling to an hour), skips the daily custodian
  run and answers `POST /custodian/run/:duty` with 409; `off` recomputes and runs duties against
  recording proxies, logging one `"writeSwitch":"skipped"` line per would-be write and acking.
  **A missing key means `off`**, and a KV read error behaves like hold except that the queue is
  not paused (messages keep retrying on the backoff).
- `donation-rollups:log` — `debug` adds redacted payloads to those lines.

Under `off` nothing in D1 moves except ingest: the webhook still records its pending row and
enqueues (stamped, so that message is never written even if the switch is `on` by the time it's
consumed), but the ledger, links, summaries and `custodian_runs` are not refreshed — so no duty
cursor advances, and a sliced sweep/archive resumes where the last live run stopped. The one
other D1 write a dry run makes is closing out its pending row as `dropped` — whether the webhook
stamped it under `off` or it was ingested live and consumed after an emergency `off` — so the
nightly requeue never re-sends it as a live recompute once writes are back `on`; the item's next
webhook resets the row and is processed normally. A message already queued
before this build has no stamp and is written under `on`. The dead-letter consumer runs in every
mode. Set the switch with the operator CLI at the repo root, never by hand — `writes hold`/`on`
also pauses and resumes `donation-rollups-recompute`:

```sh
node scripts/flags.mjs donation-rollups writes on --env sandbox     # or --env production
node scripts/flags.mjs status --env sandbox
```

**Set `writes on` before deploying** a build that carries the switch, or the deployed Worker
dry-runs everything. The exception is a **first production deploy onto freshly loaded boards**
(cutover runbook step 4.0): deploy with the switch `off`, so the 09:00 UTC cron dry-runs
against the half-configured Worker, and turn it on once the webhooks are subscribed, before the
custodian passes. **During a production load** (salesforce-import), keep rollups `off` — or
its Monday webhooks unsubscribed, as today — until the load finishes: every imported gift fires a
webhook, and under `on` each one is a full owner recompute. Recompute retries now back off 1
minute doubling to an hour across `max_retries: 100` (about four days) before the DLQ; a D1 or
Monday daily limit still defers to midnight UTC.

## Not yet done

* ~~Webhook cutover to the v2 board~~ **Done 2026-08-31**: secret rotated, Worker redeployed,
  v2 pair subscribed, all 18 era-board subscriptions pruned, and verified live end to end — a
  test donation flowed webhook → D1 → queue → recompute and wrote all 12 columns on the donor's
  v2 item with values matching the importer's independent computation (Lifetime $714.93 / 15
  gifts, average exact). Note: the `webhooks` API query only returns subscriptions created by
  the SAME token/app — another client seeing an empty list doesn't mean none exist.
* **2,865 `pending_recomputes` rows stuck in `queued` (09-03 and 09-09 floods)** — root cause and
  the five-part fix are in "Status and verification — operational findings, 2026-09-17" above.
  Repair (re-enqueue in slices) only after the write-amplification fixes or Workers Paid — the
  account is on Workers Paid now (confirmed 2026-09-29), so the repair is unblocked.
* ~~DLQ has no consumer~~ Fixed: `src/consumer/processDeadLetters.ts` consumes
  `donation-rollups-recompute-dlq` and stamps each dead message on its D1 row.
* ~~Dedicated least-privilege API token~~ Superseded by the `monday-auth` broker's Staff Sync
  OAuth app (see "APIs & auth" above); the sandbox QA and the `MONDAY_API_TOKEN` secret's removal
  happen at deploy time.
* ~~`owner_board_id` in `donation_links` is written blank by the bootstrap script.~~ Fixed
  2026-08-31: `bootstrap-links-from-artifacts.mjs` populates it from the importer's ledger.
* **Retire the stale numeric `Fiscal Year` column (`numeric_mm6jm0g4`) on the Donations board?**
  Open question, not done. As of 2026-09-17 the sandbox v2 board carries both it and the text
  `Fiscal Year Ending` column (`text_mm70czyd`) this Worker now reads: the numeric one is set on
  every pre-`219b47d` load and on none of the newest gifts, the text one the reverse, so staff
  views grouped by either column show a partial picture. Deleting it is a board change (Monday
  UI, or `delete_column` — an irreversible mutation this Worker's read-only token can't and
  shouldn't make), and the next sandbox rebuild from `salesforce-import` creates only the text
  column anyway, so the cheapest answer may be to let the rebuild retire it. Decide before
  production cutover; nothing here depends on it.
* ~~This/Last Year go stale once a year at the fiscal-year boundary~~ Closed by the custodian's
  `sweep` duty (July 1; "Custodian duties" above).
* ~~Affiliation model shipped but not turned on~~ Done: both `config/sandbox.json` and
  `config/svbc.json` carry the `affiliations` block.
* **Sync Member Type and Current Term Start to Mailchimp merge fields (`mailchimp-sync`), so a
  welcome-back Journey can target Lapsed renewal.**
* **Non-money rollups (registrations, volunteer hours, activities) and post-cutover Donor
  re-pointing are out of scope for this plan** — the latter belongs to the resolver Worker in
  Plan 3.

## Sources

* `docs/07-migration-gotchas.md` gotcha #1 (fiscal year), #4 (Closed Won stale stage), #10 (rollup
  recomputation) (private planning repo)
* `docs/05-migration-script-requirements.md` §8, §10 (private planning repo)
* `salesforce-import/src/transform/rollups.ts`, `transform/donations.ts` — the one-time-import
  half of this same rollup logic, and the `Closed Won` → `'Received (Historical)'` fix this
  Worker's filter depends on
