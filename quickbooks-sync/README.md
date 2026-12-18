# quickbooks-sync

**Staff UAT script:** [`docs/uat/quickbooks-sync.md`](../docs/uat/quickbooks-sync.md) — what a non-technical tester can try in the sandbox and what they should see. Keep it in step with this README.

**Status: postponed indefinitely (decided 2026-10-28).** SVBC isn't shipping this at migration.
The sandbox write switch is `off` (production was never turned on) and CI no longer deploys the
sandbox Worker on merge; nothing below is scheduled. Before resuming, re-read "Sandbox environment"
and the deploy checklist history, then set `quickbooks-sync:writes` deliberately.

**Production waits on Deanna's sign-off.** `pnpm run deploy` refuses on purpose and production has
`workersDev: false`. A production Worker deployed by hand on 2026-12-01 was deleted on 2026-12-02; its D1 database and
queues (`quickbooks-sync-writes` and its `-dlq`) were kept, with no consumer.
Once Deanna signs off, restore the `deploy` script, give the Worker a domain or `workersDev`, and
add a `production` entry in `.github/workers.json` so CI keeps it current.

**Status before postponement:** Built — rules out the Monday Ultimate-plan upgrade and the QuickBooks Complete
Marketplace app (both carry an ongoing cost this avoids). 133 tests passing across 19 files;
webhook routes, OAuth token store, rate limiting, and both sync directions are implemented. The
sandbox environment's Cloudflare side (D1, queues, `MONDAY_API_TOKEN`, `MONDAY_WEBHOOK_SECRET`) is
provisioned and verified (2026-09-22), and the Intuit app-review question is resolved, but it's
still not connected to a real QuickBooks company — that needs an Intuit developer account and app
credentials, a staff/admin task (see "Sandbox environment" and "Open question" below), which
hasn't happened yet.
**Priority:** Postponed indefinitely — nothing here affects Salesforce cutover readiness.
**Owner:** David (decided 2026-10-09).
**Stack:** Hono + TypeScript + D1, same shape as `funraise-sync`.

## The ask

Sync Customers and Invoices/Products between QuickBooks Online and Monday. Monday's native
QuickBooks integration requires the **Ultimate** plan (SVBC is on Pro) and even then doesn't
support `connect boards`, `dropdown`, `location`, `files`, or `link` columns as sync targets. A
paid Marketplace alternative ([QuickBooks Complete](https://monday.com/marketplace/10000070))
exists but also costs money on an ongoing or one-time-upgrade basis.

## Data flow

```
QuickBooks Online
  │  webhook: change notification only (no payload — just "something changed")
  ▼
Cloudflare Worker (webhook handler)
  │  1. webhook receiver logs the notification to D1
  │  2. enqueues a Cloudflare Queue message naming the D1 row (a failed enqueue answers 500, so
  │     Intuit redelivers)
  ▼
Cloudflare Queue → consumer Worker
  │  calls the QuickBooks API to fetch the changed record as it stands now, then writes it to the
  │  relevant Monday board; on failure, Queues retries with backoff and, once exhausted, routes
  │  to a Dead Letter Queue rather than dropping the write
  ▼
Monday.com
```

The fetch lives in the consumer, not the webhook ([GL#33](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/33)): a fetch failure inside the webhook used
to mark the row failed and still answer 200, so Intuit never redelivered and the change was lost;
and a snapshot taken at webhook time could later overwrite Monday with stale data. The webhook
now never calls QuickBooks — which also means only the consumer ever refreshes the OAuth token.

See `../README.md`'s Reliability section — this Queue step is standard across every webhook-driven
Worker in this plan, not QuickBooks-specific. Without it, a transient Monday API failure on the
final write just silently disappears.

**Create loop guard ([GL#33](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/33)).** A Customer created in QuickBooks becomes a Monday item before its
`qb_monday_map` row exists, and Monday's `create_pulse` webhook for that item can arrive in
between. The guard lives on the item itself: the Customers board has a **QuickBooks Id** text
column (`config` `quickbooksSync.customerQbIdColumn`), which QuickBooks → Monday writes in the
same `create_item` call that makes the item (and on every update), and Monday → QuickBooks writes
after every Customer it creates. Before creating a Customer, the Monday → QuickBooks path
(1) re-checks the mapping, (2) adopts the item if a `qb_events` row recorded it as
`pending_monday_item_id`, then (3) re-reads the item from Monday and adopts the QuickBooks Id it
carries — so even an item whose `create_item` response was lost is never turned into a second
Customer. An item carrying an Id that a different *live* item already stands for (a copied item, or a
duplicate) is refused until one of them is archived; if that other item is archived or deleted,
the link moves to this item.
The QuickBooks → Monday path likewise looks for an item that already stands for the Customer
(one that created it from Monday, or one found by the QuickBooks Id column) before creating one.
Nothing defers or blocks unrelated items. A mapping is never silently re-pointed: if a record
turns out to have two live items (e.g. a Monday → QuickBooks create whose response was lost, with
QuickBooks' own webhook making a second item before the retry), the row fails terminally with
"QuickBooks customer … already has Monday item …, and item … also stands for it". Archive the
duplicate item in Monday and redrive; a link whose item is archived or deleted is moved. **Until `customerQbIdColumn` is set, Monday →
QuickBooks Customer creates are refused** ("not retried", no DLQ) — they can't be made loop-safe
without it. Customer creates also send Intuit's `requestid`, so a retried create whose first
response was lost returns the original Customer instead of a second one.

## Deletes and merges

Intuit notifications carry an `operation`. A **Delete** is acknowledged and logged but not synced
— the record can no longer be fetched — and its Monday item is left in place for staff to archive;
the Worker never deletes Monday items. A **Merge** syncs the surviving record like an update and
logs the merged-away id (`deletedId`); that record's Monday item and `qb_monday_map` row are left
for staff to reconcile. A record deleted before its update is processed fails the fetch with
`610 Object Not Found`, which is terminal (recorded, not retried). Other operations (Create,
Update, Void, Emailed) sync as updates.

## Dead letters and redrive

A consumer failure retries with backoff (1 minute doubling to an hour — `retryDelaySeconds` in
`src/flags.ts`); after 100 retries (about four days) the message lands in
`quickbooks-sync-writes-dlq` (`-sandbox-dlq` in the sandbox). The Worker consumes that queue too
(`src/consumer/processDeadLetters.ts`): the row in `qb_events` / `monday_events` keeps
`status = 'failed'` and its last error gains the prefix `dead-lettered after retries: `, and each
batch logs one `console.error`. Nothing is retried from there automatically.

**Terminal failures are not retried at all.** When QuickBooks rejects the data itself (a 400
`ValidationFault` — e.g. `6240 Duplicate Name Exists`, a missing required field, `610 Object Not
Found`), or a Monday item no longer exists / has no name / carries a QuickBooks Id already linked
elsewhere, the consumer records `not retried: <Intuit's code, message and detail>` on the row and
acks the message — no retries, no DLQ.

**Foreign-currency records ([GL#76](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/76))** are terminal too. Monday's amount columns hold the home
currency (`config` `quickbooksSync.currency`, `"USD"`), so with multicurrency on, a QuickBooks
→ Monday record whose `CurrencyRef` names any other currency (an invoice's `TotalAmt`/`Balance`, a
customer's `Balance`) fails `not retried: QuickBooks invoice … is in CAD, not USD` before anything
is written. Enter it in Monday by hand; a redrive fails the same way. A record with no
`CurrencyRef` (Items) is taken as home currency.

To find rows needing attention: `pnpm exec cf d1 query <database id> --sql "SELECT event_id,
error FROM monday_events WHERE status = 'failed'"` (same for `qb_events`; the id is the `DB`
binding's in `cloudflare.config.ts`, sandbox mode's for the sandbox); the error says whether
it was dead-lettered or not retried. Fix the cause first — for a Monday → QuickBooks create, that
usually means editing the item in Monday (rename a duplicate, fill in the name); the consumer
re-reads the item on every attempt, so the fix is what gets sent. Then redrive by sending the
row's message to the write queue — Cloudflare dashboard → Queues → `quickbooks-sync-writes` →
*Send message*, body `{"direction":"monday-to-qb","eventId":"<Monday item id>"}` (or
`"qb-to-monday"` with the `qb_events.event_id`). Every consumer step is idempotent against its D1
row, so a redrive of a row that half-finished resumes rather than duplicates. A Monday → QuickBooks
create sends Intuit `requestid=monday-item-<id>[-r<n>]`: `n` (`monday_events.create_attempt`)
advances on each terminal failure, so a redrive after one is a new request rather than a replay
of the cached failure, while retries and redrives after transient failures reuse it (a create
whose response was lost must return the original Customer).

One exception: if an earlier send under the same requestid got no answer
(`monday_events.create_sends` > 1 at the rejection), that send may have created this item's own
Customer — and the rejection (e.g. 6240 Duplicate Name) may be against it. Then the requestid is
*not* advanced, and the error says "may have succeeded". Search QuickBooks Customers for the
name. If the Customer is there, put its Id in the item's QuickBooks Id column; if a Monday item
already exists for that Customer (QuickBooks' own webhook may have made one while the create's
response was lost), archive whichever item is the duplicate first. Then redrive: the item is
adopted, the link moves to it if the other item was archived, and nothing is created. If it's genuinely not there, advance the requestid by hand,
then redrive:

```sh
pnpm exec cf d1 query <database id> --sql "
  UPDATE monday_events SET create_attempt = create_attempt + 1, create_sends = 0 WHERE event_id = '<Monday item id>'"
```

## Data retention

`qb_events.fetched_payload` and `monday_events.raw_payload` hold Customer and Invoice PII. They are
only a record for inspecting a row: the consumer re-reads the record from its source on every
attempt, so nothing replays them. A daily cron (`30 9 * * *`, `src/db/retention.ts`, runs in every
write mode) empties them:

* **Written rows:** the payload, `quickbooksSync.payloadRetentionDays` (30) after the write.
* **Rows that never reached `written`:** the payload and the `error` text,
  `quickbooksSync.unresolvedRetentionDays` (90) after receipt. The error goes too because Intuit's
  fault detail can name the customer. The row stays `failed` and can still be redriven; if that
  fails again, the new error lasts until the next daily pass, since the row's receipt date is old.

Rows themselves are never deleted: they are the webhook dedupe ledger, and the create-loop guards
read their ids. `qb_monday_map` holds only ids. Log lines, including the errors the consumer logs,
are outside this purge, and follow Workers Logs' own retention.

## APIs & auth

* **QuickBooks Online Accounting API** — free up to 500,000 read operations/month on the Builder
  tier (SVBC's volume should sit well under that); rate-limited at 500 requests/minute per company.
  [Pricing & rate limits](https://truto.one/blog/how-much-does-the-quickbooks-api-cost-2026-pricing-rate-limits/) ·
  [Integration guide](https://www.getknit.dev/blog/quickbooks-online-api-integration-guide-in-depth).
* **Auth**: standard OAuth2, same pattern as every other Worker here.
* **Webhooks** signal only that a record changed — the payload itself doesn't carry the changed
  data, so every webhook triggers a follow-up API read.

## OAuth tokens

The token pair lives in D1 (`qb_oauth_tokens`, one row), encrypted (below). Only the queue consumer calls
QuickBooks, and it refreshes the access token a minute before expiry. Intuit rotates the refresh
token and expires the previous one, so refreshes have a single writer ([GL#33](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/33)): the refresher takes a
D1 lease at the row's `version` and saves by compare-and-swap on it; other callers wait and
re-read. On `invalid_grant` the consumer re-reads D1 and uses a newer pair if one landed;
otherwise the message fails with "re-seed the token pair" and retries/dead-letters.

To seed or re-seed (initial handshake, or after that error), get a fresh pair from Intuit's OAuth
Playground and write it encrypted, with `scripts/seed-token-sql.mjs` (Node 22.18+). The Worker
refuses a plaintext row, so the script encrypts the pair with the environment's
`QB_TOKEN_ENCRYPTION_KEY` and prints the SQL. The four values come from the shell's environment,
never from arguments, and the output holds ciphertext only:

```sh
export QB_TOKEN_ENCRYPTION_KEY=…   # the value the Worker secret holds
export QB_REALM_ID=… QB_ACCESS_TOKEN=… QB_REFRESH_TOKEN=…
node scripts/seed-token-sql.mjs --env sandbox > seed.sql
pnpm exec cf d1 query <sandbox database id> --sql "$(cat seed.sql)" && rm seed.sql
```

The expiry is written in the past, so the first consumer call refreshes the pair at once.
Bumping `version` makes any refresh in flight against the old pair lose its compare-and-swap
instead of overwriting the new one.

**Encryption at rest ([GL#68](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/68)).** Both tokens are stored AES-256-GCM encrypted (`enc:v2:…`,
`src/quickbooks/tokenCipher.ts`), bound to the environment and the company's realm id, under the `QB_TOKEN_ENCRYPTION_KEY` secret, so reading D1 alone
(the dashboard, an export, a D1-scoped API token) doesn't yield a live credential. It does not
protect against someone who can also deploy to this Worker, which can read the secret.

* **Set the key before the first deploy that carries this code**, per environment, each with its
  own value: `printf %s "$QB_TOKEN_ENCRYPTION_KEY" | pnpm exec cf workers secrets update QB_TOKEN_ENCRYPTION_KEY
  --type secret_text --worker svbc-quickbooks-sync[-sandbox]`.
  Without a usable key the consumer fails before calling Intuit, so messages retry instead of a
  rotated token being lost. The webhook route doesn't need the key.
* **Keep the key long enough to seed.** The seed script needs the same value, so generate it into
  a shell variable, set the secret from it, seed, then discard it:
  `QB_TOKEN_ENCRYPTION_KEY=$(openssl rand -base64 32)`.
* **Nothing else is accepted.** A plaintext value, or a pair whose `realm_id` was changed in D1,
  fails with "not an enc:v2: value" or "could not decrypt" and the message retries. Someone who
  can write D1 but lacks the key cannot point the Worker at another QuickBooks company.
* **Rotating or losing the key** means re-seeding: set the new key, then seed a fresh pair as above.
  There is no re-encrypt step. A row the key can't open fails with "could not decrypt" and retries.

## Secrets

Set with `cf workers secrets update <NAME> --type secret_text --worker <name>` (never commit them)
— the full list with descriptions is in `cloudflare.config.ts`'s comments: `QB_CLIENT_ID`, `QB_CLIENT_SECRET`, `QB_WEBHOOK_VERIFIER_TOKEN`,
`QB_TOKEN_ENCRYPTION_KEY`,
`MONDAY_WEBHOOK_SECRET`.

Monday access comes from the `monday-auth` broker, not a stored token. Both deployments bind
`MONDAY_AUTH` (a Worker binding in `cloudflare.config.ts`) to its `SyncToken` entrypoint — the *SVBC Staff Sync*
OAuth app — production (`svbc-quickbooks-sync`) to `svbc-monday-auth`, sandbox (`--mode sandbox`) to
`svbc-monday-auth-sandbox`; `src/monday/graphql.ts` `tokenProviderFor` asks it per request and
re-asks once on a 401. The cutover is done: neither deployment has a `MONDAY_API_TOKEN` secret (the
last copies were deleted 2026-11-19), and none should be added. The code still reads one only when
the binding is missing; with neither, building the Monday client throws a config error naming both.
Operator scripts (`scripts/*.mjs`) keep reading `MONDAY_API_TOKEN` from the operator's shell. Local
`cf dev` has no broker to call, so put a `MONDAY_API_TOKEN` in `.dev.vars` for it. Design:
`docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md`.

Monday doesn't sign webhook payloads, so the Monday webhook is authenticated by
`MONDAY_WEBHOOK_SECRET` embedded in the subscription URL (same pattern as `mailchimp-sync`, but
fail-closed — the route 401s everything, including the challenge handshake, until the secret is
set). Register the webhook subscription on the Customers board as
`https://<worker>/webhooks/monday?secret=<MONDAY_WEBHOOK_SECRET>`, and **re-register the
subscription whenever the secret rotates** — an existing subscription keeps the old URL and will
be rejected.

Monday can't send a custom header, so the secret has to ride in the URL, and that is an accepted
trade-off: the full request URL, secret included, is recorded in this Worker's Workers Logs
invocation records, readable by anyone with dashboard log access to it. Keep that access limited
to people who could read the secret anyway, never log `c.req.url` here, and rotate the secret (new
`cf workers secrets update` + re-register the subscription) if logs are ever shared. See the root
README's "Webhook secrets in the URL" for who holds log access. The Intuit route
(`/webhooks/quickbooks`) doesn't have this exposure: Intuit signs each delivery with
`QB_WEBHOOK_VERIFIER_TOKEN`, which never appears in a URL. A post with no `intuit-signature` header gets a 401
before its body is read, and a body over 1 MB gets a 413.

## Sandbox environment — inbound only, no outbound data

`pnpm run deploy:sandbox` deploys `svbc-quickbooks-sync-sandbox` (`cloudflare.config.ts` sandbox mode)
against **Intuit's sandbox host** — `config/sandbox.json`'s `quickbooks.apiBaseUrl` is
`https://sandbox-quickbooks.api.intuit.com/v3/company`, chosen at request time by the
`ENVIRONMENT` text binding (`src/environment.ts`); the host moved out of `src/quickbooks/client.ts` into
config for exactly this. A sandbox company is reachable only with the app's *development* keys,
so `QB_CLIENT_ID`/`QB_CLIENT_SECRET` and the seeded token pair are different secrets per
environment (`cf workers secrets update … --worker svbc-quickbooks-sync-sandbox`), and a production key presented to the sandbox
host fails authentication. `config/split.test.ts` fails if the two configs ever share the host.
Own D1 and queue (`quickbooks-sync-writes-sandbox` and its `-dlq`). Local development against the sandbox uses `pnpm run dev:sandbox`; `pnpm run dev` targets the production config and, once production secrets exist in `.dev.vars`, would write to production sinks. Production Monday board ids are `null`
until the production Customers/Invoices/Products boards exist; the sandbox ones are wired (below). Staff prerequisites (the step 3
plan's Task 15): an Intuit sandbox company, development keys, a token pair seeded via the OAuth
Playground, and a webhook subscription. `pnpm run deploy:sandbox` fails until
sandbox mode's `DB` binding `id` is replaced with the id `cf d1 create` prints.
Design: `../docs/superpowers/specs/2026-09-18-sandbox-environment-design.md`.

**Provisioned and verified 2026-09-22:** D1 `svbc-quickbooks-sync-sandbox` (id wired 2026-09-20)
and both queues (`quickbooks-sync-writes-sandbox`, `-dlq`) exist. Found and closed a gap: the
`0002_qb_events_pending_monday_item_id` migration (added 2026-09-21, after the D1 id was wired)
had never been applied to the remote sandbox database — `wrangler d1 migrations list --env
sandbox --remote` showed it pending, so the deployed Worker's queue consumer would have failed
writing that column on its first real message. Applied it and confirmed
`qb_events.pending_monday_item_id` exists via `PRAGMA table_info`. `config/split.test.ts`, the
full unit suite, `wrangler types && tsc --noEmit`, and `wrangler deploy --dry-run --env sandbox`
all pass. (This note originally said the sandbox Worker auto-deployed via Workers Builds on the
2026-09-21 merge; as of 2026-09-28 no sandbox Worker has a Workers Builds connection — deploy with
`pnpm run deploy:sandbox` after merging. See the root README, "Deploys".) **`MONDAY_API_TOKEN` set 2026-09-22** — reused the existing shared `Sandbox Integration`
user (`dwk+sandbox-integration@bikesiliconvalley.org`, the single sandbox-wide integration user
the [sandbox design](../docs/superpowers/specs/2026-09-18-sandbox-environment-design.md) §4
calls for; verified via a `me` query before use, not minted fresh so the other sandbox Workers
already using it keep working). **`MONDAY_WEBHOOK_SECRET` generated and set 2026-09-22** — a
fresh random value (this one doesn't come from an external account, so no reuse concern). Its
only local copy lived in a since-removed worktree's `.dev.vars` and is gone; no Monday webhook
was ever registered with it, so generate a new value and `cf workers secrets update
MONDAY_WEBHOOK_SECRET --type secret_text --worker svbc-quickbooks-sync-sandbox` again when registering the subscription as
`.../webhooks/monday?secret=<value>`. **Sandbox boards created 2026-09-29** in the CRM Sandbox
workspace and wired into `config/sandbox.json`: `QuickBooks Customers (sandbox)` (with the
QuickBooks Id column, so Monday → QuickBooks creates are enabled), `QuickBooks Invoices
(sandbox)` (Customer link column to it), and `QuickBooks Products (sandbox)`. **Not yet done:**
`QB_CLIENT_ID`, `QB_CLIENT_SECRET`, and `QB_WEBHOOK_VERIFIER_TOKEN` remain unset — these wait on
the staff prerequisites above (an Intuit sandbox company and development keys, a token pair
seeded via the OAuth Playground) plus the Intuit app-review question below, now resolved.

**Deploys:** by hand only (`pnpm run deploy:sandbox`). Since the postponement this Worker has no
Workers Builds connection and no CI sandbox deploy: its `.github/workers.json` entry has no
`sandbox` key, so `workers.yml`'s `deploy-sandbox` job skips it. Merging to `main` runs its tests
and nothing else.

## Open question before starting — resolved 2026-09-21

**A private, single-company integration does not need the full app-store review, but does need a
shorter self-assessment questionnaire — confirmed directly from Intuit's own FAQ:**

> I have a private app and don't plan to list it on the app store. Do I still need to submit this
> questionnaire? Yes. If your app has any connections to production QuickBooks Online companies,
> you will need to submit this questionnaire even if your app is not listed on the QuickBooks App
> store. The app assessment and compliance process applies to both private (i.e. unlisted) apps
> and apps that are, or want to be listed, on the QuickBooks App Store.
>
> What is the difference between the current technical, legal, security, and marketing reviews
> and the new app assessment? Apps that you submit to be published on the QuickBooks app store
> undergo an in-depth technical, legal, security, and marketing review annually. These in-depth
> reviews only apply to apps that are listed on the app store. Any app that requests access to
> production data must undergo the new self-assessment process.
>
> — [App assessment and compliance FAQ](https://help.developer.intuit.com/s/article/New-app-assessment-process-FAQ) (Intuit Developer)

So for this Worker: no annual technical/legal/security/marketing review (that's app-store-listing
only), but the ~40-minute self-assessment questionnaire is still required before production keys
are issued, whether or not the app is ever listed — confirmed independently in a
[developer-forum answer](https://help.developer.intuit.com/s/question/0D54R00008fCxd7SAC/production-keys-credentials-for-single-company-use-only-internal-use-only)
to the exact "single company use only / internal use only" question: *"This applies to all apps,
whether or not they are listed in the QuickBooks app store."* Whoever sets up the Intuit developer
account and app credentials (staff prerequisite, above) should budget for that questionnaire —
it's a one-time step, not a lightweight skip, but also not the multi-week review this question
was worried it might be.

## Deploying: the write switch

Every Monday write, QuickBooks Customer create and ledger update is gated by the shared write
switch (spec `../docs/superpowers/specs/2026-10-26-write-switch-design.md`, module `src/flags.ts`,
a byte-identical copy of `member-portal/src/flags.ts`). It is read from the `FLAGS` KV namespace
(`cloudflare.config.ts` binds both namespace ids, `FLAGS` and `sandbox-FLAGS`, one per mode):

- `quickbooks-sync:writes` — `on` writes normally; `hold` writes nothing and keeps messages on the
  queue (retrying at 1 minute doubling to an hour); `off` writes nothing and logs one
  `"writeSwitch":"skipped"` line per would-be write (Monday create / change, QuickBooks
  `createCustomer`) and acks. **A missing key means `off`**, and a KV read error means hold.
- `quickbooks-sync:log` — `debug` adds redacted payloads to those lines.

Reads stay live in every mode, including QuickBooks `getEntity` (so the OAuth token refresh
keeps working). Under `off` the consumer also drops its D1 bookkeeping — event status, the map
(`qb_monday_map`), and `markCreateSent` — so no placeholder id survives the flip back to `on`.
Set it with the operator CLI at the repo root, never by hand — `writes hold`/`on` also pauses and
resumes `quickbooks-sync-writes`:

```sh
node scripts/flags.mjs quickbooks-sync writes on --env sandbox     # or --env production
node scripts/flags.mjs status --env sandbox
```

**Set `writes on` before deploying** a build that carries the switch, or the deployed Worker
dry-runs everything. Both webhooks still record every delivery under any mode; one ingested
while `off` is stamped and is never written, even if the switch is `on` by the time it's
consumed. A message already queued before this build has no stamp and is written under `on`. The
dead-letter consumer is D1 bookkeeping and runs in every mode.

## Development

```sh
pnpm install
pnpm test            # vitest
pnpm run typecheck   # cf workers types, then tsc --noEmit — the only supported typecheck
```

Type-check with `pnpm run typecheck`, never a bare `tsc --noEmit`. Binding types (`DB`,
`SYNC_QUEUE`, `REQUEST_RATE_LIMITER`, …) come from `.cloudflare/types`, which
`cf workers types` generates from `cloudflare.config.ts` and which is deliberately not committed (root
`.gitignore`: it can absorb local `.dev.vars` names, and every Worker here regenerates it). A bare
`tsc` reads whatever copy is on disk — missing on a fresh clone, stale after a binding is added —
and fails with errors like `Property 'REQUEST_RATE_LIMITER' does not exist on type 'Env'` that
say nothing about the code. CI (`.github/workflows/workers.yml`) already runs `pnpm test` and
`pnpm run typecheck`.

## Sources

* [App assessment and compliance FAQ (Intuit Developer)](https://help.developer.intuit.com/s/article/New-app-assessment-process-FAQ)
* [How Much Does the QuickBooks API Cost? (Truto)](https://truto.one/blog/how-much-does-the-quickbooks-api-cost-2026-pricing-rate-limits/)
* [QuickBooks Online API Integration Guide (getknit.dev)](https://www.getknit.dev/blog/quickbooks-online-api-integration-guide-in-depth)
* [QuickBooks Integration (Monday.com native, not used)](https://support.monday.com/hc/en-us/articles/25274611229330-QuickBooks-Integration)
* [QuickBooks Complete (Marketplace, not used)](https://monday.com/marketplace/10000070)
* Plan section: QuickBooks (Integrations) — `migration-plan.md` (private planning repo)
