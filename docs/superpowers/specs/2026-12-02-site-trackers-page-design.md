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
- No list of tags that sit outside GTM (Squarespace Code Injection, Squarespace's built-in Google
  integrations, Funraise's own scripts inside its iframe). See "Open questions" for a scan.
- No Monday access, so no write switch, no `MONDAY_AUTH` binding and no sandbox environment. Like
  `svbc-calendars`, it is outside the migration conventions.

## Anti-goals

- A page that shows a tracker as "turned off by your privacy choices" when it isn't.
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
Below it: how to use the opt-out, and a link back to the privacy policy. Usable without
JavaScript. English only for now.

### Privacy policy change

Site Usage keeps naming the categories and the current vendors, then adds: "The full, current list
of tools on our website, and which ones 'Your Privacy Choices' turns off, is at
trackers.bikesiliconvalley.org." This replaces open item 3's manual upkeep for anything GTM loads.

### Repo wiring

`site-trackers/` with its own `package.json` (pnpm), `wrangler.jsonc` (`routes` with the custom
domain, `workers_dev: false`, the weekly cron, KV `TRACKERS`, secrets `GTM_SERVICE_ACCOUNT_KEY` and `REFRESH_TOKEN`), and an entry in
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
- Config validation and the page render (no tag names or account ids in the output).

## Open questions

1. **Hostname.** `trackers.bikesiliconvalley.org` is simplest. A path on the apex
   (`/privacy/trackers`) would need a Worker route in front of Squarespace on the zone; possible,
   but it puts a Worker in the path of the main site.
2. **Tags outside GTM.** Should the Worker also scan the homepage HTML for known pixel scripts that
   bypass GTM (Code Injection, Squarespace's built-in Google settings) and raise
   `tag_outside_gtm`? The zone challenges non-browser clients (Super Bot Fight Mode), so the fetch
   needs a skip rule for this Worker, and a Worker fetching its own zone needs testing.
3. **Who owns the service account and key rotation.** David by default.
4. **Languages.** The site offers Google Translate in ten languages; the page could use the
   portal's translation approach later.
