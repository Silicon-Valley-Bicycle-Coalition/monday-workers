# tracker-list

A public page that lists the tracking tags and third-party services bikesiliconvalley.org loads,
for the privacy policy to link to. A weekly scan keeps it current, so a tag someone adds in
Squarespace shows up on the list without anyone editing a page.

Status: **live** at `https://bikesiliconvalley.org/privacy/trackers` (and `/privacy/trackers.json`).
`.github/workers.json` deploys it to the sandbox and production on merge.
The Worker answers only those two paths; the rest of the site is untouched.

## How it works

```
weekly cron (prod) / first visit to an empty or stale list (sandbox)
  │  GET each page in config/site.json, then sitemap.xml pages, up to maxPages (40)
  ▼
scan: third-party src/href of script, iframe, img, link; .js URLs and tag IDs in inline scripts
  ▼
KV REPORTS "report:latest"  (only written when at least one page was fetched)
  ▼
GET /privacy/trackers ──► classify against config/vendors.json
                     ──► fetch the Squarespace shell page, put the tables inside
                         <div id="svbc-tracker-list"></div>  (standalone page if it isn't there)
GET /privacy/trackers.json ──► the same list as JSON
```

- **Known vendors** (`config/vendors.json`) show with what they do, where they load, and the
  visitor's opt-out and privacy-policy links. Cloudflare Web Analytics (injected at the edge) and
  Squarespace's own analytics are `alwaysPresent`, because the HTML can't show them. Funraise
  (its loader builds the script URL at run time) and reCAPTCHA (loaded by Squarespace's forms)
  are found by `signals` patterns in the inline scripts.
- Checked against the live site on 2026-12-14 (7 pages, read-only): every third-party host found
  maps to a known vendor, and all four tag IDs (GA4, Google Ads, Meta, Reddit) were picked up.
- **Anything else third-party** shows under "Not yet reviewed" until someone adds it to
  `config/vendors.json`. Squarespace's own CDN hosts are first-party (`config/site.json`).
- Tag IDs (GA4 `G-…`, Google Ads `AW-…`, Meta and Reddit pixel IDs) are in the JSON only, so a new
  pixel on an existing vendor is easy to spot.
- The page is cached at the edge for an hour; the shell page fetch is cached for an hour too. The
  shell is fetched without the visitor's cookies and none of its response headers are passed on.
- Every request is rate limited first (60 per minute per client). Only `GET` and `HEAD`.

## Provisioning

1. ✓ Done 2026-12-14: KV namespaces `tracker-list-reports` and `tracker-list-reports-sandbox`,
   with their ids in `cloudflare.config.ts`.
2. ✓ Done 2026-12-14: deploy the sandbox once by hand from this directory: `pnpm run deploy:sandbox`. It serves on
   `trackers.sandbox.bikesiliconvalley.org`. The first visit shows "We are checking our pages now"
   and starts a scan; reload after a minute.
3. ✓ Done 2026-12-14: add `svbc-tracker-list-sandbox` to the `sandbox` and `sandbox-pr` deploy tokens' Workers policy
   (`docs/manual/06-ci-and-deploy.md`, "The sandbox deploy token"), then give the roster entry a
   `"sandbox": {}`.

No Monday access, no write switch. One production secret, `SCAN_TOKEN`: see the next section.

## The bot rules

A scan that a visit starts goes straight to Squarespace. A scan that the cron starts belongs to no zone,
so it comes in through the zone's front door like any other bot, and the zone answered 403 to every page
(seen 2026-12-20, 9 requests; the 2026-12-28 run also reached no pages). The cron's requests therefore
carry the header `X-SVBC-Tracker-Scan` with the `SCAN_TOKEN` secret, and a WAF rule lets them through.
Redirects are followed by hand so the token goes only to `origin` in `config/site.json`.

Set up once, by the IT volunteer, with one long random value for both:

1. `pnpm exec cf workers secrets update SCAN_TOKEN --worker svbc-tracker-list`
2. A WAF custom rule on the zone, **first** in the list, action **Skip** → *All remaining custom rules*
   and *All Super Bot Fight Mode rules*. The first part matters because another custom rule challenges
   requests to the main site from hosting networks:

   ```text
   (http.host eq "bikesiliconvalley.org" and http.request.method eq "GET"
    and any(http.request.headers["x-svbc-tracker-scan"][*] eq "<SCAN_TOKEN>"))
   ```

Until both exist, the weekly run fails with `weekly scan reached no pages` and logs the status codes. The
page keeps its last list, and a visit after `staleAfterDays` still refreshes it.

## Going live

All of these need a yes from the IT volunteer; none happen on merge.

1. ✓ Done 2026-12-14: every service in `config/vendors.json` has a privacy policy link, each
   checked on the vendor's own site. Mailchimp and Squarespace have no opt-out link: Mailchimp's
   is the unsubscribe link in each email, and Squarespace offers none to site visitors.
2. In Squarespace, add a page at `/privacy/trackers-shell` (unlisted, not in navigation) with a
   Code Block holding `<div id="svbc-tracker-list"></div>`, and the page heading and intro text.
3. ✓ Done 2026-12-14: the production routes `bikesiliconvalley.org/privacy/trackers` and
   `/privacy/trackers.json` are in `cloudflare.config.ts`, and `.github/workers.json` has a `production`
   entry. Exact paths, not `trackers*`, so the shell page at `/privacy/trackers-shell` never reaches
   the Worker. Before that merge, `svbc-tracker-list` had to exist (a dashboard placeholder) and be
   on the `github-production-deploy` token ([06-ci-and-deploy](../docs/manual/06-ci-and-deploy.md#the-production-deploy-token)).
4. Link `/privacy/trackers` from the privacy policy.

## Development

`pnpm test` (Vitest, no Workers pool: KV and fetch are faked), `pnpm run typecheck`,
`pnpm run dev:sandbox`.
