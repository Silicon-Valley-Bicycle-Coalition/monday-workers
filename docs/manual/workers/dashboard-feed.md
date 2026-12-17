# dashboard-feed

[Appendix A](../reference/dashboard-feed.md) lists this Worker's routes, crons, storage and bindings.

`dashboard-feed` runs as the Cloudflare Worker `svbc-dashboard-feed` on `dashboard-feed.bikesiliconvalley.org` (sandbox: `svbc-dashboard-feed-sandbox` on `dashboard-feed.sandbox.bikesiliconvalley.org`). It reaches Monday through the `monday-auth` broker's `ReadOnlyToken` entrypoint (the Read-only app) and never writes to Monday. **Built, not deployed:** `.github/workers.json` lists it for tests only until its KV namespaces exist.

## What it does

It totals giving, event and member-email numbers by month, as counts and sums only, and serves them as one CSV. A Google Sheet pulls the CSV every morning, and the staff Data Studio dashboard ("SVBC Staff Dashboard", page Programs & Giving) reads the Sheet. If it stops, the dashboard shows the last numbers the Sheet pulled; nothing else depends on it.

## Trigger and data flow

| Trigger | What it does |
|---|---|
| Cron `30 13 * * *` (daily 13:30 UTC, production only) | Reads the four boards below, builds the CSV, writes it whole to KV `FEED` key `monthly.csv` |
| `GET /v1/monthly.csv` with `Authorization: Bearer <FEED_TOKEN>` | Serves the CSV, `X-Generated-At` header, `Cache-Control: private, no-store`. 401 without the token, 503 before the first run. |
| `GET /health` | `{ ok, generatedAt }`, no data, no token |

Every request is rate limited first (30 per minute per client). The zone's Super Bot Fight Mode challenges non-browser clients such as Apps Script, so `GET /v1/monthly.csv` and `GET /health` on both hostnames must be in the WAF skip rule ([chapter 3](../03-accounts-and-access.md#cloudflare); clause in the [README](../../../dashboard-feed/README.md#provisioning)). A run reads every board before it writes, so a failed run leaves yesterday's CSV in place. The Sheet's Apps Script ([`apps-script/Code.gs`](../../../dashboard-feed/apps-script/Code.gs)) pulls at 08:00 Pacific into its `feed` tab and keeps its last good data if a pull fails.

## Monday boards and columns

Board and column ids live in [`config/svbc.json`](../../../dashboard-feed/config/svbc.json) (production) and [`config/sandbox.json`](../../../dashboard-feed/config/sandbox.json), by column id. Read only.

| Board | Columns read | Filled by |
|---|---|---|
| Donations | Donor (relation ids only), Amount, Date, Status, Funding Stream | `funraise-sync`, `eventbrite-sync`, staff, `donation-rollups` (Funding Stream) |
| Events | Date, Program | `eventbrite-sync` |
| Event Registrations | Attendance, Event (relation) | `eventbrite-sync` |
| Member Email Results | Stage, Month, Sent, Bounced, Spam, Unsubscribed, Renewed, Gave, Gift total, Registered | `mailchimp-sync` |

Only `Received` gifts count. Dollar cells are suppressed so the all-staff dashboard can't be read back to one gift: fewer than `minCellGifts` (3) gifts, one gift over `dominantShare` (80%) of the total, plus complementary blanking ([README "Privacy"](../../../dashboard-feed/README.md#privacy)).

## Secrets

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `FEED_TOKEN` | Bearer token the Google Sheet sends. Unset refuses every request. | You (`openssl rand -base64 32`), `cf workers secrets update FEED_TOKEN --worker svbc-dashboard-feed` per environment | If it leaks or a maintainer leaves: put a new one, then update the Sheet's `FEED_TOKEN` Script Property |

The Worker has no Monday token; access comes from the `MONDAY_AUTH` service binding.

## Write switch

No write switch. The Worker never writes to Monday. Its only write is its own KV key.

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| Sheet's Apps Script emails "dashboard-feed answered HTTP 403" | Super Bot Fight Mode challenged Apps Script: the route isn't in the WAF skip rule | Add the clause ([README](../../../dashboard-feed/README.md#provisioning), step 5) |
| Sheet's Apps Script emails "dashboard-feed answered HTTP 401" | `FEED_TOKEN` rotated or unset, or the Script Property is wrong | Set the same value in both places |
| "HTTP 503" | No run has completed in this environment yet | Wait for the 13:30 UTC cron, or run it locally (README "Provisioning") |
| `generatedAt` on `/health` is more than a day old, `dashboard-feed: refresh failed: <error name>` in logs | Monday read failed (auth, outage, board missing) or the run hit its CPU limit | Read the error name. For Monday auth errors, see the `monday-auth` chapter. The next cron retries. |
| A stream or program shows under a new name | Someone renamed a Funding Stream, Program or stage label in Monday | Expected: the CSV is long format, so new labels need no change. Data Studio filters on the old label need updating. |
| Dollar cells blank for a month | Suppression (few gifts or one dominant gift) | Expected. Counts still show. |

## Operator scripts

| Script | When | Command |
|---|---|---|
| First run in a new environment | After provisioning | `cd dashboard-feed && pnpm run dev:sandbox`, then open `http://localhost:8787/__scheduled` (needs a sandbox-readable `MONDAY_API_TOKEN` in `.dev.vars`) |
| Google Sheet `setup` | Once, after pasting `apps-script/Code.gs` | Run `setup` in the Apps Script editor |

## Changing it

- Key files: `src/index.ts` (routes, cron), `src/aggregate.ts` (the totals, suppression and CSV), `src/monday/client.ts` (reads; drops relation text), `src/config.ts`.
- `src/monday/graphql.ts` is a byte-identical copy of the canonical transport. See [Development](../05-development.md).
- Tests: `pnpm test` (includes a suppression property test over 2,000 generated months), `pnpm run typecheck`.
- Deploy: once `.github/workers.json` has its `sandbox` and `production` entries, CI deploys on merges that touch `dashboard-feed/` ([chapter 6](../06-ci-and-deploy.md#what-deploys-when)). By hand: `pnpm run deploy:sandbox`, `pnpm run deploy`.
- Privacy: everything in the CSV is effectively all-staff. Keep it to counts and sums, keep the suppression, and log counts and error names only.

## Further reading

- [`dashboard-feed/README.md`](../../../dashboard-feed/README.md), especially [Privacy](../../../dashboard-feed/README.md#privacy) and [Provisioning](../../../dashboard-feed/README.md#provisioning)
- [`mailchimp-sync`](mailchimp-sync.md) (Member Email Results), [`eventbrite-sync`](eventbrite-sync.md), [`donation-rollups`](donation-rollups.md) (Funding Stream)
