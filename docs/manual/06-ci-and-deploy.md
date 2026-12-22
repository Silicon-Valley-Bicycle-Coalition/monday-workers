# CI and deploy

## Pull requests and required checks

All changes reach `main` through a pull request. A ruleset on `main` requires two passing checks
and forbids force-pushes.

| Check | Workflow | What it runs |
|---|---|---|
| `checks` | `.github/workflows/checks.yml` | Repo-wide consistency checks, listed below. They run on every pull request in a few seconds. |
| `ci-ok` | `.github/workflows/workers.yml` | Passes when every affected Worker's `pnpm install --frozen-lockfile`, `pnpm test` and `pnpm run typecheck` pass |

### `checks.yml` steps

| Step | Fails when |
|---|---|
| `monday-graphql-copies` | A Worker's `src/monday/graphql.ts` differs from `monday-backup`'s canonical copy |
| `monday-outage-copies` | An `outage.ts` copy differs from `funraise-sync`'s, or isn't in the roster |
| `geo-geometry-copies` | `nearby-search/src/geometry.ts` differs from `geo-filter`'s |
| `monday-jwt-copies` | A `mondayJwt.ts` copy differs from `donation-rollups`' |
| `employer-name-copies` | The employer-name module in `impact-attribution` or `dtd-sync` differs from `member-portal`'s |
| `worker-flags-copies` | A `flags.ts` copy differs, or the FLAGS KV ids disagree across configs |
| `monday-auth-bindings` | A Worker binds the wrong broker entrypoint or environment |
| `preview-urls` | A mode of a `cloudflare.config.ts` doesn't set `worker.previewUrls: false` (`member-portal`'s local-only mode excepted while nothing deploys it) |
| `workers-dev` | A mode of a `cloudflare.config.ts` doesn't set `worker.workersDev: false` ([#379](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/379); same exception as `preview-urls`) |
| `rate-limit-namespaces` | Two rate-limit bindings share a `namespace`, across Workers or modes |
| `cloudflare-configs` | A Worker's config isn't `<worker>/cloudflare.config.ts` (with `<worker>/wrangler.config.ts` for the bundler), a `wrangler.json`/`.jsonc`/`.toml` or `.wrangler/` file is tracked, a workflow deploys other than with `pnpm exec cf deploy` and a defined mode, or a `.github/workers.json` `mode` isn't one the config defines |
| `log-safety` | Any `scripts/*.test.mjs` fails, or a `console.*` call could log an email address |
| `manual` | A Worker in `.github/workers.json` has no chapter here, a chapter is missing a template heading, a relative link in `docs/manual/` is broken, or a `cloudflare.config.ts` doesn't load in one of its modes |

### `workers.yml`

1. **changes:** `scripts/ci-changed-workers.mjs` works out which Workers a change touches. A
   change touches a Worker if it modifies a file under the Worker's directory or matches one of
   its `extraPaths` in `.github/workers.json`. It **fails if a top-level directory with a
   `package.json` isn't in the roster**, so a new Worker can't skip CI.
2. **test:** for each affected Worker, `pnpm install --frozen-lockfile`, `pnpm test`, any `extraTest`, then
   `pnpm run typecheck`.
3. **deploy-sandbox:** only on pushes to `main`, for each changed Worker that has a sandbox
   environment. It uses the `CLOUDFLARE_API_TOKEN` secret of the `sandbox` GitHub environment
   ([below](#the-sandbox-deploy-token)). If that secret is missing the job **fails**, with a job
   summary naming each Worker that wasn't deployed and the command to deploy it by hand. It used
   to skip and finish green, which made an undeployed sandbox look deployed (#89). It isn't a
   required check, so a red deploy-sandbox marks `main`'s commit without blocking pull requests.
   It deploys code only, never D1 migrations. An entry **skips itself, with a notice**, when `main`
   already has a newer change to the same Worker: that change's own run deploys it. Otherwise a
   slow or re-run older run could put old code back (`scripts/ci-superseded.mjs`). An entry also
   **skips itself, with a warning**, unless its own Worker's `test` job passed in this run
   (`scripts/ci-worker-tested.mjs`), so one Worker's failing test doesn't hold the others'
   deploys. If the newer run's test for this Worker or its deploy failed, the sandbox keeps its
   previous code until that run is fixed or re-run.
4. **deploy-production:** only on pushes to `main`, after `deploy-sandbox`, for each changed
   Worker with a `production` entry in `.github/workers.json`, in roster order (`monday-auth`
   first). It uses the `CLOUDFLARE_API_TOKEN` secret of the `production` GitHub environment
   ([below](#the-production-deploy-token)) and has the same missing-token failure and
   skip-when-superseded and own-test rules as the sandbox job. It runs only when no
   `deploy-sandbox` entry failed, so one failed sandbox deploy holds every production deploy in
   that run. A failed `test` holds only its own Worker. (Before December 2026 one failed test held
   every deploy in the run; Dependabot's #349 left eleven production Workers behind `main`.)
   **Pending D1 migrations stop an entry before it deploys**
   (`scripts/ci-pending-migrations.mjs`, a read-only check of the database's `d1_migrations`
   table): apply them by hand, then re-run the job. It never applies migrations or changes a write
   switch.
5. **deploy-sandbox-pr / restore-sandbox-pr:** opt-in sandbox deploys from a pull request
   ([below](#deploying-a-pull-request-to-the-sandbox)).
6. **ci-ok:** the single required result. No deploy job is required.

**Deploy by hand from `main`:** when a push didn't deploy a Worker (its run failed, or it skipped
for a newer run that then failed), open Actions > workers > Run workflow on `main` and list the
Worker directories, for example `donation-rollups member-portal`. The run tests those Workers, then
runs `deploy-sandbox` and `deploy-production` for them with the same token, superseded, own-test and
pending-migration rules as a push. A name that isn't in `.github/workers.json` fails the run. From
a terminal: `gh workflow run workers.yml --ref main -f workers="donation-rollups member-portal"`.

## What deploys when

`.github/workers.json` decides: a `production` entry deploys that Worker to production on a merge that touches
it, and a `sandbox` entry deploys it to the sandbox. As of 2026-12-22:

| Worker | Production | Sandbox |
|---|---|---|
| `benevity-import`, `bp-feedback-notify`, `contact-roles`, `donation-rollups`, `dtd-sync`, `eventbrite-sync`, `funraise-sync`, `impact-attribution`, `mailchimp-sync`, `member-map`, `member-portal` and its writer, `monday-backup`, `nearby-search`, `people-reclassification`, `report-digests`, `status-page`, `tracker-list` | **Automatically**, by `deploy-production` | **Automatically**, by `deploy-sandbox` |
| `monday-auth`, `sync-watchdog` | **Automatically**, by `deploy-production` | **By hand**: `pnpm run deploy:sandbox` |
| `svbc-calendars` | **Automatically**, by `deploy-production` | **By hand**: `pnpm run deploy -- --mode sandbox` |
| `email-signature` | Has both entries, but isn't deployed yet: its first deploys failed on the token ([its README](../../email-signature/README.md), "Deploy") | Same |
| `attendance-report` | **By hand**: `pnpm run deploy` (no `production` entry) | **Automatically**, by `deploy-sandbox` |
| `onecause-embeds` | Not deployed (no `production` entry) | **Automatically**, by `deploy-sandbox` |
| `svbc-bike-lanes` | **Automatically**, by its own workflow (`svbc-bike-lanes.yml`) | n/a |
| Not live yet: `dashboard-feed`, `quickbooks-sync`, `sponsor-outreach`, `zoom-phone-sync` | **By hand**: `pnpm run deploy` | **By hand**: `pnpm run deploy:sandbox` |

An entry is held while the Worker's D1 has unapplied migrations.

So merging a pull request deploys what it touched, sandbox first, then production. Before
merging a change that needs a new secret, queue, D1 migration, custom domain or write-switch
change, do that step first (see [Order matters](#order-matters-for-a-few-workers)), or the
production deploy fails or runs code against the old setup. A Worker joins `deploy-production`
when it goes live: add `"production": {}` to its roster entry and the Worker to the production
token.

No Worker uses Cloudflare Workers Builds. `svbc-calendars` and `monday-backup` used it until
December 2026, with `pnpm exec wrangler deploy` and their own `wrangler.jsonc` files. They moved to
`deploy-production`, and both files are deleted. Don't connect a Worker to Workers Builds (the
Worker's Settings → Builds in the Cloudflare dashboard). A branch build runs that branch's code
with the connection's build token, and a Worker with a connection and a `production` entry deploys
twice on each merge.

### The sandbox deploy token

Sandbox and production Workers share one Cloudflare account, so an account-wide *Workers
Scripts: Edit* token could overwrite production. The sandbox token is an **account API token**
(`github-sandbox-deploy`) limited to named Workers instead:

| Policy | Permission | Why |
|---|---|---|
| Workers → Specified Workers | **Individual Workers Editor** on each `svbc-<worker>-sandbox` Worker in the `deploy-sandbox` roster (each entry with `sandbox` in `.github/workers.json`). Add a new Worker here before you give it a `sandbox` entry | Uploads the script. Bindings (D1, KV, queues, services) need no permission of their own. |
| Entire account | **Queues: Write** | `cf deploy` updates queue consumers. There is no per-queue scope, so this reaches production queues too. |
| Zone `bikesiliconvalley.org` | **Workers Routes: Write** | `cf deploy` re-checks the sandbox custom domains. This reaches production routes too. |

Don't start from the dashboard's "Edit Cloudflare Workers" template, which is account-wide. Keep
the secret in the `sandbox` GitHub environment, which is restricted to `main`. Never make it a
repository secret, or code in a pull request could read it.

**What it can still reach, and what watches it.** Queues: Write and Workers Routes Write have no
narrower scope. Routes are granted per zone, and Custom Domains have no per-Worker role
([Cloudflare docs](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains)). So code running in `deploy-sandbox` could repoint a production
hostname at a sandbox Worker, or add a route in front of it, because a route runs before a Custom
Domain on the same hostname ([Cloudflare docs](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/#interaction-with-routes)). Cloudflare has no notification for
route changes, so `sync-watchdog` checks every hour: its `domains:bikesiliconvalley.org` subject
compares every Custom Domain and route on the zone with `sync-watchdog/config/svbc.json` and posts
any difference to the staff channel ([runbook](../runbooks/sync-alerting.md)).

**No required reviewer on `sandbox` (decided 2026-11-27).** The environment runs only on `main`.
A change gets there only through a pull request with `ci-ok` and `checks` green, and the deploy
job installs with `--ignore-scripts`. A misused route alerts within the hour. An approval on
every merge would hold every sandbox deploy for the one maintainer. Revisit if more people can
merge, or if "require a review before merging to main" is declined. `sandbox-pr` is different:
it runs a pull request's own code, so it gets a reviewer (step 3 of
[Deploying a pull request to the sandbox](#deploying-a-pull-request-to-the-sandbox)).

**No required reviewer on `production` either (decided 2026-12-01).** The same reasoning holds:
it runs only on `main`, and an approval on every merge would be the one maintainer approving
their own change. Revisit on the same conditions.

**One maintainer account (decided 2026-12-02).** The second account, `dwk-svbc`, which approved
the maintainer's code-owned PRs, was folded into `davidwkeith`. GitHub never counts an author's
own review, so the `main` ruleset lets org admins bypass its pull-request rules (bypass mode
"pull request" only: a change still needs a pull request and green `ci-ok` and `checks`, and
nobody can push to `main` directly). The maintainer's own changes to code-owned paths merge with
that bypass; a pull request from anyone else still needs the owner's review. Revisit when a
second person can review.

**Repository settings these jobs rely on (as set 2026-12-01).** A change to any of them is a
change to who can deploy, so record it here.

- Every environment (`production`, `sandbox`, `sandbox-pr`, `svbc-bike-lanes`) has "Allow
  administrators to bypass configured protection rules" off. A repository admin can't skip the
  `sandbox-pr` approval or deploy from a branch the environment doesn't allow. `sandbox-pr`'s
  required reviewer is `davidwkeith`, who may approve their own runs.
- The `main` ruleset requires `ci-ok`, `checks` and a code-owner review, with org admins as a
  pull-request-only bypass (see "One maintainer account" above).
- Actions policy (Settings → Actions → General): only actions GitHub owns, plus
  `pnpm/action-setup`, `anthropics/claude-code-action` and `oven-sh/setup-bun` (which the review
  action calls), each pinned to a full commit SHA. A workflow that names any other action, or a
  tag instead of a SHA, doesn't start; add the action to the list first.
- Code scanning is CodeQL's default setup, and private vulnerability reporting is on
  ([SECURITY.md](../../SECURITY.md)).

- **Possibly narrower:** Cloudflare says a deploy needs Workers Routes Write only when it adds,
  changes or removes a route or Custom Domain ([Cloudflare docs](https://developers.cloudflare.com/workers/authorization/workers/#routes-and-custom-domains)). The sandbox domains
  don't change between deploys, so the token may work without that permission. This is untested.
  At the next roll, try it without Routes Write and deploy one Worker with a Custom Domain
  (`member-portal`) by hand. If that works, keep it off and record it here.
- **Longer term:** a separate Cloudflare account, or a separate zone, for the sandbox would keep
  its token away from production queues and routes altogether.

- **Adding a Worker to the roster:** the token can't create a Worker or cover one that doesn't
  exist yet. Deploy the new sandbox Worker by hand once, then add it to the token's Workers policy.
- **Verified:** 15 Workers, `monday-backup` and its Workflow included, deployed with this token on
  2026-11-24. `nearby-search` was added to it later and deployed on 2026-11-26. `dtd-sync` was
  added on 2026-12-16, after its first two `deploy-sandbox` runs failed. A Worker missing from the
  policy fails with Wrangler's "No access to the specified service" on
  `/workers/services/svbc-<worker>-sandbox`; add the Worker to the policy, then merge a change
  to it (a re-run uses the old run's commit).
- **Renewing:** it expires a year after creation (November 2027). Create or roll it in Manage
  account → Account API tokens, then `gh secret set CLOUDFLARE_API_TOKEN --env sandbox`, which
  prompts for the value.
- **Re-running a failed deploy uses that run's commit and workflow**, not the tip of `main`. Runs
  from before the skip check existed don't have it, so re-running one can roll the sandbox back.
  Re-run the newest run that touched the Worker.

### The production deploy token

A second account API token (`github-production-deploy`), built like the sandbox one but for the
production Workers:

| Policy | Permission | Why |
|---|---|---|
| Workers → Specified Workers | **Individual Workers Editor** on each Worker with a `production` entry in `.github/workers.json` (listed below) | Uploads the script. |
| Entire account | **Queues: Write** | `cf deploy` updates queue consumers. |
| Zone `bikesiliconvalley.org` | **Workers Routes: Write** | `cf deploy` re-checks custom domains. |
| Entire account | **D1: Read** | The pending-migrations check reads each database's `d1_migrations` table. Read is enough: D1 refuses writes without Edit ([release notes, 2025-02-04 and 2025-05-02](https://developers.cloudflare.com/d1/platform/release-notes/)). |

Store it as `CLOUDFLARE_API_TOKEN` in a GitHub environment named `production`: Settings →
Environments → `production`, deployment branches limited to `main`
([GitHub docs](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)).
Never make it a repository secret. To make every production deploy wait for a person, add
required reviewers to that environment; the workflow needs no change. Adding a Worker to
`deploy-production` means adding it to this token too. The token's Workers list offers only
Workers that already exist, so for a Worker never deployed, first create a placeholder of the
same name (dashboard: Workers & Pages › Create › Hello World, named as in its `cloudflare.config.ts`),
add it to the token, then merge: the first deploy replaces the placeholder's code and settings.

The token's Workers policy, as of 2026-12-22 (the `worker.name` in each Worker's production mode
of `cloudflare.config.ts`):

`svbc-benevity-import`, `svbc-bp-feedback-notify`,
`svbc-calendars` (added when Workers Builds was retired, December 2026), `svbc-contact-roles`,
`svbc-donation-rollups`, `svbc-dtd-sync` (added for its go-live, December 2026), `svbc-email-signature` (a dashboard placeholder until its first deploy; the sandbox token needs the same placeholder for `svbc-email-signature-sandbox`), `svbc-eventbrite-sync`, `svbc-funraise-sync`,
`svbc-impact-attribution`, `svbc-mailchimp-sync`, `svbc-member-map`, `svbc-member-portal`,
`svbc-member-portal-writer` (`member-portal`'s `writer` mode), `svbc-monday-auth`,
`svbc-monday-backup` (added when Workers Builds was retired, December 2026), `svbc-nearby-search` (CI has
deployed it since 2026-12-14),
`svbc-people-reclassification`, `svbc-report-digests`, `svbc-status-page`,
`svbc-sync-watchdog`, `svbc-tracker-list` (added 2026-12-14).

A Worker missing from the policy fails its `deploy-production` job at the deploy step with
*"A request to the Cloudflare API (/accounts/…/workers/services/svbc-<worker>) failed. No access
to the specified service."* Add it to the token, then re-run that run's failed jobs.

**Verified:** `funraise-sync` deployed to production from `main` on 2026-11-27, migration check
included. `sync-watchdog` and `status-page` failed that day with the error above, because the
token's policy didn't list them yet. After they were added, a re-run of the same run deployed both
on 2026-11-30. A job reads the environment's secret when it starts, so a re-run picks up a
changed token. You don't need a new commit.

## Deploying a pull request to the sandbox

Add the **`deploy-sandbox`** label to a pull request from a branch in this repo. From then on,
each push to the PR deploys its changed sandbox Workers (the same `deploy` list as
`deploy-sandbox`) once `test` passes, as the PR merged with `main` (`refs/pull/N/merge`). Remove
the label, or close the PR without merging, and `restore-sandbox-pr` deploys `main` back to those
Workers. A merged PR needs no restore: its push to `main` deploys it in the usual way.

- **One sandbox per Worker.** A PR deploy replaces main's code there, and two labelled PRs
  touching the same Worker replace each other, last push wins. Tell whoever else is testing in
  the sandbox. A merge to `main` touching that Worker also replaces the PR's code; push to the PR
  again to put it back. Each job's summary says which PR the sandbox is running.
- **Fork PRs never deploy.** The jobs check that the head branch is in this repo, and GitHub
  doesn't give secrets to runs triggered from forks.
- **Code only**, like `deploy-sandbox`: apply a PR's new sandbox D1 migrations, secrets or flags
  by hand first.
- **The config checks run in the job.** A PR deploy doesn't wait for the `checks` workflow, so
  the job runs `check-monday-auth-bindings.mjs`, `check-preview-urls.mjs` and `check-workers-dev.mjs` itself before
  `cf deploy`. A sandbox Worker bound to the production broker, or to the wrong entrypoint,
  fails there. The broker gives a token to any Worker that binds it, so when approving a deploy,
  read the PR's changes to service bindings (`bindings.worker`) in any `cloudflare.config.ts`, and
  to this workflow and those three scripts, which the PR itself supplies.

**Setup.** The token lives in a separate GitHub environment, **`sandbox-pr`**, so `sandbox` stays
restricted to `main`:

1. Create an account API token `github-sandbox-pr-deploy` with the same policies as
   [the sandbox deploy token](#the-sandbox-deploy-token). Keeping it separate means it can be
   rolled without touching main's.
2. Settings → Environments → **New environment** `sandbox-pr`. Under deployment branches and tags,
   choose selected branches and add the rule `refs/pull/*/merge`. GitHub matches the rule against
   the run's `GITHUB_REF`, which is that ref for a pull request
   ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#deployment-branches-and-tags)).
3. Add **required reviewers** to `sandbox-pr`
   ([GitHub docs](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments#required-reviewers)).
   The PR's own `package.json` and `cf` run with the token, and the token reaches production
   queues and routes, so someone should look at the diff before each deploy.
4. Add the token as the environment secret `CLOUDFLARE_API_TOKEN`
   (`gh secret set CLOUDFLARE_API_TOKEN --env sandbox-pr`).
5. Create the `deploy-sandbox` label (Issues → Labels).

Until step 4 is done, a labelled PR's deploy job fails red. Nothing happens without the label.

**Approving a deploy.** A labelled PR's deploy job shows **Waiting**, with a banner
"sandbox-pr require an approval to start deploying changes". On the run page, click **View** in
that banner (or **Review deployments**), tick `sandbox-pr`, then **Approve and deploy**.
Approving the pull request as a code review does *not* release the job. That approval and this
one are separate. `restore-sandbox-pr` waits for approval too. The sandbox keeps running the PR's
code until someone approves the restore. The gate is still worth having on the restore: on a
`closed` event GitHub runs the PR's own copy of `workers.yml`, so the restore job is PR code
too.

- **If the job doesn't wait, the reviewers are missing.** Without required reviewers on
  `sandbox-pr`, the job deploys as soon as `test` passes. That happened on the first test run.
  After changing the environment, label a PR and check that the run shows **Waiting**.
- **A red "There was a problem approving one of the gates" banner** appeared once on approval,
  while the deploy went ahead and succeeded. Trust the job's own status, not the banner.
- **"No access to the specified service"** at the deploy step means the `sandbox-pr` token's
  Workers policy is missing that `svbc-<worker>-sandbox` Worker. Its list must match
  [the sandbox deploy token](#the-sandbox-deploy-token)'s. `svbc-status-page-sandbox` was missing
  at first. Fix the token, then re-run the failed job.
- **Skipped matrix jobs show their raw name**, such as `deploy-sandbox-pr (${{ matrix.worker.dir }}…)`.
  GitHub doesn't expand the name of a job that never ran. This is cosmetic.

**Verified 2026-12-01** with a throwaway PR (#165) that only added a comment to `status-page`:

1. The label started `deploy-sandbox-pr (status-page)`. It waited for approval, then deployed
   `svbc-status-page-sandbox` (version `3ad7b439`).
2. Closing the PR unmerged started `restore-sandbox-pr` for `status-page` only. After approval,
   it deployed `main` back (version `34c7fc44`).

To repeat the test, do the same with any one-line change to a sandbox Worker. Close the PR
unmerged and delete its branch afterwards.

## Deploying a Worker by hand

From an up-to-date `main`:

```sh
git switch main && git pull
cd <worker>
pnpm install --frozen-lockfile
pnpm test && pnpm run typecheck
pnpm exec cf d1 migrations list <database id>                 # any pending migrations? (add --mode sandbox for the sandbox)
pnpm exec cf d1 migrations apply <database id>                # apply them first
node ../scripts/flags.mjs status --env production             # is its write switch what you expect?
pnpm run deploy                                                # or: pnpm run deploy:sandbox
pnpm exec cf observability tail --worker svbc-<worker>         # watch the first requests
```

`cf d1` commands take the database's id, not its name: it is the `id` of the `bindings.d1` entry
in that mode of the Worker's `cloudflare.config.ts`. cf keeps its own login (`pnpm exec cf auth
login`); it doesn't reuse a Wrangler one.

Sandbox first, then production, is the habit. For a Worker in `deploy-production`, a hand
deploy is for first deploys and emergencies; the next merge that touches it deploys `main` over
it. Each Worker's README has a "Deploy" section with
its specific steps (secrets, webhooks, one-time setup). Its chapter here summarizes them.

**From a cloud session whose proxy injects the Cloudflare token** (a Claude Code cloud
environment with a network secret for `api.cloudflare.com`, and `CLOUDFLARE_API_TOKEN` set to a
placeholder), Workers without static assets deploy normally. A Worker with an `assets` block
(such as `member-map`, `svbc-bike-lanes` or `email-signature`) fails with `POST …/workers/assets/upload -> 401 Unauthorized`:
wrangler sent that upload a short-lived upload token in the `Authorization` header, and the proxy
replaced it with the API token. Deploy those from a machine where cf holds the token itself
(seen 2026-11-30 with wrangler; not yet retried with cf). The token is account-owned, so check it with
`/accounts/<account id>/tokens/verify`; `/user/tokens/verify` reports it invalid.

### Order matters for a few Workers

- **`monday-auth` before anything that uses it.** A new consumer's service binding fails to
  deploy if the broker entrypoint doesn't exist.
- **`member-portal`, then `member-portal-writer`.** A Cloudflare queue allows one consumer, so
  the writer can only attach after the portal no longer consumes the change-request queue
  ([`member-portal/DEPLOY.md`](../../member-portal/DEPLOY.md)).
- **Set the write switch before the first deploy** of a Worker that reads it. A missing key
  reads `off`, so a Worker meant to write would silently dry-run.
- **New secrets before code that requires them.** `monday-auth`'s `TOKEN_ENC_KEY` is one
  example: without it, every token read fails.
- **New custom-domain routes** that serve webhooks or feeds need the WAF Super Bot Fight Mode
  skip rule ([chapter 3](03-accounts-and-access.md#cloudflare)).

### Rolling back

Cloudflare keeps previous versions of every Worker:

```sh
pnpm exec cf workers deployments list --worker svbc-<worker>      # the current and earlier versions
pnpm exec cf workers deployments create --worker svbc-<worker> \
  --versions '[{"version_id":"<previous version id>","percentage":100}]'   # back to that version
```

A rollback restores the code and config bindings of that version. It doesn't undo D1
migrations, secrets or KV values. Because migrations are additive, older code normally still
runs. For an urgent stop, the write switch is faster than a rollback
([chapter 7](07-operations.md#the-write-switch)).

## First-time production deploys

The cutover checklist,
[`docs/production-deploy-checklist.md`](../production-deploy-checklist.md), records the
one-time sequence each Worker went through to reach production:

- create D1 and queues;
- set secrets;
- fill `config/svbc.json`;
- set the write switch;
- deploy;
- register webhooks;
- smoke test.

Use it as a template when a built-but-undeployed Worker (for example `sponsor-outreach`) goes live. Its README's "Deploy" or "Operator setup" section has the
specifics.
