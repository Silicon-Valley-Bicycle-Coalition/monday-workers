# Accounts and access

This chapter lists every account the system depends on: what it's used for, the role that
administers it, and where its credentials go. Who holds each role, and where each secret value
is stored, is in the **private appendix** ([chapter 0](00-about.md#whats-public-and-what-isnt)).

## Principles

- **Least privilege, by design.** Workers never use a person's credentials. Monday access goes
  through the broker's OAuth apps ([chapter 2](02-architecture.md#monday-access-the-token-broker)).
  Other vendors' keys are issued to SVBC's account and stored only as Cloudflare Worker secrets.
- **Secrets belong in two places only:** as Cloudflare Worker secrets (`pnpm exec cf workers secrets update`),
  and in the IT keychain, a locked macOS keychain held by the IT owner and copied to a backup
  holder ([below](#where-secret-values-live-the-it-keychain)). Operators also keep their own personal
  tokens for running scripts on their laptop: on a Mac in a locked keychain of their own
  (`scripts/keychain-env.mjs`, [chapter 5](05-development.md#secrets-on-your-laptop)), elsewhere in
  gitignored `.env` files at the repo root (`.env` for dev, `.env.sandbox`, `.env.production`). Never commit a secret, paste one into an
  issue or chat, or log one.
- **Production and sandbox have separate credentials** for every service that has a sandbox. No
  secret is shared between environments.
- **Rotate on departure.** When someone with admin access leaves:
  - remove them from each console below;
  - rotate any secret they could have read, which includes every webhook secret if they could
    read Worker logs;
  - re-check Cloudflare's member list.

## Cloudflare

| What | Detail |
|---|---|
| Account | "SVBC Account", id `f323cb191edeb5d30acc4d289427a010` (public in every `cloudflare.config.ts`) |
| Plan | Workers Paid; the zone is on Business through Project Galileo |
| Zone | `bikesiliconvalley.org`: Worker custom domains, Email sending, Access, WAF |
| `workers.dev` subdomain | `svbc-account.workers.dev`. Off for every Worker since December 2026: each answers only on its `bikesiliconvalley.org` Custom Domain ([#379](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/379)) |
| Admin role | **Cloudflare Super Administrator**. As of this writing every member holds this role, and there are no read-only members. |
| Used by | Every Worker; `scripts/flags.mjs`; deploys |

Things to know:

- **Log access equals webhook-secret access** (secrets are in URLs, see
  [chapter 2](02-architecture.md#webhook-secrets-in-the-url)). Don't add a member with Workers
  observability or Log Share access unless they could rotate secrets anyway. Never mint an API
  token with those permissions for a third party.
- **Your own access from a terminal:** run `pnpm exec cf auth login`, which opens a browser to sign
  in, then `pnpm exec cf auth whoami`. cf stores an OAuth token in your user profile. It keeps its
  own login and doesn't reuse a Wrangler one.
- **API tokens in use:**
  - `sync-watchdog` holds a `CLOUDFLARE_API_TOKEN` to read queue backlogs, cron history and the
    zone's Custom Domains and routes. It is an account token with only Account Analytics Read,
    Queues Read and Workers Scripts Read, plus Workers Routes Read on `bikesiliconvalley.org`.
  - The GitHub `production` environment holds the `CLOUDFLARE_API_TOKEN` the `deploy-production`
    job uses: an account token named `github-production-deploy`. It can edit only the production
    Workers it lists, `svbc-calendars` and `svbc-monday-backup` among them. Its permissions are in
    [chapter 6](06-ci-and-deploy.md#the-production-deploy-token).
  - No Worker uses Workers Builds since December 2026. Its build token, "svbc-events-widgets build
    token", is no longer needed and can be deleted.
  - The GitHub `sandbox` environment holds the `CLOUDFLARE_API_TOKEN` the `deploy-sandbox` job
    uses: an account token named `github-sandbox-deploy`, set 2026-11-24 with a one-year
    expiration. It can edit only the sandbox Workers it lists. Its permissions, and how to add
    a Worker or renew it, are in [chapter 6](06-ci-and-deploy.md#the-sandbox-deploy-token).
  - The GitHub `svbc-bike-lanes` environment holds its own `CLOUDFLARE_API_TOKEN` for the bike
    lanes site's weekly production deploy: Workers Editor scoped to that Worker and
    Workers Routes: Write on the zone (see [its chapter](workers/svbc-bike-lanes.md)).
- **Cloudflare Access** protects the staff-only Workers (`member-map`, `nearby-search`, `status-page`,
  `attendance-report`, `svbc-bike-lanes`, and `email-signature` when it is deployed). Each has an Access application
  in Zero Trust → Access → Applications, allowing SVBC staff email addresses. All but `svbc-bike-lanes`
  also verify the Access JWT themselves (the `access` block in their config); `svbc-bike-lanes` is static files with no
  script, so Access is its only gate.
- **WAF / Super Bot Fight Mode.** The zone challenges non-browser clients. Calendar apps polling
  `.ics` feeds and vendors posting webhooks to a custom domain would be blocked, so a WAF custom
  rule ("Skip SBFM for feeds, calendar Worker routes, the portal webhook and one-click
  unsubscribe") skips SBFM for those paths. **Any new custom-domain route that serves non-browser
  clients must be added to that rule** (see [`svbc-calendars/README.md`](../../svbc-calendars/README.md),
  Deploy step 7). `dashboard-feed`'s CSV route needs it before the Google Sheet can pull
  ([its chapter](workers/dashboard-feed.md#trigger-and-data-flow)). The rule also covers the
  `*.workers.bikesiliconvalley.org` hosts that receive webhooks.
- **Tracker scan skip rule** (needed since December 2026): lets `tracker-list`'s weekly scan read the main site. It
  must be first in the list and must match the Worker's `SCAN_TOKEN` secret
  ([`tracker-list/README.md`](../../tracker-list/README.md#the-bot-rules)).
- **Other WAF custom rules on the zone:** one blocks requests Cloudflare's WAF scores as attacks
  (since 2026-09-25); one, added 2026-12-08, challenges requests to the main site
  (`bikesiliconvalley.org`, `www.`) from hosting and cloud networks (a list of ASNs), to keep bot
  traffic out of Google Analytics. It names only the main site's hosts and lets verified bots,
  the Squarespace RSS/iCal feeds, `robots.txt` and `sitemap.xml` through, so no Worker route is
  affected. Its owner and reasons are in the Box "Google Analytics Protocol", section 10.
- **Billing alert:** Manage account → Notifications → "Billing Budget Alert", $10 a month.
- **Email sending** (`bindings.sendEmail`) from `member-portal`, `bp-feedback-notify`,
  `report-digests`, `mailchimp-sync` and `dtd-sync` uses Cloudflare Email Routing on the zone. Sandbox bindings may send only to
  `sandbox@bikesiliconvalley.org` (`allowedDestinationAddresses` in the sandbox mode of `cloudflare.config.ts`).

## GitHub

| What | Detail |
|---|---|
| Repository | `github.com/Silicon-Valley-Bicycle-Coalition/monday-workers` (public, MIT) |
| Private repo | `Silicon-Valley-Bicycle-Coalition/monday-migration` (migration plan, private appendix) |
| Admin role | **GitHub organization owner** |
| Branch protection | A ruleset on `main` requires a pull request and the `ci-ok` and `checks` status checks, and forbids force-pushes |
| Actions secrets | `production` and `sandbox` environments (both restricted to `main`): each its own `CLOUDFLARE_API_TOKEN`. `sandbox-pr` environment: the token for pull request deploys ([chapter 6](06-ci-and-deploy.md#deploying-a-pull-request-to-the-sandbox)). `svbc-bike-lanes` environment: its own `CLOUDFLARE_API_TOKEN` |
| History | GitLab (`gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers`) is the read-only record before 2026-11-17. `GL#NN` in files means a GitLab issue. |

## Monday.com

| What | Detail |
|---|---|
| Account | `bikesiliconvalley.monday.com`, account id `26331880`, Pro plan |
| Workspaces | Production: Donors & Contacts (`18201685`) and others. Sandbox: CRM Sandbox v4 (`18210301`). |
| Admin role | **Monday account admin** |
| Integration users | **SVBC Integration** (production, user `120827741`, CRM and Work Management seats). **SVBC Sandbox Integration** (sandbox, user `124303047`, `sandbox-integration@`, signs in with SSO). It replaced the old **Sandbox Integration**, a plus-alias login that SSO blocks ([runbook](../runbooks/sandbox-integration-sso.md)). |
| OAuth apps | Developer Center, owned by an admin: `SVBC Portal`, `SVBC Staff Sync`, `SVBC Read-only`, and the same three with a `(sandbox)` suffix |
| Used by | Every Worker through `monday-auth`; operator scripts with the operator's own token |

Rules:

- **Never create or use a personal API token for an integration user.** It would be unscoped and
  never expire. Operator scripts use the operator's own personal admin token, as
  `MONDAY_API_TOKEN` from the keychain (`scripts/keychain-env.mjs`; `.env` files are gone since
  2026-12-01). Until 2026-12-01 the operator's `production` token was the **SVBC Integration**
  user's personal token (an account admin), and `migration` and `sandbox` held the **Sandbox
  Integration** user's. On 2026-12-01 the SVBC Integration token was regenerated (the old one now
  gets "Not authenticated"), and all four keychain environments were switched to the operator's own
  token. To check whose token an environment holds, run a `{ me { id name } }` query through
  `node scripts/keychain-env.mjs run --env <name> -- …`; it prints the user, never the token.
- **Integration users' email.** Monday emails a user each time they're subscribed to a board.
  Turn off email notifications in the integration user's profile, or filter that subject in its
  mailbox.
- **Board privacy.** Make donor boards **private**. Subscribe SVBC Integration only to the
  private boards its Workers need. Subscribe SVBC Sandbox Integration to no production board.
- **Signing secrets.** Each app has a Signing Secret (Developer Center → app → Basic
  Information). It is different from the OAuth client secret. `donation-rollups`,
  `people-reclassification`, `mailchimp-sync`, `benevity-import`, `dtd-sync` and `quickbooks-sync` hold the
  Staff sync app's as `MONDAY_SIGNING_SECRET`.
- Setup, consent and re-consent: [`monday-auth/SETUP.md`](../../monday-auth/SETUP.md).

## Vendor accounts

| Service | Used by | Credentials (Worker secret names) | Issued where | Sandbox |
|---|---|---|---|---|
| Funraise | `funraise-sync` | `FUNRAISE_WEBHOOK_SECRET` (our URL secret), `FUNRAISE_API_KEY` | Funraise: profile icon → Settings → Webhooks (signing secret under the ⋯ menu); API keys under Settings → API keys | Funraise allows one webhook per account. It points at production, so the sandbox Worker gets no live deliveries; replay by hand |
| Eventbrite | `eventbrite-sync`, `svbc-calendars` | `EVENTBRITE_PRIVATE_TOKEN`, `EVENTBRITE_WEBHOOK_SECRET` (URL secret); `svbc-calendars`: `EVENTBRITE_TOKEN` | Eventbrite → Account settings → Developer links → API keys | Same organization, separate webhook |
| Mailchimp | `mailchimp-sync` | `MAILCHIMP_API_KEY`, `MAILCHIMP_WEBHOOK_SECRET`, `MONDAY_WEBHOOK_SECRET` | Mailchimp → Profile → Extras → API keys | Separate "SVBC Sandbox" audience; the sandbox key may write only there |
| Double the Donation | `dtd-sync` | None for DTD: no API and nothing sent; staff carry one export file by hand (DTD's API needs a paid upgrade, declined 2026-12-01). `MONDAY_SIGNING_SECRET` for the upload webhook | The Staff sync app's Signing Secret, from its page in Monday's developer center | None: nothing is sent to DTD from either environment |
| Zoom | `zoom-phone-sync` (not deployed) | `ZOOM_WEBHOOK_SECRET` (the S2S app's webhook secret token) | Zoom App Marketplace → Develop → the Server-to-Server OAuth app → Feature → Event Subscriptions | Its own S2S app on the same Zoom account, limited to one test line by `zoom.includeUsers` |
| Benevity | `benevity-import` | `BENEVITY_WEBHOOK_SECRET` (URL secret for the Monday webhook) | No API. Staff download the report from the Benevity Causes portal and upload it to Monday. | n/a |
| Google Workspace | `monday-backup` | `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY`, `BACKUP_ENCRYPTION_KEY` | Google Cloud console → IAM → Service accounts → Keys. The account is a **Contributor** member of the backup Shared Drive. | Its own Shared Drive |
| Google Sheets (Apps Script) | `dashboard-feed` (the Sheet pulls; the Worker calls nothing) | `FEED_TOKEN`, the same value as the Worker secret, in the Sheet's Apps Script **Script Properties** | You generate it (`openssl rand -base64 32`); keep it in the IT keychain | The sandbox Worker has its own `FEED_TOKEN`; no Sheet pulls it |
| Slack | `monday-auth`, `monday-backup`, `mailchimp-sync`, `svbc-calendars`, `sync-watchdog`; Workers Issues | `SLACK_WEBHOOK_URL` (an incoming webhook into the private staff channel) | api.slack.com/apps → the app → Incoming Webhooks (app collaborators only). Which app owns each URL is recorded in the private appendix | Mostly unset; sandbox Workers don't alert |
| Intuit QuickBooks | `quickbooks-sync` (postponed) | `QB_CLIENT_ID`, `QB_CLIENT_SECRET`, `QB_WEBHOOK_VERIFIER_TOKEN`, `QB_TOKEN_ENCRYPTION_KEY` | Intuit Developer portal | Intuit sandbox company |
| Box | `benevity-import` (Benevity drop-off folder) | `BOX_CLIENT_ID`, `BOX_CLIENT_SECRET`, `BOX_ENTERPRISE_ID`, `BOX_WEBHOOK_PRIMARY_KEY`, `BOX_WEBHOOK_SECONDARY_KEY` | Box developer console → the app (its README, "Box drop-off") | See its chapter |

Each Worker chapter lists its own secrets, including internal ones such as `START_KEY`,
`TOKEN_ENC_KEY`, `CUSTODIAN_SECRET`, `DIGESTS_SECRET` and `RECLASSIFY_SECRET`. Operators
generate those (`openssl rand -hex 32`) and no vendor issues them.

## Where secret values live: the IT keychain

Every shared IT secret has one home: the **IT keychain**, a locked macOS keychain managed with
`scripts/keychain-env.mjs` ([chapter 5](05-development.md#secrets-on-your-laptop) explains the
script and why the keychain stays locked). The IT owner holds it, and the backup holder keeps a
copy, so no secret depends on one person's laptop. The private appendix names both people. Staff keep
their own logins in Google Passwords, but Google Passwords can't share an item with anyone else,
so it is not the place for anything here. The shared Box note, Box files, email and chat are never
the place either. (Staff on Google Passwords: Tech Sync, 2026-11-20. The IT keychain for shared IT
secrets: chosen 2026-12-02, replacing the Secret Manager plan, which was never set up.)

What goes in it, in the environments `it-production` and `it-sandbox` (one per Worker
environment; account logins go in `it-production`):

- every Worker secret: webhook and operator secrets, vendor API keys, Slack webhook URLs,
  `START_KEY`, `TOKEN_ENC_KEY`, `BACKUP_ENCRYPTION_KEY`;
- the Monday OAuth apps' client secrets and Signing Secrets;
- the Google service account key and `sync-watchdog`'s Cloudflare token;
- the logins that only one account can use: the SVBC Integration and SVBC Sandbox Integration Monday
  users, and the Zoom accounts. Store the password and the second factor's recovery codes.

Keep these apart from your own tokens, which stay in `production`, `sandbox` and `dev`.

Shared mailboxes (admin@, acctpay@, membership@) don't need a shared password at all: give
people [delegated access](https://support.google.com/mail/answer/138350) or make the address a
[Collaborative Inbox](https://support.google.com/a/answer/167430), so each person signs in as
themselves.

**Naming:** the Worker's directory in upper case with underscores, then its secret name, e.g.
`MONDAY_AUTH_START_KEY` or `FUNRAISE_SYNC_FUNRAISE_API_KEY`. Account logins use the account,
e.g. `MONDAY_INTEGRATION_PASSWORD`. Keep the old key id beside each retired
`BACKUP_ENCRYPTION_KEY` as `MONDAY_BACKUP_BACKUP_ENCRYPTION_KEY_<key id>`.

```sh
# Add or change a value (opens $EDITOR on a temporary copy; generate with openssl rand -hex 32)
node scripts/keychain-env.mjs edit --env it-sandbox

# Copy a value into its Worker without it touching your screen or shell history
cd monday-auth
node ../scripts/keychain-env.mjs run --env it-sandbox -- \
  sh -c 'printf %s "$MONDAY_AUTH_START_KEY" | pnpm exec cf workers secrets update START_KEY --worker svbc-monday-auth-sandbox'

node scripts/keychain-env.mjs names --env it-production   # names only, never values
```

**The backup holder's copy.** The keychain is one file,
`~/Library/Keychains/svbc-monday-workers.keychain-db`, encrypted with the keychain's password.
After every change to an `it-*` environment, the owner copies that file to the same path on the
backup holder's Mac (AirDrop or a USB drive, never email or a shared folder) and tells them the
password in person the first time. The copy carries the owner's own environments too; the backup
holder deletes those from it:

```sh
for env in production sandbox dev; do
  security delete-generic-password -s svbc-monday-workers-env -a "$env" \
    ~/Library/Keychains/svbc-monday-workers.keychain-db
done
```

That overwrites the backup holder's own keychain, so a backup holder with personal tokens of
their own re-imports them afterwards (or keeps them in `.env` files). Record the date of the last
copy in the private appendix.

The IT keychain sits on Macs, outside Google and Cloudflare, so it is also the off-provider copy
`BACKUP_ENCRYPTION_KEY` needs ([monday-backup](workers/monday-backup.md)): the backup Shared Drive
is Google, and one account problem must not take the snapshots and their key together. Keep every
old key as long as its snapshots are kept.

Forks: substitute your own secret store; what matters is one shared place, a second holder, and
the backup key kept away from the backup's own provider.

## Google Cloud: tools and AI agents

From January 1, 2027, Google's [Service Specific Terms](https://cloud.google.com/terms/service-terms)
(General Service Terms, section 17, "Google Cloud Platform Access Tools") limit what tools may do
with what they learn from Google Cloud. Continuing to use Google Cloud accepts them. What follows is
IT's reading (2026-11-24), not legal advice; the terms themselves decide.

**What counts.** An *access tool* is any software that gets data from Google Cloud through an API,
the `gcloud` command line, an MCP server or a connector. That covers scripts as well as AI agents.
*Google Technical Information* is what such a tool learns about the services: IAM, architecture,
costs, tool schemas, and summaries or findings about them. SVBC's own data (Customer Data) is not
included.

**The terms don't allow:**

- storing Google Technical Information for more than 30 days, or keeping it after the tool is
  disconnected or its access revoked;
- using it for anything but the active task you authorized;
- scraping or systematically probing beyond what that task needs;
- using it to train, fine-tune, evaluate or distill a model, or to build a service similar to
  Google's.

Google may restrict a tool or suspend access if it reasonably believes one of these happened. It
takes no responsibility for what a third-party tool does, including training on SVBC's data,
leaking it, or exposing credentials.

**SVBC's rules:**

1. Run `gcloud` yourself. Don't have an AI agent run it, or connect an agent to a Google Cloud MCP
   server, unless IT has agreed to it for a specific task.
2. Never let an agent read, create or copy a secret value. Whatever it sees can stay in its
   transcript.
3. If an agent did query Google Cloud, delete its transcript, notes and memory of the results
   within 30 days, and at once when you disconnect it. Check that they are gone; don't assume the
   tool expires them.
4. Don't paste Google Cloud output (IAM policies, architecture, costs) into tickets, chat, agent
   memory or this manual.
5. Before connecting a new tool to Google Cloud, give it the least access that works, and know who
   will remove it.

No Worker needs a change. `monday-backup` (Drive) and `salesforce-import` (Maps) handle SVBC's own
data, and Drive and Maps appear to be covered by their own terms.

## Listing and rotating secrets

```sh
cd funraise-sync
pnpm exec cf workers secrets list --worker svbc-funraise-sync            # production names (never values)
pnpm exec cf workers secrets list --worker svbc-funraise-sync-sandbox    # sandbox names
pnpm exec cf workers secrets update FUNRAISE_API_KEY --worker svbc-funraise-sync  # takes the new value; takes effect on the next request
```

**No `MONDAY_API_TOKEN` should be set on any Worker.** Several Workers' code still falls back to
that secret when their `MONDAY_AUTH` binding is missing. The leftover copies from before the
broker were deleted on 2026-11-19, along with an unused `FUNRAISE_WEBHOOK_SECRET` on production
`report-digests`. If `pnpm exec cf workers secrets list --worker <worker name>` ever shows `MONDAY_API_TOKEN` again:

1. Confirm the deployed version has its `MONDAY_AUTH` binding (`pnpm exec cf workers deployments list --worker <worker name>`,
   then `pnpm exec cf workers versions get <id> --worker <worker name>`).
2. Delete the secret with `pnpm exec cf workers secrets delete MONDAY_API_TOKEN --worker <worker name>`
   (the `-sandbox` name for the sandbox).

Secret listings can lag a minute or two after a change. Check the deployed version's bindings
rather than trusting a single listing.

To rotate a secret, change it at the issuer first if the issuer holds it. Then put the new value
in the [IT keychain](#where-secret-values-live-the-it-keychain), then copy it into the Worker, then give the backup holder a fresh copy. For URL secrets, also update the URL at the
sender. A secret change applies immediately and needs no deploy.

## Quick access checklist for a new IT person

1. IT keychain, if you are the owner or backup holder: a copy of it and its password from the
   current owner ([above](#where-secret-values-live-the-it-keychain)), then `node scripts/keychain-env.mjs names --env it-production`.
2. Cloudflare: invited as a member of SVBC Account. Run `pnpm exec cf auth login`, then
   `pnpm exec cf auth whoami`.
3. GitHub: a member of the `Silicon-Valley-Bicycle-Coalition` organization with write access to
   both repos.
4. Monday: an admin seat for yourself and a personal API token in your own keychain environments
   `production` and `sandbox` ([chapter 5](05-development.md#secrets-on-your-laptop)). Never use the integration users' tokens.
5. Slack: a member of the private staff alert channel.
6. Google: Manager on the backup Shared Drive, to restore from backups.
7. Vendor consoles (Funraise, Eventbrite, Mailchimp, DTD): admin logins as listed in the private
   appendix.
