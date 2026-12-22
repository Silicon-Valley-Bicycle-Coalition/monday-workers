# Operations

Day-to-day running: the write switch, queues, logs and alerts, backups, the repo-wide operator
scripts, and the chores that keep the system healthy.

## The write switch

[Chapter 2](02-architecture.md#the-write-switch) explains what `on`, `hold` and `off` mean. This
section covers using them. The CLI is `scripts/flags.mjs`. It calls `pnpm exec cf` under the
hood, so you must be logged in (`pnpm exec cf auth login`; cf doesn't reuse a Wrangler login). Run it from the repo root.

```sh
node scripts/flags.mjs status --env production                   # every Worker: mode, log level, queue state, backlog
node scripts/flags.mjs funraise-sync writes hold --env production
node scripts/flags.mjs funraise-sync writes on --env production
node scripts/flags.mjs funraise-sync log debug --env sandbox      # redacted payloads in skip logs
node scripts/flags.mjs retention --env production                # set 14-day retention on every queue
```

What `writes` does:

- **`hold`** writes the KV key, then **pauses** the Worker's main queues.
- **`on`** writes the KV key, waits 60 seconds for KV edge caches to catch up, then resumes the
  queues.
- **`off`** writes the key and resumes the queues. They then drain as dry runs.
- Dead-letter queues are never paused.

If the KV write works but the queue step fails, the command exits non-zero, and `status` shows
the row as `MISMATCH`. Fix it by re-running the same command.

### Rules

- **Leave `hold` with `on`, never `off`.** Going from `hold` to `off` throws away everything
  held.
- **Never run `all writes on`.** Some Workers must stay `off` until their own rollout gates pass:
  `quickbooks-sync` (postponed), `sponsor-outreach` and `zoom-phone-sync` (not live). `all` would turn
  them on. Flip Workers one at a time.
- **Wait about a minute after `hold`** before relying on it. Reads are cached for 30 seconds.
- `sync-watchdog` alerts when a production Worker's switch isn't the value in its config
  (`expectedWrites`). If you change a switch on purpose for more than a few hours, update
  `sync-watchdog/config/svbc.json` and redeploy it, or expect the alert.

### When to use which

| Situation | Use |
|---|---|
| A bulk change in Monday (an import, a board rebuild, a column migration) that Workers shouldn't react to or write over | `hold` the affected Workers, do the work, then `on` |
| A Worker is writing bad data | `hold` it at once. Investigate, fix, deploy, then `on`. Held work then writes with the fix. |
| A Worker must not process anything it receives, for now or later | `off` |
| A new Worker's first run in production | Deploy with `off`, read its dry-run logs, then `on` |

The full procedure used during the Salesforce migration is in
[`docs/runbooks/migration-hold.md`](../runbooks/migration-hold.md). Each Worker's chapter says
how that Worker behaves under each mode.

## Queues and dead letters

```sh
pnpm exec cf queues list                                              # every queue, with its id and paused state
pnpm exec cf queues get <queue id>                                    # one queue: consumers, settings
pnpm exec cf queues metrics get <queue id>                            # one queue's backlog
pnpm exec cf queues edit <queue id> --settings-delivery-paused        # pause; flags.mjs does this for you
pnpm exec cf queues edit <queue id> --settings-delivery-paused=false  # resume
```

cf's queue commands take the queue's id, not its name; `cf queues list` gives both.

A growing **main queue** backlog has one of three causes: the consumer is failing and retrying
(check Workers Issues and `cf observability tail`), the Worker is on `hold`, or Monday is down.
Messages wait up to 14 days.

A message in a **dead-letter queue** has used all its retries. Every DLQ except
`member-portal`'s two and `sponsor-outreach`'s has a consumer, which:

- marks the Worker's D1 row as dead-lettered;
- logs one error per batch, which raises a Workers Issues alert in Slack.

Those three (`member-portal-change-requests-dlq`, `member-portal-letter-emails-dlq` and
`sponsor-outreach-builds-dlq`) raise no alert, so check them by hand: `pnpm exec cf queues metrics get <queue id>` shows the backlog.

To recover:

1. Find and fix the cause. Common causes:
   - a renamed Monday column or a missing status label;
   - a revoked token;
   - a config id that points at a deleted board.
2. Deploy the fix.
3. Re-drive with the Worker's script, which re-enqueues the failed rows from D1:
   - `funraise-sync`: `node scripts/redrive-failed.mjs`
   - `mailchimp-sync`: `node scripts/redrive-dead-lettered.mjs`
   - `donation-rollups`: `node scripts/redrive-pending.mjs`

   Each script's header and the Worker's README give the flags. Run it with `--env sandbox`
   first if you can.

## Which version is live?

`main` isn't necessarily what's running: a deploy can fail or be held by an unapplied migration, and some
Workers deploy by hand ([chapter 6](06-ci-and-deploy.md#what-deploys-when)). Before debugging code, find out which build is
live:

```sh
pnpm exec cf workers deployments list --worker svbc-<worker>     # recent deploys: time, version id, author, message
pnpm exec cf workers versions get <version-id> --worker svbc-<worker>
```

A deploy records no Git commit, so pass one when you deploy:
`pnpm exec cf deploy --message "$(git rev-parse --short HEAD)"`. If the latest deployment has no
commit in its message, compare its time with `git log --merges main` and the Worker's README
status. If in doubt, redeploy from a known commit.

## Inspecting a Worker's D1 database

Each Worker's D1 holds its ledger: events received, what was written, cursors, failures. The
schema is in `<worker>/migrations/`. Query it read-only from your laptop:

```sh
cd <worker>
pnpm exec cf d1 query <database id> --sql "select name from sqlite_master where type='table'"
pnpm exec cf d1 query <database id> --sql "select * from events order by received_at desc limit 20"
pnpm exec cf d1 query <sandbox database id> --mode sandbox --sql "…"
```

cf's D1 commands take the database's id, not its name: the `id` of the `bindings.d1` entry in
that mode of the Worker's `cloudflare.config.ts`.

Rows can hold donor names and emails, so don't paste results into issues or chat. Only write to
D1 by hand if a runbook says to. D1 Time Travel can undo a mistake within 30 days:
`pnpm exec cf d1 time-travel restore <database id> --timestamp <ISO time>`.

## Logs

```sh
pnpm exec cf observability tail --worker svbc-<worker>              # live logs, production (newline-delimited JSON)
pnpm exec cf observability tail --worker svbc-<worker>-sandbox      # sandbox
pnpm exec cf observability tail --worker svbc-<worker> --filters \
  '{"filterCombination":"and","filters":[{"key":"$metadata.level","type":"string","operation":"eq","value":"error"}]}'   # errors only
```

Use the dashboard for history. **Workers & Pages → the Worker → Observability** has Workers Logs
for the last few days, and **Settings → Trigger Events** shows cron runs. **Issues** groups errors
by cause.

## Alerts and what they mean

Two sources post to the **private staff Slack channel**. The sandbox never posts there.

1. **Workers Issues automations**, set up in the dashboard. Each production Worker has two
   automations: "occurs once" and "recurs after 24 hours". They fire when a Worker throws, logs
   `console.error`, or returns a 5xx. A dead letter shows up this way.
2. **`sync-watchdog`** runs hourly at :40 and catches silence. It reports when:
   - a cron didn't run within its allowed gap;
   - a write switch isn't the expected value;
   - a queue isn't draining;
   - a Custom Domain or Workers route on the zone changed;
   - the "Enter a gift" form shows a question it shouldn't;
   - `dtd-sync`'s weekly import didn't finish;
   - the Mailchimp contact count or monthly sends come near the plan's limit.

   It repeats an unresolved problem after 24 hours, says when the problem recovers, and posts a
   heartbeat every Monday at 16:40 UTC. **If the heartbeat stops, the watchdog itself is down.**

`monday-auth`, `monday-backup` and `mailchimp-sync` also post their own alerts (consent lost,
backup incomplete, and so on). Their chapters list them.

The message-by-message guide is
[`docs/runbooks/sync-alerting.md`](../runbooks/sync-alerting.md). Symptom-first troubleshooting
is in [chapter 8](08-troubleshooting.md).

### Adding a Worker to monitoring

When a Worker with production crons goes live:

1. Move it from `notLive` to `watched` in `sync-watchdog/config/svbc.json`. Give it a
   `maxGapHours` for each cron (twice the interval; at least 3 for hourly, 30 for daily, 192 for
   weekly) and its `expectedWrites`.
2. Redeploy `sync-watchdog`. CI's `coverage.test.ts` fails until every Worker with production
   crons is listed.
3. In the dashboard, add the two Workers Issues automations (**Issues → Automations → Add
   automation**, destination `staff-slack-private`) and record them in `sync-alerting.md`.

## Backups and restore

`monday-backup` takes a nightly snapshot of every Monday board, item, update and doc that the
Read-only app can see. It writes the snapshot, encrypted with
`BACKUP_ENCRYPTION_KEY`, to a folder per run on the backup **Google Shared Drive**. It alerts
Slack if a run is partial.

Restoring is an operator task done from a laptop: `cd monday-backup && pnpm run restore`. Follow
[`monday-backup/RESTORE.md`](../../monday-backup/RESTORE.md): pick a snapshot, decrypt, dry run,
restore into an **empty** workspace, then verify. A restore creates new boards with new ids. It
doesn't overwrite the live ones. **The full restore hasn't been rehearsed end to end yet**
(RESTORE.md, "Restore rehearsal"), so treat a first real restore with care and rehearse it in
the sandbox when you can.

Also keep in mind:

- **Monday's own safeguards:** boards, items and columns go to the trash or archive for 30 days
  before permanent deletion, and the account admin can restore them there. Check the Monday UI
  before reaching for a snapshot.
- **What's not backed up:** file contents attached to items (metadata only), deleted boards still
  in Monday's 30-day trash, Worker D1 databases, and Cloudflare configuration (which is in Git).
  D1 has its own point-in-time recovery: `pnpm exec cf d1 time-travel restore <database id> --timestamp …`
  covers the last 30 days. Secrets
  are in the IT keychain ([chapter 3](03-accounts-and-access.md#where-secret-values-live-the-it-keychain)).

## Operator scripts at the repo root

All are dependency-free Node scripts with `node:test` tests beside them. Each starts with a
comment describing its usage. Run one with your own token from the keychain:
`node scripts/keychain-env.mjs run --env production -- node scripts/<name>.mjs …`
([chapter 5](05-development.md#secrets-on-your-laptop)). A Worker's own scripts are listed in its chapter.

| Script | Use |
|---|---|
| `keychain-env.mjs` | Keeps operator secrets in a locked macOS keychain and passes them to one command ([chapter 5](05-development.md#secrets-on-your-laptop)) |
| `flags.mjs` | Write switch and queue retention (above) |
| `check-monday-token-scope.mjs` | Which workspaces and boards a Monday token can actually reach |
| `make-boards-private.mjs` | List or change board privacy, with a dry run by default. As of this writing `--apply` fails on SVBC's account, so make boards private in the UI. |
| `mark-read-only-columns.mjs` | Adds 🔒 and 📜 to the columns in `MARKED_COLUMNS` and sets their column descriptions |
| `check-donation-form.mjs` | Checks the staff "Enter a gift" form shows only the expected questions, each for the right Status (`--form <token>`) |
| `smoke-donation-entry.mjs` | Creates, checks and deletes test gifts, and a pledge through to payment, on a **sandbox** Donations board |
| `windfall-board.mjs`, `funding-leads-board.mjs`, `sponsor-outreach-setup.mjs`, `propose-partner-types.mjs` | One-off board builders, each with a runbook in `docs/runbooks/` |
| `funder-report.mjs` | Writes the VTA and SMCTA report numbers for a quarter, a year or any dates to a Monday doc on the private Funder Reports board; dry run by default (ids in `funder-report.config.json`) |
| `move-monday-webhooks.mjs` | Moves one Worker's Monday webhooks to its Custom Domain, through the broker |
| `delete-app-webhooks.mjs`, `create-app-webhooks.mjs` | List, save, delete and re-create the Staff sync app's webhooks when the broker moves to another app ([runbook](../runbooks/sandbox-integration-sso.md)) |
| `build-stewardship-emails.mjs` | Refreshes the previews in `docs/email-branding/stewardship/` from the copy in `mailchimp-sync/src/stewardship/copy/` ([runbook](../runbooks/stewardship-emails.md)) |
| `build-font-modules.mjs` | Regenerates the self-hosted fonts in `member-portal`, `svbc-calendars`, `status-page`, `email-signature` and `attendance-report` |
| `check-bimi-svg.mjs` | Checks the BIMI inbox logo, the repo copy or the hosted URL ([runbook](../runbooks/bimi.md)) |
| `build-email-signature.mjs` | Builds a staff member's Gmail signatures from a JSON file of their details, the same HTML as the staff page at `signature.bikesiliconvalley.org` ([runbook](../runbooks/email-signature.md)) |
| `manual-reference.mjs`, `check-manual.mjs`, `build-manual.mjs` | This manual |
| `copy-gitlab-issues.mjs`, `rewrite-gitlab-refs.mjs` | Used once for the move from GitLab (November 2026) |
| `check-*.mjs` (other) | The CI checks in [chapter 6](06-ci-and-deploy.md#checksyml-steps). Run any of them locally. |

## Recurring chores

| When | Chore | How |
|---|---|---|
| Every Monday | Check the watchdog heartbeat arrived in Slack | If it didn't, check `svbc-sync-watchdog` |
| Monthly | Skim open Workers Issues in the dashboard | Resolve fixed ones so recurrences alert again |
| Monthly | `node scripts/flags.mjs status --env production` | Every row as expected, no `MISMATCH` or `?` |
| Monthly, once deployed | Check `https://dashboard-feed.bikesiliconvalley.org/health` shows a `generatedAt` from today, and the Sheet's `feed_info` tab a `pulled_at` from today | [`dashboard-feed`](workers/dashboard-feed.md#failure-modes) |
| Quarterly | Check a backup run on the Shared Drive is complete and recent | `monday-backup` chapter |
| At least every two quarters | **Bump the Monday API version** | Change `MONDAY_API_VERSION` in the canonical `monday-backup/src/monday/graphql.ts`, copy it to every Worker (the `monday-graphql-copies` list), and update the literal in `salesforce-import` and `bp-feedback-notify`. Run every Worker's tests, deploy, and confirm with `{ version { value kind } }` that it's still served as itself. |
| When staff join or leave | Review Cloudflare members, GitHub org, Monday admins and private-board subscribers. Rotate secrets the leaver could read. | [Chapter 3](03-accounts-and-access.md) |
| When a Donations column is added | Hide it on the "Enter a gift" form, then run `check-donation-form.mjs` | [`CLAUDE.md`](../../CLAUDE.md), "The staff 'Enter a gift' form" |
| When a Worker starts writing a column | Add it to `MARKED_COLUMNS` and run `mark-read-only-columns.mjs` | [Chapter 2](02-architecture.md#read-only-column-markers) |
| Before trusting a token's reach | `check-monday-token-scope.mjs` | [Chapter 2](02-architecture.md#monday-access-the-token-broker) |
| Within 30 days of an AI agent querying Google Cloud | Delete its transcript, notes and memory of the results, and check they are gone | [Chapter 3](03-accounts-and-access.md#google-cloud-tools-and-ai-agents) |
| Yearly | Renew vendor contracts and check that API keys haven't expired | Private appendix has renewal dates |
| After a Worker change ships | Rebuild this manual's PDF and upload it as a new Box version | [`docs/manual/README.md`](README.md) |

## Costs

The Cloudflare account pays for Workers Paid ($5 a month base). Project Galileo covers the
zone's Business plan, not Workers. Usage at SVBC's volume stays near the included limits. Queues
and D1 operations are well under quota. The $10-a-month billing alert is the early warning.
Per-Worker CPU and request metrics are in the dashboard. Monday seats (including the integration
user's) and vendor subscriptions are billed by those vendors. See the private appendix.
