# Site trackers page: a public list of what Google Tag Manager loads

Date: 2026-12-02. Worker: `site-trackers` (new). Status: design, awaiting approval.

## Why

The privacy policy draft (`docs/reviews/2026-12-01-privacy-policy-draft.md`) names the advertising
tools on bikesiliconvalley.org: the Google Ads conversion tag, the Meta Pixel and the Reddit pixel.
The 12-01 version said there were none, and that went unnoticed because nothing compares the policy
with the site. Alejandro now wants to manage the site's tags in Google Tag Manager (GTM), which
lets anyone with publish access add a tracker without touching Squarespace's code or telling
anyone. A policy that lists vendors goes stale the first time that happens.

GTM has no public report of a container's tags, and its `gtm.js` is minified code. The Tag Manager
API can read the published container, so a Worker can publish the list itself and flag the
changes the policy needs.

## Goals

- A public page, linked from the privacy policy, listing every tag in the **live** GTM container
  version: vendor, what it's for, the category (analytics, advertising, email, site function),
  and whether "Your Privacy Choices" turns it off. Plain language, no GTM jargon.
- The page reflects a newly published container within a week, with no staff step (weekly run,
  decided 2026-12-02).
- A Slack alert, through `sync-watchdog`, when the live container holds:
  - a tag the vendor map doesn't know (a new tracker the policy may not cover), or
  - an advertising tag that the opt-out doesn't block.
- The privacy policy names categories and current vendors and links here for the full list, so it
  needs editing only when a new *kind* of tracking arrives.

## Non-goals

- No consent banner or consent-management platform. The opt-out stays the existing "Your Privacy
  Choices" footer script (2026-11-19), which sets the first-party cookie `svbc_ads_optout=1`.
- No editing of the GTM container. The Worker only reads.
- No running of the site's JavaScript. The scan below reads the HTML Squarespace serves, which is
  where Code Injection and Squarespace's built-in integrations appear; it can't see what a script
  loads later, and it can't see inside the Funraise donation iframe.
- No Monday access, so no write switch, no `MONDAY_AUTH` binding and no sandbox environment. Like
  `svbc-calendars`, it is outside the migration conventions.

## Anti-goals

- A page that shows a tracker as "turned off by your privacy choices" when it isn't.
- A scan that reports "nothing outside GTM" because it was served a bot challenge, an error or an
  empty page instead of the site.
- A page that goes blank or stale without anyone noticing. A failed API read serves the last good
  list, marked with its date, and `sync-watchdog` alerts.
- Publishing GTM internals that help nobody: tag names staff typed, trigger logic, the account id.
  Pixel and measurement ids are already public in the page source and may appear.

## Prerequisite (staff, before build matters)

1. Alejandro moves the existing tags into one GTM container and removes the hard-coded snippets
   from Squarespace Code Injection in the same change (otherwise every event counts twice):
   GA4 `G-2LL402KZR6` with the funnel events, Google Ads `AW-643356592`, Meta `1083265620371606`,
   and the Reddit pixel. No GTM `<noscript>` snippet.
2. Each advertising tag gets the opt-out blocking trigger: a trigger on a 1st-party cookie
   variable for `svbc_ads_optout` equals `1`, used as the tag's exception. Google tags also get
   Consent Mode settings that need `ad_storage`.
3. David creates a Google Cloud service account with no project roles and adds its email to the
   GTM account as a user with **Read** permission on the container. The JSON key becomes the
   Worker's secret. (Agents don't run `gcloud`; this is a console step.)
4. David extends the zone's Super Bot Fight Mode skip rule (the one for feeds and webhooks) so a
   request carrying the header `X-SVBC-Tracker-Scan` with the `SCAN_TOKEN` value skips the bot
   challenge. Without it the scan gets the "Just a moment…" page on every fetch.

Until step 1 is done, the scan reports the hard-coded tags as `tag_outside_gtm`, which is also
how staff can see that the move is finished.

## Design

### Shape

A small Hono Worker on a custom domain, `trackers.bikesiliconvalley.org`, with a **weekly cron**
(`0 15 * * 1`, Monday 07:00 Pacific standard time, so a problem lands at the start of the work
week).

| Route | Returns |
|---|---|
| `GET /` | The HTML page |
| `GET /trackers.json` | The same data as JSON, plus `problems[]` for `sync-watchdog` |
| `POST /refresh` | Rebuilds the snapshot now (bearer `REFRESH_TOKEN`) |

The cron reads the live container, builds the snapshot and writes it to KV (`TRACKERS` namespace,
one key). Requests only read KV, so a visit never calls Google. If the weekly read fails, the
previous snapshot stays in KV and the cron writes a `stale: true` marker with the failure time;
the page keeps showing the last good list with its date. To rebuild at once after a planned GTM
publish, an operator calls `POST /refresh` with the `REFRESH_TOKEN` secret as a bearer token
(constant-time compare; any other request to it gets 404), which runs the same code as the cron.

The trade-off of weekly: a tracker published on a Tuesday is live, unlisted and unflagged for up
to six days. Accepted; the manual run covers planned changes.

### Reading GTM

- Auth: a service-account JWT (RS256, signed with WebCrypto from the `GTM_SERVICE_ACCOUNT_KEY`
  secret) exchanged at `oauth2.googleapis.com/token` for an access token, scope
  `https://www.googleapis.com/auth/tagmanager.readonly`. The token is cached in memory until it
  expires.
- Data: `GET https://tagmanager.googleapis.com/tagmanager/v2/accounts/{account}/containers/{container}/versions:live`.
  One call returns the live version's tags, triggers, variables, version id and fingerprint.
- Paused tags (`paused: true`) are left out of the list.

### Vendor map (`config/svbc.json`)

SVBC-specific, validated at startup, so another org's fork is a config change:

```json
{
  "gtm": { "accountId": "…", "containerId": "…", "publicId": "GTM-XXXXXXX" },
  "optOut": { "cookieVariableName": "svbc_ads_optout", "linkText": "Your Privacy Choices" },
  "vendors": [
    {
      "id": "ga4",
      "match": { "type": ["gaawc", "gaawe", "googtag"] },
      "vendor": "Google Analytics",
      "category": "analytics",
      "purpose": "Counts visits and which pages and buttons people use, so we can improve the site.",
      "cookies": ["_ga", "_ga_*"],
      "policy": "https://policies.google.com/privacy"
    },
    {
      "id": "meta",
      "match": { "type": ["html"], "htmlPattern": "fbq\\(\\s*'init'" },
      "vendor": "Meta (Facebook and Instagram)",
      "category": "advertising",
      "purpose": "Tells us whether our Facebook and Instagram ads lead people to give, join or sign up, and shows our ads to past visitors.",
      "cookies": ["_fbp"],
      "policy": "https://www.facebook.com/privacy/policy"
    }
  ]
}
```

A tag matches the first vendor whose `type` list holds its GTM tag type and, when given, whose
`htmlPattern` matches a Custom HTML tag's code. Template tags from the Community Gallery match on
their template type (`cvt_…`). Several tags for one vendor show as one row.

### Scanning for tags outside GTM

GTM adds its tags in the browser, so none of them appear in the HTML Squarespace serves. Any known
tracker in that HTML was put there some other way: site-wide or per-page Code Injection, a Code
Block on a page, or a Squarespace integration setting (its built-in Google Analytics field, for
example). The weekly cron scans for them after reading GTM.

- **Pages:** every URL in `https://bikesiliconvalley.org/sitemap.xml`, plus `scan.extraPaths`
  from config (pages left out of the sitemap, such as `/donate`), capped at `scan.maxPages`
  (default 300), four at a time. Per-page Code Injection is why one page isn't enough.
- **Requests:** a plain `GET` with the `X-SVBC-Tracker-Scan: <SCAN_TOKEN>` header and a
  `User-Agent` naming the Worker. Redirects are followed within the site's own host only.
- **Was it the site?** A response counts only if it is `200`, `text/html`, has no `cf-mitigated`
  header, and contains the site marker from config (Squarespace's `<!-- This is Squarespace. -->`
  comment). Anything else is a failed page. If more than 10% of pages fail, or the homepage
  fails, the scan as a whole is `scan_blocked` and its findings are not used.
- **What it looks for**, all in config so a fork can change them:
  - `scan.signatures`: script URLs and inline calls of known trackers, each tied to a vendor id
    from the vendor map, for example `googletagmanager.com/gtag/js` (Google tag),
    `connect.facebook.net/*/fbevents.js` and `fbq('init'` (Meta),
    `redditstatic.com/ads/pixel.js` (Reddit), `analytics.tiktok.com`, `snap.licdn.com`,
    `static.ads-twitter.com`, `bat.bing.com`, `clarity.ms`, `static.hotjar.com`,
    `chimpstatic.com/mcjs-connected` (Mailchimp). The id inside (`G-…`, `AW-…`, pixel id) is
    recorded when the pattern captures one.
  - The GTM loader itself, `googletagmanager.com/gtm.js?id=…`: the configured `gtm.publicId` is
    expected on every page; a missing loader or any other container id is a problem.
  - Every external `<script src>` and `<iframe src>` host, checked against `scan.knownHosts`
    (Squarespace's own CDNs, Typekit, Funraise, Google Translate and search, YouTube, and the
    hosts the signatures cover). An unknown host is reported even if it isn't a known tracker.
- **Allowed outside GTM:** `scan.allowedOutsideGtm` lists vendor ids that are meant to stay in
  Squarespace (by default Mailchimp's sign-up script, Funraise, Google Translate and Google site
  search). They appear on the page under "Also on our website", with no problem raised.
- Results are grouped by vendor, with the number of pages and up to five example paths, so one
  site-wide snippet is one finding rather than three hundred.

### Opt-out check

For each tag of a vendor with `category: "advertising"`, the Worker resolves its
`blockingTriggerId`s and calls the tag **blocked by the opt-out** only if one of those triggers has
a filter of `equals 1` on a variable whose cookie name is `optOut.cookieVariableName`, and the
trigger fires on every event the tag fires on (a Custom Event trigger matching `.*`, or the same
built-in events). Anything else is **not blocked**. Consent Mode settings are shown but don't
count on their own, because "Your Privacy Choices" sets a cookie and not a consent state.

### Problems (`problems[]` in the JSON)

| Code | When |
|---|---|
| `unmapped_tag` | A live tag matches no vendor. The page lists it as "Other tag (being reviewed)", with its type, not hidden. |
| `ad_tag_not_blocked` | An advertising tag isn't blocked by the opt-out. The page says so plainly. |
| `tag_outside_gtm` | The scan found a tracker that isn't in `scan.allowedOutsideGtm`. If it's an advertising vendor, the page also says the opt-out may not turn it off, since the Worker can't check that. |
| `unknown_script_host` | A page loads a script or iframe from a host not in `scan.knownHosts`. |
| `gtm_container_mismatch` | A page is missing the configured GTM loader, or loads another container. |
| `scan_blocked` | The scan couldn't read the site (bot challenge, errors, or the homepage failed). Its findings are left out; the page says the outside-GTM list wasn't checked this week. |
| `stale` | The last weekly read failed, or the snapshot is more than 8 days old (the cron didn't run); the page is serving an older list. |

`sync-watchdog` gets one new subject, `site:trackers`, that fetches `/trackers.json` and alerts on
any problem, using its existing alert and state handling (one alert per new problem, recovery
message when it clears). It runs on its normal hourly schedule, which only reads KV, so a problem
reaches Slack within an hour of the weekly run. The subject goes in its `config/svbc.json`.

### The page

Built from `docs/design-system/` tokens, Nunito Sans self-hosted from the `fontData.ts` modules
(`scripts/build-font-modules.mjs` gains this Worker as a target). One table grouped by category:
vendor, what it's for, cookies, "Turned off by Your Privacy Choices: Yes/No", and a link to the
vendor's privacy policy. Above it: "Last published by SVBC on <version date>. Checked <time>."
A second, shorter table, "Also on our website", lists what the scan found outside GTM, with the
same columns and "Turned off by Your Privacy Choices: Not checked" for anything outside GTM.
Below it: how to use the opt-out, and a link back to the privacy policy. Usable without
JavaScript. English only for now.

### Privacy policy change

Site Usage keeps naming the categories and the current vendors, then adds: "The full, current list
of tools on our website, and which ones 'Your Privacy Choices' turns off, is at
trackers.bikesiliconvalley.org." This replaces open item 3's manual upkeep for anything GTM loads.

### Repo wiring

`site-trackers/` with its own `package.json` (pnpm), `wrangler.jsonc` (`routes` with the custom
domain, `workers_dev: false`, the weekly cron, KV `TRACKERS`, secrets `GTM_SERVICE_ACCOUNT_KEY`, `REFRESH_TOKEN` and `SCAN_TOKEN`), and an entry in
`.github/workers.json` with `production`. No `src/flags.ts`, so it stays out of
`check-worker-flags.mjs`'s `IN_SCOPE`. Root README's status table gains a row.

### Tests

- Vendor matching: type match, `htmlPattern` match, first match wins, paused tags dropped,
  unmapped tag.
- Opt-out check against fixture container versions: blocked; blocking trigger on another cookie;
  trigger that fires on fewer events; no blocking trigger; Consent Mode only.
- JWT signing against a fixed key; token reuse until expiry.
- Cron: writes the snapshot; API failure keeps the old snapshot and marks it `stale`; a snapshot
  older than 8 days reads as `stale`; empty KV returns 503.
- Scan, against saved HTML fixtures: each signature found and its id captured; GTM loader present,
  missing, other container; unknown script host; allowed-outside vendor listed with no problem;
  a challenge page, a non-HTML response and a page without the Squarespace marker all count as
  failed pages; over 10% failed or a failed homepage gives `scan_blocked` and no findings;
  sitemap parsing, `extraPaths`, the `maxPages` cap, off-site redirects not followed; one
  site-wide snippet grouped into one finding.
- Config validation and the page render (no tag names or account ids in the output).

## Open questions

1. **Hostname.** Decided 2026-12-02: the subdomain `trackers.bikesiliconvalley.org`. Publishing the
   list as a Squarespace page instead isn't automatable: Squarespace's developer APIs cover
   commerce (orders, products, inventory, profiles, transactions), not pages or blog posts. The
   other routes to a URL on the main site, a Worker route in front of Squarespace or a Code Block
   that renders `trackers.json` in the browser, put a Worker in the main site's path or need
   JavaScript, so they're not worth it for one page.
2. **Scan reach.** Decided 2026-12-02: scan for tags outside GTM. Still to confirm in the build:
   that a Worker's fetch to its own zone with the header passes the bot rule (test on the first
   deploy before trusting a clean result), and whether Squarespace's built-in Google field renders
   in the served HTML (expected, as a `gtag/js` script).
3. **Who owns the service account and key rotation.** David by default.
4. **Languages.** The site offers Google Translate in ten languages; the page could use the
   portal's translation approach later.
