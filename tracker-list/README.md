# tracker-list

A public page that lists the tracking tags and third-party services bikesiliconvalley.org loads,
for the privacy policy to link to. A weekly scan keeps it current, so a tag someone adds in
Squarespace shows up on the list without anyone editing a page.

Status: **sandbox only.** The sandbox Worker had its first hand deploy on 2026-12-14, and
`.github/workers.json` now deploys it to the sandbox on merge ([Provisioning](#provisioning)).
Production has **no route**: nothing here changes the live site until [Going live](#going-live).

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
   with their ids in `wrangler.jsonc`.
2. ✓ Done 2026-12-14: deploy the sandbox once by hand from this directory: `pnpm run deploy:sandbox`. It serves on
   `trackers.sandbox.bikesiliconvalley.org`. The first visit shows "We are checking our pages now"
   and starts a scan; reload after a minute.
3. ✓ Done 2026-12-14: add `svbc-tracker-list-sandbox` to the `sandbox` and `sandbox-pr` deploy tokens' Workers policy
   (`docs/manual/06-ci-and-deploy.md`, "The sandbox deploy token"), then give the roster entry a
   `"sandbox": {}`.

No secrets, no Monday access, no write switch.

## Going live

All of these need a yes from the IT volunteer; none happen on merge.

1. ✓ Done 2026-12-14: every service in `config/vendors.json` has a privacy policy link, each
   checked on the vendor's own site. Mailchimp and Squarespace have no opt-out link: Mailchimp's
   is the unsubscribe link in each email, and Squarespace offers none to site visitors.
2. In Squarespace, add a page at `/privacy/trackers-shell` (unlisted, not in navigation) with a
   Code Block holding `<div id="svbc-tracker-list"></div>`, and the page heading and intro text.
3. Add the route `bikesiliconvalley.org/privacy/trackers*` (zone `bikesiliconvalley.org`) to the
   top level of `wrangler.jsonc` (its production KV id is already there), and add a `production` entry to
   `.github/workers.json`. The Worker answers only that path; the rest of the site is untouched.
4. Link `/privacy/trackers` from the privacy policy.

## Development

`pnpm test` (Vitest, no Workers pool: KV and fetch are faked), `pnpm run typecheck`,
`pnpm run dev:sandbox`.
