# SVBC Cloudflare Workers

The custom backend builds for [Silicon Valley Bicycle Coalition](https://bikesiliconvalley.org/)'s
Salesforce → Monday.com CRM migration, one subdirectory per Worker. Each has its own `README.md`
with the requirements needed to build it — the ask, data flow, APIs and auth, Monday.com targets,
build shape, and open questions.

**Staff UAT scripts live in [`docs/uat/`](docs/uat/README.md)**: one plain-language script per
Worker and one for the Monday boards themselves, saying what a non-technical tester can try in
the sandbox and what they should see. The migration's own data-validation UAT (the sample
review) stays in the private planning repo; everything that keeps running after cutover is
tested from here. When a Worker's sandbox behaviour changes, update its script in the same pull
request.

**The IT manual is [`docs/manual/`](docs/manual/README.md)**: architecture, accounts, environments,
deploys, operations and one chapter per Worker. Start there if you run this system. This page holds
the status table and the reasoning behind the conventions every Worker shares.

**Open-sourced so other nonprofits can fork and redeploy** any of these against their own
Monday.com/CRM setup. When building, avoid hardcoding SVBC-specific values (board IDs, field
names, city lists) where a config value or environment variable would do — another org's fork
should be a config change, not a rewrite.

References in these READMEs to `migration-plan.md` and `docs/*` point at SVBC's **private
planning repo** — the full migration plan and the Salesforce data-survey documents behind these
requirements. They contain SVBC-internal operational detail and aren't published; each Worker's
README here is written to be buildable without them, and the private references mark where deeper
SVBC-specific background exists.

Shared stack, used by every Worker here unless its README says otherwise: **Hono + TypeScript +
D1** (to start a new Worker, copy the closest one:
[manual chapter 9](docs/manual/09-extending.md)), secrets via `cf workers secrets update`, deployed to SVBC's
existing Cloudflare account. This is the default pattern (build over subscription), so each Worker's README covers only what differs.

**Least-privilege Monday tokens, also shared across every Worker here:** a Monday personal API
token carries the full permissions of the user who minted it, so a compromise of any one Worker
exposes everything that user can see. No Worker holds a Monday token of its own. SVBC uses **one
dedicated integration user, SVBC Integration** (a CRM seat and a Work Management seat), which
authorizes **three Monday OAuth apps** (Portal, Staff sync, Read-only) with different scopes. The
[`monday-auth`](monday-auth/README.md) broker Worker holds their client credentials and tokens and
hands short-lived access tokens to the other Workers over service bindings; each Worker's binding
(`PortalToken`, `SyncToken` or `ReadOnlyToken`) decides which app it can reach, so the public
`member-portal` can only ever hold a read-only token with no write scopes. No consumer Worker has a
`MONDAY_API_TOKEN` secret. Never ship a staff member's personal token into a Worker secret.

Accepted risk: one user means the internet-facing `member-portal`'s token can **read** every board
SVBC Integration can see, not only the ones the portal displays (the alternative, its own user,
costs a CRM seat). Its writes can't happen at all: the portal only queues change requests, which
the `member-portal-writer` Worker (`SyncToken`) applies. Deploy `member-portal` first, then
`member-portal-writer`: Cloudflare Queues allows one consumer Worker per queue, so the queue's
old consumer (the sandbox portal) must be detached before the writer is published, and change
requests wait in the queue in between. Production never had a portal consumer, so either order
works there. Because the read exposure is accepted, board privacy still
matters: before production consent, remove the integration user from private boards it doesn't
need (measured in the sandbox, its token saw 12 private boards outside the sandbox workspace), and
make the donor boards private (see "Making the production donor boards private" below).

Sandbox is the same shape with its own pieces: the **SVBC Sandbox Integration** user
(`sandbox-integration@`, signs in with SSO) authorizes a separate set of three sandbox apps through
the sandbox broker (`svbc-monday-auth-sandbox`);
production's apps cannot be reused there. Setup, consent and re-consent are in
[`monday-auth/SETUP.md`](monday-auth/SETUP.md); the design and the sandbox verification results are
in [the broker design](docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md). The
sandbox design's [section 4](docs/superpowers/specs/2026-09-18-sandbox-environment-design.md) predates the broker.
SVBC Sandbox Integration replaced the old Sandbox Integration user, whose plus-alias login SVBC's monday SSO blocks
([`docs/runbooks/sandbox-integration-sso.md`](docs/runbooks/sandbox-integration-sso.md)).

**Mute the integration users' Monday email.** Monday emails a user every time someone subscribes
them to a board, so setting up sandbox boards sends a burst of "[You're subscribed]" mail to the
SVBC Sandbox Integration address (`sandbox-integration@`). No Worker sends these and the
API has no switch for them: sign in to Monday as the integration user and turn the email
notifications off under the profile's Notifications settings, or filter that subject in the
receiving mailbox. Keep any mail filter that narrow, because sign-in and verification mail for the
user arrives at the same address. Subscribe an integration user only to the private boards its
Workers need; it already reaches every Main board without being subscribed ([GL#18](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/18), below).

**A Monday user's "access" is wider than it looks — measure a token before calling it scoped
([GL#18](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/18)).** Monday shows every *Main* board in every open workspace to every team member, and by
default lets them edit it, whether or not they were ever added to the board or the workspace;
closed workspaces are Enterprise-only. So on SVBC's Pro plan a member user cannot be limited to
one workspace of Main boards. Measured 2026-09-30, before the broker: the Sandbox Integration user belongs to no
workspace at all and still reaches 212 active boards outside the CRM Sandbox, 199 of them
editable — the design's "a production board id in a sandbox config fails with
`USER_UNAUTHORIZED`" does **not** hold. The same applies to SVBC Integration:
"access to only the boards it reads" is true only of boards created **private** (or shareable,
for a guest user). Until boards are restricted that way, what keeps a sandbox Worker off
production is each Worker's `config/split.test.ts` (the two configs share no id) and
`monday-backup`'s `workspaceIds`, not the token. To see what a token really reaches:

```sh
MONDAY_API_TOKEN=... node scripts/check-monday-token-scope.mjs --workspace 18210301
```

(`MONDAY_API_TOKEN` here is the operator tool's own environment variable, not a Worker secret. The
broker never returns a token over HTTP; to measure an app's token as the broker holds it, use its
`/oauth/probe/:app` scope check, which is on in sandbox and off in production unless `PROBE_ENABLED`
is set to `true` for the check — see [`monday-auth/README.md`](monday-auth/README.md).)

It exits non-zero and lists the workspaces if the token reaches any board outside the ones named.

**Making the production donor boards private ([GL#41](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/41)).** `salesforce-import` creates its boards
`board_kind: public`, so after the cutover load every member token reaches and can edit them.
Do this **after the load and before any Worker's production deploy**:

1. Rehearse on a sandbox board first (dry run, then `--apply` on one throwaway board). The
   script selects archived and deleted boards too ([GL#71](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/71)), so include one archived throwaway board:
   `change_board_kind` on a non-active board hasn't been exercised yet.
2. Dry run against production: `MONDAY_API_TOKEN=... node scripts/make-boards-private.mjs
   --workspace <id> --prefix "<board name prefix>" --sandbox-user <Sandbox Integration user id>`.
   It lists each matching board's kind, subscribers and team subscribers and changes nothing.
   Use the load user's or an admin's token, not a Worker integration user's.
3. Re-run with `--apply`. It calls `change_board_kind(board_id, kind: PRIVATE)` on API version
   `2026-10` (the only call that overrides the pin below; the mutation doesn't exist in `2026-07`)
   and re-reads the boards to confirm. (`update_board` cannot do this; its `board_attribute` has
   no `board_kind`.) **As of 2026-11-02 `--apply` has never succeeded on SVBC's account:** Monday
   answers `USER_UNAUTHORIZED` even to an admin's personal token on a public board that same user
   just created. The production boards were made private in the Monday UI. If `--apply` fails
   that way, change each board's kind in the UI, then re-run the dry run to confirm.
4. In Monday, subscribe the staff team, and SVBC Integration to **only** the
   boards its Workers read or write. The script reports subscribers; it does not add them.
   The Sandbox Integration user must be on none (`--sandbox-user` makes the script exit 1 if so).
5. Measure every token with `check-monday-token-scope.mjs` and record the result. A token is not
   "scoped" until that has been run against it.

**One Monday `API-Version` pin, also shared:** every Worker sends the `MONDAY_API_VERSION`
constant from its copy of the shared GraphQL transport (`src/monday/graphql.ts`, currently
`2026-07`) and never overrides it for ordinary calls; the two clients without a transport copy
(`salesforce-import`, `bp-feedback-notify`) carry an explicit literal of their own. Monday serves
a request for a *deprecated* version as the maintenance version rather than erroring, so an old
pin drifts silently onto an API version nothing was tested against. Bump the constant at least
every two quarters (Monday rolls versions on Jan 15, Apr 1, Jul 1 and Oct 1), re-run every
Worker's tests, and confirm with `{ version { value kind } }` that the pinned version is still
served as itself — see [GL#39](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/39).

## Status at a glance

**This table is the only place for deploy status.** Other docs link here. Keep a row to a line or two:
what the Worker does, whether production and the sandbox run, and what is still open. History belongs
in the Worker's own README and in git. Update the row in the pull request that changes it.

Checked against the configs, the CI roster and Cloudflare's Worker list on 2026-12-22. "Live" means deployed, with the
write switch expected `on` where the Worker has one ([`sync-watchdog`](sync-watchdog/README.md) alerts when it
isn't). Which Workers deploy on merge is in
[manual chapter 6](docs/manual/06-ci-and-deploy.md#what-deploys-when). For the picture version, open
[`docs/systems-map.html`](docs/systems-map.html) in a browser.

| Worker | What it does | Production | Sandbox |
|---|---|---|---|
| [`monday-auth`](monday-auth/README.md) | Token broker: every other Worker gets its Monday access here | Live since 2026-10-31. Deploy it before anything that needs a new entrypoint | Deployed, by hand |
| [`funraise-sync`](funraise-sync/README.md) | Funraise gifts and recurring gifts → Donations, Recurring Gifts, People | Live since 2026-11-02 | Deployed |
| [`eventbrite-sync`](eventbrite-sync/README.md) | Eventbrite orders and attendees → Donations, Event Registrations; Pledge to Ride; class numbers for grant reports | Live since 2026-11-02. Home County is built but off until staff approve its zip lists | Deployed. The paid-order path can't write: `orderIdColumn` in `config/sandbox.json` is a placeholder |
| [`benevity-import`](benevity-import/README.md) | Benevity report files dropped on a Monday board → Donations | Live since 2026-11-02 | Deployed |
| [`dtd-sync`](dtd-sync/README.md) | Double the Donation export files → matching status and employer on Donations and People. Nothing is sent to DTD | Live since 2026-12-21. The post-gift matching email is off (`outreach: null`) | Deployed. The post-gift email is on and reaches only the sandbox mailbox |
| [`donation-rollups`](donation-rollups/README.md) | Giving totals, membership status and tier, affiliations, donor roll call | Live | Deployed |
| [`member-portal`](member-portal/README.md) | Donor and member portal, plus the `member-portal-writer` Worker that applies change requests | Live at `member.bikesiliconvalley.org`. Not on yet: Pending members, My shifts and the "Your Portal is ready" email (Phase 2 of the bike parking work), and the features whose columns are still placeholders in `config/svbc.json` | Deployed at `member.sandbox.bikesiliconvalley.org`, Phase 2 parts on |
| [`mailchimp-sync`](mailchimp-sync/README.md) | Monday → Mailchimp fields, tags and Journeys; Mailchimp consent → Monday; stewardship emails | Live. The Journey send log is off (`journeyLog: null`) | Deployed, on its own Mailchimp audience |
| [`monday-backup`](monday-backup/README.md) | Nightly snapshot of every Monday board to a Google Shared Drive; restore CLI | Live since 2026-11-03 | Deployed, with its own Shared Drive. The restore rehearsal is still open ([GL#14](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/14)) |
| [`bp-feedback-notify`](bp-feedback-notify/README.md) | Emails a bike parking organizer the feedback form after the event | Live since 2026-11-03 | Deployed |
| [`people-reclassification`](people-reclassification/README.md) | Moves people inactive for 7 years to People (Historical), and brings them back | Live since 2026-11-03. The first quarterly pass is 2027-01-01 | Deployed |
| [`contact-roles`](contact-roles/README.md) | Fills the `Contacts` column on opportunity boards from confirmed roles | Live since 2026-11-24, on the boards enabled in `config/svbc.json` | Deployed |
| [`impact-attribution`](impact-attribution/README.md) | Proposes draft employer Affiliations from matching gifts, email domains and employer answers | Live | Deployed |
| [`report-digests`](report-digests/README.md) | Scheduled email digests of Monday views | Live since 2026-11-01. The `receipt-review` digest is sandbox only until staff choose who gets it | Deployed |
| [`nearby-search`](nearby-search/README.md) | Staff map search for people and organizations near a place | Deployed by CI at `nearby.bikesiliconvalley.org`, behind Access. `sync-watchdog` doesn't watch it yet | Deployed at `nearby.sandbox.bikesiliconvalley.org` |
| [`member-map`](member-map/README.md) | Staff map of members and thin spots; reads Monday only | Live since 2026-11-03 at `map.bikesiliconvalley.org`, behind Access | Deployed at `map.sandbox.bikesiliconvalley.org` |
| [`attendance-report`](attendance-report/README.md) | Staff page that counts class and event attendance by funder, program and zip; reads Monday only | Deployed by hand since 2026-12-11 at `attendance.bikesiliconvalley.org`, behind Access. No `production` entry in the CI roster | Deployed at `attendance.sandbox.bikesiliconvalley.org` |
| [`sync-watchdog`](sync-watchdog/README.md) | Alerts staff on Slack when a cron, a queue, a write switch or a form goes wrong | Live since 2026-11-17 | Deployed, by hand. It never posts to Slack |
| [`status-page`](status-page/README.md) | Staff status page for the syncs, Cloudflare and vendors | Live since 2026-11-23 at `status.bikesiliconvalley.org`, behind Access | Deployed |
| [`tracker-list`](tracker-list/README.md) | The public website's list of trackers, rescanned each week | Live at `bikesiliconvalley.org/privacy/trackers` | Deployed |
| [`svbc-calendars`](svbc-calendars/README.md) | Public event widget and committee calendar feeds. Not part of the migration | Live at `events.` and `committees.bikesiliconvalley.org`. The `.ics` feeds need a WAF rule that lives in the Cloudflare dashboard (its README, Deploy step 7) | Deployed, by hand |
| [`svbc-bike-lanes`](svbc-bike-lanes/README.md) | Staff tracker of bike lane miles. Not part of the migration | Live since 2026-11-20 at `lanes.bikesiliconvalley.org`, behind Access; its own weekly workflow | None |
| [`email-signature`](email-signature/README.md) | Staff page that builds Gmail signatures, with an admin editor | Not deployed. The first deploys failed on the token; steps in its README, "Deploy" | Not deployed |
| [`onecause-embeds`](onecause-embeds/README.md) | Static embeds for the OneCause event pages | Not deployed | Deployed |
| [`sponsor-outreach`](sponsor-outreach/README.md) | Build list button on the Sponsor Outreach board: picks companies and contacts for the yearly sponsor email | Not deployed. It follows the sandbox Build list test | Deployed by hand |
| [`zoom-phone-sync`](zoom-phone-sync/README.md) | Zoom Phone calls and texts → People timeline | Not deployed | Deployed by hand; the Zoom subscription and the test-line run (#55) are next |
| [`dashboard-feed`](dashboard-feed/README.md) | Daily totals as a CSV for the staff Data Studio dashboard; reads Monday only | Not deployed. Its KV namespaces don't exist yet | Not deployed |
| [`quickbooks-sync`](quickbooks-sync/README.md) | QuickBooks invoices and customers | Postponed indefinitely (2026-10-28). Don't deploy it | Deployed by hand, writes `off` |

Two command-line tools live here too:

* **[`salesforce-import`](salesforce-import/README.md)**: the one-time Salesforce → Monday load. Its production
  boards went into the Workers' configs on 2026-11-01, so its work is done.
* **[`geo-filter`](geo-filter/README.md)**: "contacts near a point or corridor", by zip, radius or corridor, run on request.
  `nearby-search` is the staff page version.

## Reliability: webhook ingestion and retries

**A gap in every webhook-driven Worker's design as originally written, caught by an outside
reviewer, not found internally:** a failed `fetch()` to Monday's API — a rate limit, a transient
5xx, a network blip — just dies. Nothing in a plain Cloudflare Worker retries it automatically.
Each webhook-driven Worker's Data Flow section described "ingest to D1, then a separate step
writes to Monday" as if that separation were itself a durability guarantee; it isn't — it only
means ingestion and matching can be *tested* independently, not that a failed *write* survives.

**Fix, now the standard shape for every webhook-driven Worker in this plan:** put a
[Cloudflare Queue](https://developers.cloudflare.com/queues/) between "event ingested into D1" and
"written to Monday." The webhook handler writes the deduped event to D1 as before, then enqueues a
message referencing it. A separate queue consumer does the actual Monday write. On failure,
Cloudflare Queues retries automatically and, once retries are exhausted (see "Outage retry" below
for this repo's policy), routes the message to a
[Dead Letter Queue](https://developers.cloudflare.com/queues/configuration/dead-letter-queues/)
instead of silently discarding it — so a persistent failure becomes a visible backlog someone can
inspect and replay, not a donation that quietly never reached Monday.

**Cost: effectively free at SVBC's volume.** Cloudflare Queues
[shipped on the Workers Free plan](https://developers.cloudflare.com/changelog/post/2026-02-04-queues-free-plan/)
in February 2026 — 10,000 operations/day included. SVBC's actual event volume (a few hundred
Funraise transactions a month, occasional QuickBooks events) is nowhere near
that ceiling; this is a genuine build-over-subscription fit, not a paid upgrade.

**Applies to** every Worker driven by a webhook with no natural retry of its own: `benevity-import`,
`donation-rollups`, `dtd-sync`, `eventbrite-sync`, `funraise-sync`, `mailchimp-sync`, `quickbooks-sync`
and `zoom-phone-sync`. `member-portal` (change requests and letter emails), `nearby-search` and
`sponsor-outreach` queue their writes the same way. `bp-feedback-notify` has no queue.

**Lower risk, but not risk-free: a Cron-polled Worker** self-heals on the next scheduled run if a
poll fails — no Queue needed there. But its D1 "last processed" cursor must only advance **after**
a confirmed Monday write, never before — otherwise a failed run silently skips whatever it was
supposed to process that cycle, with nothing to retry it and nothing telling anyone it happened.
[`sync-watchdog`](sync-watchdog/README.md) reports a production cron that stops running, and
Workers Issues automations report the errors a run logs; see
[`docs/runbooks/sync-alerting.md`](docs/runbooks/sync-alerting.md). (`svbc-calendars`'s cron is a KV-fallback warm, not a Monday write, so this
invariant doesn't apply there — it's documented here as the general pattern for any future
cron-polled, Monday-writing Worker.)

**`salesforce-import` is different — a one-time batch job, not an ongoing sync.** A Queue is the
wrong tool for a run that happens once and is already validated by repeated sandbox dry-runs (see
Migration Method). What it needs instead: retry-with-backoff on individual Monday API writes
within the script itself, and a log of which records failed so a partial run can be resumed rather
than restarted from zero. See that Worker's README.

## Webhook secrets in the URL (`?secret=`)

Funraise and Eventbrite webhooks can't send a custom header or a per-delivery signature this
repo can verify, and Monday signs only webhooks created by an app (below), so every Worker they
call authenticates the delivery by a shared secret embedded in the registered URL: `funraise-sync`, `eventbrite-sync`, `donation-rollups`,
`mailchimp-sync` (Monday and Mailchimp routes), `benevity-import`, `member-portal`'s letters
route, `people-reclassification`'s promote route, `quickbooks-sync`'s Monday route and
`bp-feedback-notify`. (Intuit signs its own
deliveries, so `quickbooks-sync`'s `/webhooks/quickbooks` has no `?secret=`.) Each route fails
closed while its secret is unset.

The accepted trade-off ([GL#65](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/65)): a URL secret lands wherever the full request URL is recorded —
above all Cloudflare's **Workers Logs** invocation records, which every Worker here keeps
(`observability.enabled`). Anyone who can read a Worker's logs in the dashboard, or holds an API
token with Workers observability or Log Share read, can read its webhook secret and forge
deliveries. Mitigations, in every such Worker:

- **Keep log access limited to people who could read the secret anyway.** As of 2026-10-28 the
  SVBC Cloudflare account has three members, all Super Administrators (who can already rotate
  any Worker secret); there are no read-only or log-only members. Before adding anyone below
  that level, give them a role without Workers observability or Log Share access, and never mint
  an API token with those permissions for a third party. Re-check the list under
  Manage Account → Members whenever staff change, and update this paragraph.
- **Never log `c.req.url`** (or the raw query string) in Worker code. Callers that *can* set
  headers — scripts, hand replays — use `X-Webhook-Secret` where the route accepts it, so their
  secret never reaches a URL.
- **Rotate if logs are ever shared or exported:** `cf workers secrets update <NAME> --worker <worker name>` with a new value,
  then edit the URL at the sender (Monday subscriptions must be deleted and re-registered).
- A secret used only in a URL authenticates webhooks and nothing else. Operator endpoints take
  their own secret in a header (`Authorization: Bearer`, as `report-digests` does), not
  `?secret=`.

### Monday's signed webhook JWT (second factor, [GL#110](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/110))

A Monday webhook created **by an app** (with that app's OAuth token) carries
`Authorization: <JWT>`, HS256-signed with the app's **Signing Secret**; one created with a
personal API token carries none. Six Workers verify and require it: `donation-rollups`,
`people-reclassification`, `mailchimp-sync`, `benevity-import`, `dtd-sync` and `quickbooks-sync`.
They check it after the URL secret, except `dtd-sync`, whose URL has no secret: the JWT is its only
check. (`quickbooks-sync` has no Monday subscription yet, so register its Customers webhook through the
broker when it gets one.) The code is `src/mondayJwt.ts`, donation-rollups' copy canonical and the rest
byte-identical, held by the `monday-jwt-copies` step of `checks.yml`: WebCrypto HMAC verify, HS256 only. Every app request is signed with the same secret, so the token is also bound to its use:
`accountId` (or `dat.account_id`) must equal config `monday.accountId` (26331880, the
`bikesiliconvalley` account, which holds both the production and sandbox boards; read with
`query { account { id } }`), `aud` must name the request's origin and path, and `exp` must be
present; `exp`/`nbf`/`iat` are checked with 60 s skew, refusing a lifetime (`exp - iat`) over an
hour. A live sandbox delivery (2026-11-20, issue #3) carried `userId`, `accountId`, `aud` (the
endpoint URL, no query), `iat`, `exp` = `iat` + 300 and `shortLivedToken`, a Monday API token,
which is one more reason the token is never logged. A signing secret with no `monday.accountId` rejects everything.
The subscription challenge skips the JWT:
its echo has no side effect and the URL secret already gates it. Rollout is by config, so a
deploy ahead of the secret drops nothing:

| `MONDAY_SIGNING_SECRET` (secret) | `MONDAY_WEBHOOK_JWT_REQUIRED` (var) | Delivery without a JWT | Delivery with a JWT |
|---|---|---|---|
| unset | not `"true"` | accepted (URL secret only, as before) | accepted, not checked |
| set | not `"true"` | accepted, logged `delivery carried no Authorization JWT` | must verify, else 401 |
| set | `"true"` | 401 | must verify, else 401 |
| unset | `"true"` | 401 (fails closed) | 401 |

Operator path, per Worker and per environment (sandbox first):

1. Copy the Signing Secret of the app that will own the subscriptions: monday.com Developer
   Center → *SVBC Staff Sync* (the sandbox's own Staff sync app for `--mode sandbox`) → Basic
   Information → Signing Secret. It is not the OAuth client secret (`SYNC_CLIENT_SECRET`).
2. `cf workers secrets update MONDAY_SIGNING_SECRET --worker <worker name>` (the `-sandbox`
   Worker's name for the sandbox) in `donation-rollups/` and `people-reclassification/`. Any JWT that arrives is now checked.
3. Re-register the subscriptions as that app, through the monday-auth broker's
   `/oauth/webhooks/sync` route (the broker never hands its token out): turn the route on for one
   deploy, then run `setup-webhooks.mjs --prune <boards>` (donation-rollups) and
   `setup-promote.mjs --worker-url … --replace-webhooks` with `MONDAY_AUTH_URL` and `START_KEY`
   set. Steps in `monday-auth/README.md` "Re-registering webhooks". Until this is done,
   deliveries stay unsigned and the warning above keeps firing.
4. Confirm on a live sandbox delivery that the warning stops and nothing is rejected
   (`cf observability tail --worker <sandbox worker name>`, look for `JWT`). A `wrong-audience` or `wrong-account`
   rejection (or `no-expiry`) means Monday's webhook claims have changed from the ones above:
   fix the binding in `src/mondayJwt.ts` before production.
5. Then set the `MONDAY_WEBHOOK_JWT_REQUIRED` text binding to `"true"` in that mode of
   `cloudflare.config.ts` and deploy. Keep `?secret=` as well: it gates the per-IP limiter exemption
   and costs nothing.

## Write switch: off / hold / on

Every Worker that writes to Monday (or sends email) reads a per-Worker mode from a shared
Workers KV namespace, `FLAGS`, so a migration or an incident can stop writes in seconds without a
deploy. Design: [`docs/superpowers/specs/2026-10-26-write-switch-design.md`](docs/superpowers/specs/2026-10-26-write-switch-design.md);
the migration procedure: [`docs/runbooks/migration-hold.md`](docs/runbooks/migration-hold.md).
In scope, seventeen Workers (`IN_SCOPE` in `scripts/check-worker-flags.mjs`): `benevity-import`,
`bp-feedback-notify`, `contact-roles`, `donation-rollups`, `dtd-sync`, `eventbrite-sync`,
`funraise-sync`, `impact-attribution`, `mailchimp-sync`, `member-portal`, `monday-backup`,
`nearby-search`, `people-reclassification`, `quickbooks-sync`, `report-digests`, `sponsor-outreach`
and `zoom-phone-sync`. The rest don't write to Monday or send email.

| Mode | Behaviour |
|---|---|
| `on` | Write normally. |
| `hold` | `member-portal` is donor-visibly unavailable under `hold`, `unknown` and `off`: login, change-request and card-regenerate POSTs render a 503 "temporarily unavailable" page (reads still work). Write nothing and keep the work: queue consumers retry, the Worker's main queues are paused, crons skip (their cursors do not advance). Leaving `hold` with `on` writes everything that queued up. |
| `off` | Write nothing, log what would have been written (dry run). Pollers' cursors advance, so what they would have fetched is skipped for good. Work ingested under `off` is stamped `dropped` and is **never** written later, even after a flip to `on`. |

**Keys** (KV namespace `FLAGS` in production, `sandbox-FLAGS` in the sandbox; both bound as
`FLAGS`): `<worker>:writes` is `on`, `hold` or `off`; `<worker>:log` set to
`debug` adds redacted payloads (names, emails, phones and addresses masked, free text as length
only) to the skip lines. `<worker>` is the directory name. **A missing key, or any other value,
reads as `off`; a KV read error is `unknown` and behaves like `hold`** (never write, retry, crons
skip). Reads are edge-cached for 30 s, so a flip takes up to that long to reach a warm location.
`bp-feedback-notify` has no queue: under `hold`/`unknown` it returns 503 and only Monday's own
retries apply, so a request fired mid-migration may need re-triggering by hand. Both
`benevity-import` routes also return 503 under `hold`/`unknown` (repeat the upload or Retry after
the flip). A `member-portal` letter queued under `hold` but consumed under `off` stays stranded
as `queued` until a staff re-click — one more reason to leave `hold` with `on`.

**Set `on` before deploying.** Because a missing key is `off`, set `<worker>:writes on` for every
Worker that should keep writing *before* deploying the build that reads the switch (otherwise, for
example, `member-portal` login returns 503). CI deploys the sandbox from `main`, so the first time:
create the namespaces, put the sandbox keys `on` (with the real ids filled in locally), and only
then commit the real ids — the runbook's "Merging / first deploy sequencing" has the steps. Set
keys one Worker at a time, **never `all writes on`**: a new `contact-roles` deployment stays `off` until its dry-run counts have been checked and its sandbox smoke tests pass, `people-reclassification` stays `off` until
its staged one-item live check passes, and `donation-rollups` goes `on` only after its webhooks
are subscribed.

**Operator CLI** (`scripts/flags.mjs`, shells out to `pnpm exec cf`; run from the repo root):

```sh
node scripts/flags.mjs member-portal writes hold --env production
```

```sh
node scripts/flags.mjs funraise-sync writes on --env production
```

```sh
node scripts/flags.mjs funraise-sync log debug --env sandbox
```

```sh
node scripts/flags.mjs status --env production
```

```sh
node scripts/flags.mjs retention --env production
```

`writes` writes the KV key first, then pauses (`hold`) or resumes (`on`/`off`) the Worker's main
queues, so a consumer never sees a delivered message while KV still says `hold`; DLQs are never
paused. For `on` it waits 60 s between the KV write and the resume (printing a one-line notice),
so the flip has reached every KV edge cache first. If the KV write succeeds but the queue step
fails, the command exits non-zero and says KV and the queue disagree; `status` then marks the row
`MISMATCH`. A queue missing from the account's queue list is a failure, never a skip: create a
Worker's queues (deploy it once) before setting its key. `all` runs every Worker even after one
fails, then lists each failure (Worker, step, and any KV/queue mismatch) and exits non-zero. cf
runs from `member-portal/` (its pinned version, with `--mode sandbox` for `--env sandbox`), with a
120 s timeout per call; its KV commands take the FLAGS namespace id from
`member-portal/cloudflare.config.ts`, and its queue commands take a queue's id, which each run
looks up once with `cf queues list`. `status` prints, per Worker,
the mode, log level, and each queue's paused/delivering state and backlog (`?` where a value could
not be read or cf's output could not be parsed), and exits non-zero on any `MISMATCH` or
`?`. `retention` sets 14-day message retention (1,209,600 s) on every main
queue and DLQ; it is operational, not in `cloudflare.config.ts`. Leave `hold` with `on`, not `off`:
`hold` to `off` drops what was held. After a `writes hold`, wait about a minute (the KV cache
window) before starting anything that relies on it, such as the load; the CLI already waits
before resuming queues on `on`.

**Outage retry.** Main-queue consumers retry with a delay of `min(60 x 2^(attempts-1), 3600)`
seconds (1 minute doubling to 1 hour), raised to any longer hint (`Retry-After`, midnight for a
daily limit; hinted waits capped at 12 h), with `maxRetries: 100` (about 4 days) before the DLQ.
Combined with 14-day retention, a multi-day Monday outage or a long `hold` queues up instead of
dead-lettering. Error classification (retryable vs terminal) is per Worker. Two queues differ:
`sponsor-outreach` retries 10 times, and `member-map`'s refresh doesn't retry.

**KV namespaces** were created 2026-10-27: `FLAGS` (`1dec1f10ebcc41e7a464179ba2b37628`) and
`sandbox-FLAGS` (`a80c21a348064e07bb9c1bff16bee1a4`). All 17 in-scope `cloudflare.config.ts` files carry
both ids (forks: create your own with `pnpm exec cf kv namespaces create --title FLAGS` and
`pnpm exec cf kv namespaces create --title sandbox-FLAGS`, and replace them);
`node scripts/check-worker-flags.mjs --strict` (`worker-flags-copies` step of `.github/workflows/checks.yml`) verifies they match and that every Worker's `src/flags.ts` is
byte-identical to the canonical `member-portal/src/flags.ts`.

## Reliability: traffic and cost limits

**The account is on Workers Paid**, through Cloudflare's Project Galileo (confirmed 2026-09-29). That lifts
the D1 100k-writes/day Free cap that stalled `donation-rollups` twice in September (its README has
the details). Every Worker here was built on Workers Free, though, where usage cost nothing no
matter the volume and nothing ever had to bound a request's cost — and on Paid, nothing stops a
traffic spike (a bot crawl, a flood against a discovered webhook URL, a viral link) from becoming
an expensive one. Two guardrails, applied before the move so they predated it rather than
following a surprise bill:

**Per-IP request rate limiting**, via Cloudflare's [Workers Rate Limiting
binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) — GA,
included on every plan, no upgrade needed. Every Worker with a hostname and code behind it (webhook
receivers, public pages and staff pages) checks a blanket
`REQUEST_RATE_LIMITER` binding — keyed on `CF-Connecting-IP` — before any routing, D1, or Monday
work happens, in each Worker's own `src/rateLimit.ts` (`member-portal`'s is
`src/requestRateLimit.ts`, since this filesystem is case-insensitive and it already has a
`ratelimit.ts` for its login-specific limiting). One exception to "before any routing":
`svbc-calendars` checks it only on a cache MISS for its cached routes, since calendar apps poll
`.ics` feeds from a few shared IPs and a cache HIT costs nothing to serve. (Those same calendar
apps are non-browser clients, so the zone's Super Bot Fight Mode would challenge them; a WAF custom
rule exempts only the `.ics` paths — `svbc-calendars/README.md`, Deploy step 7.) This is deliberately coarser than each Worker's
own webhook-secret or signature check: that check still runs and still rejects a bogus delivery,
but a flood of requests — valid secret or not — now costs at most the configured rate instead of
one full request (D1 lookup, JSON parse, Monday-shaped work) per delivery. Webhook receivers are
set to 60 requests/min/IP (generous against real volume — a few hundred events a month; one
exception: `donation-rollups` exempts deliveries that pass its webhook-secret check, because a
bulk edit on the Donations board makes Monday itself exceed 60/min from a handful of IPs); the two
public-facing Workers (`svbc-calendars`, and `member-portal`'s blanket limit on top of its
existing tighter login/change/verify limits) are set to 120/min/IP. `monday-backup` has no public
HTTP surface (`worker.workersDev`/`worker.previewUrls` both `false`, no domains) and is excluded;
`salesforce-import` is a local CLI, not a deployed Worker, and is excluded too. Tune the numbers
in each Worker's `cloudflare.config.ts` rate-limit bindings as real traffic patterns emerge.

**A per-invocation CPU cap**, via `worker.limits.cpuMs` ([`limits.cpu_ms`](https://developers.cloudflare.com/workers/wrangler/configuration/#limits) in Wrangler's terms)
in the Worker's `cloudflare.config.ts` — a cost guardrail against a runaway invocation, not only a
traffic one. Cloudflare's own pricing
docs name this the specific mitigation for "accidental runaway bills or denial-of-wallet attacks."
It matters because Workers Paid's *default* is 30 seconds/request (up to 5 minutes, or 15
minutes for a cron on a >=1hr interval), a 3000x jump from Workers Free's 10ms hard cap. Webhook receivers and
`member-portal` are set to a 100ms cap: 5–50x their typical CPU usage (Cloudflare's docs cite
2–20ms as normal for most workloads, including ones parsing large payloads), so it shouldn't
interfere with real work, but it means the account can never accidentally bill 30 seconds of CPU
for one request. Cron Workers that do real work per run are capped higher, each sized to its job
(see its `cloudflare.config.ts`): `report-digests` 500ms; `contact-roles`, `mailchimp-sync`,
`people-reclassification` and `sync-watchdog` 1,000ms; `nearby-search` 2,000ms;
`donation-rollups` (its nightly custodian reads every People item for the donor roll call),
`dtd-sync` and `impact-attribution` 30,000ms; `sponsor-outreach` 2,000ms, `zoom-phone-sync` 1,000ms,
`tracker-list` 10,000ms and `dashboard-feed` 60,000ms; `monday-backup` and `member-map` 300,000ms (the
configurable maximum; a CPU-limit kill is uncatchable, and the old 100ms cap silently killed every
backup run, [GL#29](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/29)). Raise a cap when real
usage approaches it — the Cloudflare dashboard's per-Worker CPU-time metrics are the source of
truth for that, not a guess made here. Five Workers set no cap (checked 2026-12-22):
`attendance-report`, `email-signature` and `status-page`, plus the static sites `onecause-embeds` and
`svbc-bike-lanes`. Set one in every new Worker.

**Account-level spend alerting is not code-configurable** — Cloudflare has no API/CLI-managed
hard spend cap, only a dashboard Notification on a usage threshold. One already exists on this
account: a Cloudflare-auto-created "Billing Budget Alert" at **$10/month**, emailing SVBC staff.
Project Galileo covers the zone's Business plan, not Workers Paid, so expect the $5/month Workers
base subscription on the bill; the $10 alert then fires once usage overage passes $5 — a useful
early warning, so leave it (reviewed 2026-10-06). Manage it at **Manage account → Notifications**
in the Cloudflare dashboard.

## Error monitoring: Workers Issues

Every Worker, production and sandbox, sets `worker.observability.issues.enabled` in every mode of its `cloudflare.config.ts`
([Workers Issues](https://developers.cloudflare.com/workers/observability/issues/), open beta, free
during the beta). The runtime groups uncaught exceptions, 5xx responses, `console.error()` output,
and logs that carry a stack trace into one issue per bug, with no SDK involved. Keep the key in
every mode: a deploy whose config omits it turns Issues **off** for that Worker. (Under Wrangler
it needed Wrangler ≥ 4.145, since older versions don't recognize the key.)

**Automations** (sending an issue to a coding agent, webhook, or chat when it crosses an occurrence
threshold or comes back after a quiet period) live in the Cloudflare dashboard, or the `cf` CLI,
not in this repo. SVBC's, one per production Worker into the private staff Slack channel, are
listed in [`docs/runbooks/sync-alerting.md`](docs/runbooks/sync-alerting.md) so a fork can
recreate them. The payload includes the logs around the failure, so **never log an email
address**: name the donor's Monday item ID instead. `mailchimp-sync` and `member-portal` each
carry a `src/logSafe.ts` whose `errorText()`/`redactEmails()` scrub addresses from error text
before it's logged, because Mailchimp and email-send errors quote the recipient. `mailchimp-sync`
logs a Mailchimp member by its `memberId()`, the subscriber hash Mailchimp's API and UI use.

CI enforces this with the `log-safety` step of `.github/workflows/checks.yml`: [`scripts/check-log-safety.mjs`](scripts/check-log-safety.mjs)
fails on any `console.*()` call whose arguments name an `email`/`recipient` identifier or a
`.to`/`.cc`/`.bcc` field, unless it's wrapped in one of those helpers. Run it locally with
`node scripts/check-log-safety.mjs`. It can't see through indirection (a variable holding an
object with an address in it), so it's a backstop, not a proof. A deliberate exception takes
`// log-safety: allow — <reason>` on the line above, as in `member-portal`'s local-only
`ConsoleEmailSender`, which never deploys.

## Branded email template

Outbound HTML email (donor login links, letter-ready notices, bike valet feedback requests) shares
one branded layout — dark SVBC-gold header with the logo, light/dark-mode-aware body, plain-text
part — rather than each Worker sending bare, unstyled HTML. `member-portal/src/email/layout.ts` is
the source of truth; `bp-feedback-notify/src/email/layout.ts`,
`report-digests/src/email/layout.ts` and `dtd-sync/src/email/layout.ts` are copies, same reasoning as every
other per-Worker copy in this repo (see "Concurrency" above). The logo itself is a PNG (email
clients don't render the site's inline SVG logo) served by member-portal at `GET /email/logo.png`
and referenced by every Worker's email config as an absolute URL — regenerate it from
`member-portal/src/assets/logo.ts`'s SVG source with a tool like
[resvg-js](https://github.com/thx/resvg-js) if the artwork ever changes.

Monday.com automation emails (configured in Monday's own UI, not deployed code) use a separate
static template — see [`docs/email-branding/`](docs/email-branding/) — since Monday's automation
composer can't run this repo's code.

## Deploys

**First production deploy of the whole set:** [`docs/production-deploy-checklist.md`](docs/production-deploy-checklist.md)
is the ordered, cross-Worker checklist SVBC used around the `salesforce-import` production load. The
cutover is done; it is kept for forks.

**Production deploys come from GitHub Actions too.** `workers.yml`'s `deploy-production` job runs
`pnpm exec cf deploy --mode production` (or the entry's own `mode`) on pushes to `main`, after the sandbox deploy, for each changed Worker with a
`production` entry in `.github/workers.json`. It stops before deploying while the Worker's D1 has
unapplied migrations, and never changes a write switch, so a merge that needs a migration, secret
or flag still needs that step done by hand first. `svbc-bike-lanes` has its own workflow. Manual `pnpm run deploy` still
works for first-time provisioning or emergencies, but routine changes ship by merging — this repo
previously drifted from production for months when a Worker was deployed by hand and its CI
connection silently broke. Its token is the `production` environment's own, limited to the named
production Workers ([permissions](docs/manual/06-ci-and-deploy.md#the-production-deploy-token)).

**A pull request can deploy to the sandbox too:** label it `deploy-sandbox`. Same-repo branches
only, through its own `sandbox-pr` environment with required reviewers; `main` goes back on when
the label comes off or the PR closes unmerged
([setup and caveats](docs/manual/06-ci-and-deploy.md#deploying-a-pull-request-to-the-sandbox)).

**Sandbox deploys come from GitHub Actions.** `.github/workflows/workers.yml`'s `deploy-sandbox`
job runs `pnpm exec cf deploy --mode sandbox` (or the entry's own `mode`) on pushes to `main`, for each changed Worker with a
`sandbox` entry in `.github/workers.json`. The job's `CLOUDFLARE_API_TOKEN` ([GL#58](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/58)) is a secret of the GitHub `sandbox`
environment, which is restricted to the `main` branch; pull requests (forks included) never see it,
and it must never be a repository secret. In Cloudflare it is limited to editing the named sandbox
Workers, plus queue and route writes, because the sandbox shares production's account
([permissions, adding a Worker, renewing](docs/manual/06-ci-and-deploy.md#the-sandbox-deploy-token)).
If the secret is missing the job fails rather than skipping green (#89). The ruleset on `main` (PR required, `ci-ok`
and `checks` required, no force push) and Actions' approval requirement for first-time fork
contributors are the rest of the boundary.

**Cloudflare Workers Builds is retired (December 2026).** Don't connect a Worker to it: a branch
build runs that branch's code with the connection's build token, and a second deploy path deploys
each merge twice. The "svbc-events-widgets build token" that Cloudflare made for it can be deleted.

Production Workers with a `production` entry deploy on merge through the `deploy-production` job, and
`svbc-bike-lanes` through its own workflow; [manual chapter 6](docs/manual/06-ci-and-deploy.md#what-deploys-when)
lists which Worker deploys how. **Sandbox Workers deploy on merge since 2026-11-24**, when the
`deploy-sandbox` token was set, except Workers with no `sandbox` entry in `.github/workers.json`. CI never applies D1
migrations, so apply a new one to the sandbox **before merging** the code that reads it. To deploy
by hand, from an up-to-date `main` checkout: `cd <worker> && pnpm install --frozen-lockfile && pnpm run deploy:sandbox`.
Design: [`docs/superpowers/specs/2026-09-18-sandbox-environment-design.md`](docs/superpowers/specs/2026-09-18-sandbox-environment-design.md)
§8.

## License

MIT — see [`LICENSE`](LICENSE). Chosen specifically so other nonprofits can fork, adapt, and
redeploy any of these against their own Monday.com/CRM setup with no copyleft obligations or legal
review overhead — the goal here is adoption, not protecting this code from reuse.

This repo exists as a deliberate split from SVBC's private planning repo, so the migration plan
and data-survey docs (which contain SVBC-internal detail) stay private while the Workers can be
public, as it is on GitHub since 2026-11-17. Keep the split clean: nothing from the private repo's `docs/` tree belongs
here.

## Issue and MR numbers

This repo moved from GitLab to GitHub on 2026-11-17. `GL#NN` and `GL!NN` in these files are GitLab
issue and merge request numbers, linked to the GitLab project, which stays as a read-only record.
Bare `#NN` and `!NN` in commit messages before 2026-11-17 are GitLab numbers too. History was
rewritten at the move to remove personal data from old test fixtures, so commit SHAs differ from
GitLab's.
