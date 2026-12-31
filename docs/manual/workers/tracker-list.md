# tracker-list

[Appendix A](../reference/tracker-list.md) lists this Worker's routes, crons, storage and bindings.

`tracker-list` runs as the Cloudflare Worker `svbc-tracker-list` (sandbox: `svbc-tracker-list-sandbox` on `trackers.sandbox.bikesiliconvalley.org`). **Live** at `bikesiliconvalley.org/privacy/trackers` and `/privacy/trackers.json` (exact-path routes). `.github/workers.json` deploys it to the sandbox and production on merge.

## What it does

It serves a public list of the tracking tags and third-party services bikesiliconvalley.org loads, for the privacy policy to link to. A weekly scan of the site keeps the list current. Known services come from [`config/vendors.json`](../../../tracker-list/config/vendors.json); anything new shows as "Not yet reviewed" until someone adds it there. If it stops, the page shows the last list it had.

## Trigger and data flow

| Trigger | What it does |
|---|---|
| Cron `0 14 * * 2` (Mondays 14:00 UTC, production only; Cloudflare counts 1 as Sunday) | Fetches the pages in [`config/site.json`](../../../tracker-list/config/site.json), then sitemap pages, up to 40; writes KV `REPORTS` key `report:latest` |
| `GET` any path ending `.json` | The list as JSON, with tag IDs |
| `GET` any other path | The list as HTML, inside the Squarespace shell page's `<div id="svbc-tracker-list">`, or a standalone page if that isn't there |

A visit to an empty list, or one older than `staleAfterDays` (10), starts a scan in the background behind a five-minute KV lock; that is how the sandbox (crons off) fills its list. Every request is rate limited first (60 per minute per client). See the [README](../../../tracker-list/README.md).

## Monday boards and columns

None. It never reads or writes Monday.

## Secrets

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `SCAN_TOKEN` | Production only. Lets the weekly scan through the zone's bot rules; the same value is in a WAF skip rule ([README](../../../tracker-list/README.md#the-bot-rules)) | A long random value you make | Change the secret and the rule together |

## Write switch

None. It writes only its own KV namespace, and only reads the public website.

## Failure modes

| What you see | Likely cause | What to do |
|---|---|---|
| Page says "We are checking our pages now" for more than a few minutes | No scan has finished: every page fetch failed, or KV is missing | Check logs for `tracker-list: scan reached no pages`. Check the site is up. |
| The weekly run fails with `weekly scan reached no pages` | The log line before it gives the status codes. `status 403 from cloudflare` means that `SCAN_TOKEN` or its WAF skip rule is missing, or that the two differ | Set both again ([README](../../../tracker-list/README.md#the-bot-rules)) |
| `failedPages` in KV is long | Pages moved, or the zone's bot rules challenge the scanner | Update `config/site.json`, or add a WAF skip rule for the Worker's fetches |
| A service shows under "Not yet reviewed" | A new tag or embed on the site | Find out who added it, then add it to `config/vendors.json` or remove it from the site |
| Standalone page instead of the site's header and footer | The Squarespace shell page is missing or lost its Code Block | Restore `/privacy/trackers-shell` with `<div id="svbc-tracker-list"></div>` |

## Operator scripts

None. Merges deploy the sandbox through CI; `pnpm run deploy:sandbox` still deploys it by hand.

## Changing it

Add or edit vendors in `config/vendors.json` (a `match` entry is a host or host/path-prefix). Add pages in `config/site.json`. The go-live steps, including the Squarespace shell page and the privacy policy link, are in the [README](../../../tracker-list/README.md#going-live).

## Further reading

- [README](../../../tracker-list/README.md)
