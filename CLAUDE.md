# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository. It
holds the rules that break something when you miss them. The detail lives in the docs below.

## What this is

SVBC's Cloudflare Workers, one subdirectory per Worker, built for the Salesforce → Monday.com CRM migration
and for the integrations that came after it. Open source (MIT) and public, so other nonprofits can fork it and
redeploy against their own accounts.

There is no root-level Worker code and no root `package.json`. The root-level exception is `scripts/`:
dependency-free `.mjs` files (CI checks and operator tools) with `node:test` tests beside them.

| Where | What it owns |
|---|---|
| [`README.md`](README.md) | "Status at a glance" (what is live, the only place for deploy status), shared conventions |
| `<worker>/README.md` | The spec for that Worker: ask, data flow, APIs, Monday targets, operator steps, history |
| [`docs/manual/`](docs/manual/README.md) | The IT manual: architecture, environments, CI and deploys, operations, one chapter per Worker |
| [`docs/runbooks/`](docs/runbooks/) | Step-by-step procedures |
| [`docs/superpowers/specs/`](docs/superpowers/specs/) | Dated design documents: why something is the way it is |
| [`docs/uat/`](docs/uat/README.md) | Staff test scripts |

References to `migration-plan.md` or to `docs/*` files that aren't here point at the private planning repo
(`monday-migration`). You don't need it to build a Worker.

**Update the docs in the same pull request:** the Worker's README, its manual chapter, its UAT script if
staff-visible behavior changed, and the root README's status table if deploy status changed. This repo is
public: never commit a secret, a form token or real donor data, and name roles, not people, in `docs/manual/`.
`data/` directories (such as `salesforce-import/data/`) hold real donor records and are gitignored; never
remove that rule.

## Concurrency — default to a worktree

One topic, one branch, one worktree. For a new Worker, or a change of any real size, don't edit the primary
`monday-workers` checkout. Claude Code sessions use the `EnterWorktree` tool (worktrees land under
`.claude/worktrees/`); by hand:

```sh
git fetch origin
git worktree list
git worktree add ../monday-workers-<short-topic> -b feat/<topic> origin/main
```

After the merge, remove the worktree and its branch. First copy out gitignored files you can't regenerate,
because `git worktree remove` deletes them without a word: commands in
[manual chapter 5](docs/manual/05-development.md#one-topic-one-branch-one-worktree).

**A worktree holds exactly one active agent, ever.** Two real collisions are behind this: sub-agents that
shared a `cwd` broke each other's tests and absorbed each other's edits, and two sessions in the primary
checkout merged an unrelated commit to `main`.

- **Default:** do the fixes yourself, one at a time, and commit after each.
- **Parallel sub-agents only when the fixes are truly independent:** give each its own worktree on its own
  throwaway branch off the feature branch, then merge or cherry-pick each one back **sequentially** yourself
  and remove the temporary worktrees and branches.
- Never pass your own `cwd` to a sub-agent that is going to edit files.

`.githooks/pre-commit` backs this up: it runs the log-safety check on staged Worker source, and in the primary
checkout it refuses a commit on any branch other than `main`. Enable it once per clone with
`git config core.hooksPath .githooks`. Bypass it for a genuine one-line fix with `git commit --no-verify`.

## Commands

Run everything from inside a Worker's directory. The package manager is **pnpm**, pinned in each
`package.json`. Never run `npm install`: CI fails on a `package-lock.json`.

```sh
pnpm install --frozen-lockfile
pnpm test                            # vitest run
pnpm test -- path/to/file.test.ts    # one file
pnpm test -- -t "test name"          # one test by name
pnpm run typecheck                   # cf workers types, then tsc --noEmit
pnpm run dev:sandbox                 # local Worker, sandbox config
pnpm run deploy:sandbox              # cf deploy --mode sandbox
```

- **Plain `pnpm run dev` uses the production config**, and writes to production once `.dev.vars` holds real
  secrets.
- **Never run a bare `tsc --noEmit` on a Worker.** Binding types are generated into the gitignored
  `.cloudflare/types`, so it reads a stale or missing copy. The CLIs `salesforce-import` and `geo-filter` have
  no Worker config, so their `typecheck` is a plain `tsc`. `onecause-embeds` and `svbc-bike-lanes` have no
  `typecheck`.
- `salesforce-import` runs as `pnpm run cli -- <extract|geocode|transform|load|validate>`.
- The root scripts' tests: `node --test "scripts/*.test.mjs" "scripts/lib/*.test.mjs"`.
- Cloudflare's CLI is `cf`, always as `pnpm exec cf`. A Worker's config is `cloudflare.config.ts`, with the
  bundler's settings in `wrangler.config.ts`. CI refuses a `wrangler.json`, `wrangler*.jsonc` or
  `wrangler*.toml`.

Operator scripts are listed in
[manual chapter 7](docs/manual/07-operations.md#operator-scripts-at-the-repo-root) and in each Worker's
chapter. They read secrets through `scripts/keychain-env.mjs`, which asks the operator for a password each
time. Never try to unlock that keychain, and never read the user's `.env.*` files instead.

## CI and deploys

- `.github/workflows/checks.yml` runs the copy rosters and the repo checks. `.github/workflows/workers.yml`
  tests each changed Worker, then deploys from `main`. `checks` and `ci-ok` are the required checks. The steps
  are described in [manual chapter 6](docs/manual/06-ci-and-deploy.md).
- **A merge to `main` can deploy to production.** `.github/workers.json` is the roster: a Worker with a
  `production` entry deploys on merge, unless its D1 has unapplied migrations. Apply an additive migration
  before you merge the code that needs it. Any changed file in the Worker's directory counts, its README too.
- The checks fail on, among others: a `console.*()` call that could log an email address, a Worker directory
  missing from the roster, a Worker with no manual chapter (nine headings), a reused rate-limit `namespace`,
  `workers.dev` or preview URLs left on, and a drifted copy of a shared module.
- `.github/CODEOWNERS` requires an owner's review on what decides a deploy: `.github/`, `scripts/`,
  `.githooks/`, every Worker config and every dependency file. The maintainer merges their own PRs on those
  paths with the ruleset's org-admin bypass. Never use the bypass on someone else's PR without a review.
- Deploy only from a commit on `origin/main`.

## Architecture

**Webhook-driven Workers** (`funraise-sync` is the reference): a Hono route validates and dedupes the event
into D1, then puts a message on a Cloudflare Queue. The Worker's `queue()` handler does the Monday write.
Failed writes retry, then go to a dead-letter queue, so nothing is lost silently. A D1 row means "ingested",
not "written".

**Cron-polled Workers** need no queue: a failed run heals on the next one. The one invariant: the D1 cursor
advances only *after* a confirmed Monday write. `people-reclassification` is the example. `contact-roles`
recomputes everything each run, so it has no cursor.

**`salesforce-import`** is a one-time batch CLI with a resumable ledger. It uses neither pattern.

**Config, not hardcoding.** SVBC-specific values (board ids, field names, city lists) go in the Worker's
`config/*.json`, validated at startup. A fork must be a config change, not a rewrite.

**Outside the conventions below.** `svbc-calendars` (the public website's calendar feeds) predates this repo
and has its own `CLAUDE.md`. `svbc-bike-lanes` is a static site with its own workflow and no sandbox mode. The
sandbox, write-switch and Monday rules don't apply to either.

### Sandbox: inbound only, no outbound data

Every other Worker has a `sandbox` mode in `cloudflare.config.ts` (the `member-portal` writer's is
`writer-sandbox`) with its own name, D1, queues, secrets and bindings. Most also have a `config/sandbox.json`,
chosen by `env.ENVIRONMENT` in `src/environment.ts`. Outbound sinks are locked at the platform where possible
(`allowedDestinationAddresses` on the `sendEmail` binding) and by `config/split.test.ts`, which fails when the
two configs share a sink or an id. For a new Worker, copy `member-portal`'s `environment.ts`, split test and
sandbox mode. Design: [sandbox environment](docs/superpowers/specs/2026-09-18-sandbox-environment-design.md).

### Write switch (off / hold / on)

A Worker that writes to Monday reads `<worker>:writes` from the shared `FLAGS` KV namespace (`sandbox-FLAGS`
in the sandbox). A missing key means `off`. A KV read error means `unknown`, which acts like `hold`. The
Workers that carry it are `IN_SCOPE` in `scripts/check-worker-flags.mjs`. The operator CLI is
`scripts/flags.mjs`, and each Worker's behavior under `hold` is in
[the migration-hold runbook](docs/runbooks/migration-hold.md).

- **Set the switch `on` before you deploy** a build that reads it, or a Worker that should write stays `off`.
- **Under `off`, a poller dry-runs and its cursor advances.** What it would have written is skipped for good,
  on purpose. Work ingested under `off` stays a dry run after a flip to `on`. Dry runs store no placeholder
  ids.
- **Under `hold` or `unknown`, crons skip and cursors stay put**, so the first `on` run catches up. Leave
  `hold` with `on`: `hold` to `off` drops the held messages.
- **Not everything queues under a hold.** `bp-feedback-notify` and `benevity-import`'s routes answer 503,
  `monday-backup` skips the run, and `report-digests` skips the hour with no catch-up.

### Queue retries

Delay `min(60 x 2^(attempts-1), 3600)` s, raised to any longer hint (Retry-After, or midnight for a daily
limit, capped at 43,200 s). Main queues use `maxRetries: 100` (about 4 days) with `retryDelay: 60`;
dead-letter consumers use 2. Retention is 14 days, set by `scripts/flags.mjs retention`, not by
`cloudflare.config.ts`. Retryable or terminal is decided per Worker. After an outage error (429, 5xx, timeout,
spent budget) a consumer stops calling Monday for the rest of the batch. Exceptions: `sponsor-outreach`
retries 10 times and `member-map` doesn't retry.

### Shared modules are copied, not imported

Each Worker builds and deploys on its own, so a shared module is a byte-identical copy. **Edit the canonical
file, copy it to every path in the roster, and never edit a copy.** Add a new Worker's path to the roster. A
CI step in `checks.yml` fails on drift.

| Module | Canonical file | Roster |
|---|---|---|
| **One Monday GraphQL transport** (rate limits, 5xx, timeouts, non-idempotent writes) | `monday-backup/src/monday/graphql.ts` | `monday-graphql-copies` |
| Outage breaker for queue consumers | `funraise-sync/src/monday/outage.ts` | `monday-outage-copies` |
| Monday webhook JWT check | `donation-rollups/src/mondayJwt.ts` | `monday-jwt-copies` |
| Write switch | `member-portal/src/flags.ts` | `check-worker-flags.mjs --strict` |
| Employer name matching | `member-portal/src/changeRequests/employerName.ts` | `employer-name-copies` |
| Corridor and point geometry | `geo-filter/src/geometry.ts` | `geo-geometry-copies` |

- **Keep these files strip-only TypeScript:** no enums, namespaces or constructor parameter properties. Node
  runs them directly from `.mjs` scripts.
- Tune the transport through constructor options in the Worker's `client.ts`. Queue Workers use 3 in-process
  attempts. `member-portal` uses 1, because a donor's page must fail fast.
- The transport throws `MondayApiError` (`httpStatus`, `code`, `retryAfterSeconds`), so a consumer can pick
  its delay.
- `salesforce-import` keeps its own client (`src/load/monday.ts`) on purpose. Port a new failure mode between
  the two by hand.

### Monday access

A Worker gets its token from the `monday-auth` broker, never from a secret of its own. Its `MONDAY_AUTH`
service binding picks the app by entrypoint: `PortalToken`, `SyncToken` or `ReadOnlyToken`. Bind the least one
that works; `check-monday-auth-bindings.mjs` holds the mapping. Don't add a `MONDAY_API_TOKEN` secret or a new
use of the optional one still in some `Env` types, and never use a staff member's personal token.

**One integration user is not a scoped one.** It can read and edit every Main board in every open workspace.
Never describe a token as scoped without running `node scripts/check-monday-token-scope.mjs --workspace <id>`
against it.

## Monday boards: rules that bite

**Match column titles with `bareTitle`.** Staff-facing titles carry 🔒 (a Worker writes it) or 📜 (Salesforce
history). Code and config name the *bare* title. Compare through `bareTitle` from
`scripts/lib/column-titles.mjs`, never `c.title === title`, or a setup script creates a duplicate column. A
Worker that imports it adds `scripts/lib/**` to its `extraPaths` in `.github/workers.json`.

**When a Worker starts writing a new column:** add it to `MARKED_COLUMNS` and `COLUMN_DESCRIPTIONS`, run
`scripts/mark-read-only-columns.mjs`, then lock it in the Monday UI
([runbook](docs/runbooks/column-locks.md)).

**A column added to People also goes on People (Historical)**, with the same title, type and label ids.
`people-reclassification` refuses every move while the boards differ. From that directory, run
`node scripts/match-people-columns.mjs --config config/<env>.json` (`--apply` creates what's missing).

**The staff "Enter a gift" form shows every Donations column unless hidden.** A new column appears on the
form, where staff can overwrite it, and a new form view is public by default. When you add a Donations column
or a form view, hide the new question in the form editor and run
`node scripts/check-donation-form.mjs --form <token>`. Never commit the token: it is the whole link.
`sync-watchdog` runs the same check every hour. The visible set is `EXPECTED_QUESTIONS` in
`scripts/lib/donation-form.mjs`, and `SHOWN_FOR` there names the questions that depend on Status. After you
change the Donations automations or the rollups, run `scripts/smoke-donation-entry.mjs` against the sandbox
board. Designs: [entry form](docs/superpowers/specs/2026-11-11-manual-donation-entry-form-design.md),
[pledges](docs/superpowers/specs/2026-11-24-pledges-and-invoices-design.md).

**Visual design:** take colors, type, spacing and components for any page or email from
[`docs/design-system/`](docs/design-system/README.md) and its `tokens.json`, not from older Worker code. Fonts
are self-hosted (`scripts/build-font-modules.mjs`); never link Google Fonts.

## GitHub and history

`github.com/Silicon-Valley-Bicycle-Coalition/monday-workers` is the only home since 2026-11-17. Work goes
through pull requests. `GL#NN` and `GL!NN` are GitLab issue and merge request numbers. So is a bare `#NN` or
`!NN` in a commit message from before that date.

**Branch from `origin/main`, never from GitLab history.** The move rewrote history, so the two share no
commits. In a clone or worktree from before the move, `git merge-base HEAD origin/main` must print a commit
before you build on it.

**PR descriptions: short opener, details folded.** Open with one to three plain sentences: what changes, why,
and whether it needs a careful look (deploys, production data, a behavior staff will notice). Put anything a
reviewer must act on (a manual step, a flag, a migration) in the opener. Everything else goes in a `<details>`
block whose `<summary>` names the model that wrote it, with a blank line after `<summary>`. The shape is in
`.github/pull_request_template.md`.
