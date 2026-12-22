# SVBC Calendars

**Staff UAT script:** [`docs/uat/svbc-calendars.md`](../docs/uat/svbc-calendars.md) — what a non-technical tester can try in the sandbox and what they should see. Keep it in step with this README.

A single Cloudflare Worker that serves two things for the Silicon Valley Bicycle Coalition:
an embeddable Eventbrite events widget for the Squarespace site (`events.bikesiliconvalley.org`),
and twelve subscribable ICS calendar feeds — SVBC's own Eventbrite Public Events and Volunteer
Opportunities, eight local Bicycle & Pedestrian Advisory Committee meetings across five
cities and three transit agencies, plus San José's Climate Advisory Commission and
Transportation & Environment Committee (`committees.bikesiliconvalley.org`) — with a staff-facing
listing page of every subscribe link. One-click "Subscribe to calendar" replaces staff or members
manually checking a handful of different city, transit-agency, and Eventbrite pages.

## Architecture

```text
┌────────────────────────────────────┐
│  Squarespace (iframe)               │  events.bikesiliconvalley.org
│  Calendar apps / browsers           │  committees.bikesiliconvalley.org
└────────────────────────────────────┘
                   │
                   ▼
┌──────────────────────────┐      ┌──────────────────────────────┐
│    Cloudflare Worker      │─────▶│  Eventbrite API v3             │
│  (proxy + widget +        │      │  Legistar / CivicPlus /        │
│   calendar feeds)         │      │  Caltrain BATAC / iQM2 (VTA)   │
└──────────────────────────┘      └──────────────────────────────┘
              │
       Cloudflare Cache (caches.default)
       CALENDAR_KV (last-known-good fallback)
```

**Why a proxy?** Eventbrite's public token can't list events by organization — it only works for individual event lookups. The private token is needed, so we keep it server-side in a Cloudflare Worker. The Cache API means most requests never hit Eventbrite at all.

## Per-source adapters

| Source | Platform | Feed id |
|---|---|---|
| Santa Clara, BART, San Jose (BPAC, Climate Advisory Commission, T&E Committee), Cupertino | Legistar (Granicus) Web API | `santa-clara`, `bart`, `san-jose`, `san-jose-climate`, `san-jose-te`, `cupertino` |
| Campbell, Saratoga (PEBTAC) | CivicPlus Agenda Center `iCalendar.aspx` | `campbell`, `saratoga` |
| Caltrain BATAC | `caltrain.com` BATAC page, embedded `data:text/calendar` links | `caltrain-batac` |
| VTA BPAC | Granicus iQM2 portal (`santaclaravta.iqm2.com`), the calendar's HTML list view filtered to one `board` (no iCal export; its RSS has only published agendas). Cancelled meetings are left out | `vta-bpac` |
| SVBC Public Events, SVBC Volunteer Opportunities | Eventbrite Organizer Events API | `eventbrite-public-events`, `eventbrite-volunteer-opportunities` |
| Local Team calendars (none configured yet) | Google Calendar public iCal feed | one per team |

### When Legistar refuses: the agency's own page

From 2026-12-08, Legistar's Web API answered `403` to this Worker, whatever we sent (GH#310).
Granicus now requires a set `User-Agent` (see Setup step 5). A Legistar source can name a `fallback`: a
page on the agency's own site that lists the same meetings. The Worker reads it only when the
Legistar fetch fails, and logs a warning when it does. If the page fails too, the source fails
with both reasons and the usual KV copy and alert apply.

| Source | Fallback adapter | Page | What it gives |
|---|---|---|---|
| BART | `bartAdvisoryPage` | `bart.gov/about/bod/advisory/bicycle`, this year's and last year's `?year=` tables | Meetings from 90 days back, each once its agenda is posted (about a week ahead). The page has dates only, so the time is the configured `meetingTime`, and `location` is the configured one |
| Cupertino | `openCitiesMeetings` | the commission's page on `cupertino.gov`, its "Upcoming Meetings" box | The next few meetings with time and place. The Legistar event id comes from each link, so a meeting keeps its UID |

San José (3 feeds) and Santa Clara have no fallback: their city sites refuse cloud networks too.

### Local Team Google Calendars

A `googleCalendar` source serves a Local Team's own Google Calendar: team and sub-team meetings,
rides, and outside events the volunteers add by hand. It reads the calendar's public feed,
`https://calendar.google.com/calendar/ical/<calendarId>/public/basic.ics`, and lists it under
"Local Team Calendars" on the listing page, apart from the committees. Recurring events are
expanded from 31 days back to 183 days ahead, with excluded dates (EXDATE), moved meetings and
cancelled meetings (RECURRENCE-ID overrides) applied. A one-off event is kept whatever its date,
as the other sources keep theirs. All-day events stay all-day: they're written as dates
(`VALUE=DATE`), not as midnight UTC, which a Pacific calendar would show at 4 pm the day before.

To add one, put `{ "id", "name", "committeeName", "adapter": "googleCalendar", "calendarId" }`
in `config/sources.json`, with the id from the calendar's **Settings → Integrate calendar**. The
calendar must first be made public (**Settings → Access permissions → Make available to
public**). A calendar that isn't public answers 404, and the source fails and alerts like any other.

## How it works

Every route fetches live, per request — there's no daily rebuild. `/events` and `/widget` call
the Eventbrite API directly; `/calendars` and `/calendars/*.ics` dispatch to the matching source's
adapter (see the table above). Every route is wrapped in a Cloudflare edge cache
(`caches.default`): 900s (15 min) for `/events` and `/widget`, 86400s (24h) for `/calendars` and
`/calendars/*.ics` — nothing on the committee-meeting side needs to be real-time. If a source's
live fetch fails, its calendar route falls back to the last-known-good `.ics` stored in
`CALENDAR_KV` instead of erroring; a daily cron proactively warms every source into KV so that
fallback stays fresh even for sources nobody has requested recently. `/status.json` reports each
source's live consecutive-failure count and last success time, for at-a-glance health.

## Setup

### Prerequisites

- Node.js 18+
- A Cloudflare account (free tier is fine — 100K requests/day)
- An Eventbrite API key ([Account Settings → Developer Links → API Keys](https://www.eventbrite.com/account-settings/apps))

### 1. Clone and install

```sh
git clone <this-repo>
cd svbc-calendars
pnpm install
```

### 2. Authenticate with Cloudflare

```sh
pnpm exec cf auth login   # cf keeps its own login; a Wrangler login doesn't carry over
```

### 3. Set the Eventbrite token as a secret

```sh
pnpm exec cf workers secrets update EVENTBRITE_TOKEN --worker svbc-calendars
```

Paste the **Private token** from Eventbrite when prompted. This is stored encrypted in Cloudflare — it never appears in code or logs.

### 4. Set the Slack webhook as a secret

```sh
pnpm exec cf workers secrets update SLACK_WEBHOOK_URL --worker svbc-calendars
```

Paste a Slack incoming-webhook URL. Used to alert when a calendar source's failure streak first reaches 3.

### 5. (Optional) Set Legistar tokens as a secret

Some Legistar clients require a Web API token, sent as a `token` URL parameter; without one the API
answers 403. Tokens are issued per client by that city's or agency's clerk (or Granicus). Store them
all in one secret, a JSON object of client name (the `client` in `config/sources.json`) to token:

```sh
pnpm exec cf workers secrets update LEGISTAR_TOKENS --worker svbc-calendars   # e.g. {"sanjose":"…","cupertino":"…"}
```

A client missing from the object is fetched without a token, so tokens can be added one client at a
time. If the secret isn't valid JSON of that shape, every Legistar source fails (and alerts) rather
than quietly fetching without its token.

Every Legistar request sends the `User-Agent` `GovMeetingsLegistarAPI` (`LEGISTAR_API_USER_AGENT` in
`src/util/userAgent.ts`). Other API users report that Granicus requires that exact name since the
December 2026 outage and answers `403 Access Denied` without it (GitHub #310). Every other scraped
page gets `SOURCE_USER_AGENT`, a short name for this Worker with no web address in it.

## Deploy

**Deployed and live** on both custom domains (checked 2026-09-30: both secrets set, both domains
attached to `svbc-calendars`, and the two predecessor Workers deleted). `workers.yml`'s
`deploy-production` job deploys it on every merge to `main` that touches `svbc-calendars/` — see the
root `README.md`'s Deploys section. Until December 2026 a Workers Builds connection deployed it on
every merge, with `pnpm exec wrangler deploy` and a `wrangler.jsonc`; that connection and file are gone.
Web Analytics (step 2) comes from Cloudflare's automatic setup, and step 8 (embedding the widget on the live site) is only partly done. The feeds also
depend on a WAF rule that lives outside this repo — see step 7. The checklist below is the cutover as it
was done, kept for forks and for a rebuild from scratch:

### 1. ~~Provision the KV namespace~~ Done 2026-09-23

`CALENDAR_KV` is provisioned (id in `cloudflare.config.ts`). A separate `sandbox-CALENDAR_KV` namespace
backs sandbox mode (`pnpm run deploy -- --mode sandbox` deploys `svbc-calendars-sandbox` on
`calendars.workers.sandbox.bikesiliconvalley.org`, #379, and on its `workers.dev` URL until that is done). Unlike the migration Workers' sandbox mode, this is a plain staging tier with
nothing to do with the "inbound only" convention — and its `domains` **must list only its own sandbox hostname**:
under Wrangler the sandbox env inherited the production custom domains unless it listed its own, and the first sandbox deploy silently
took `events.`/`committees.bikesiliconvalley.org` over to the untested Worker. Set the sandbox
secrets separately with `--worker svbc-calendars-sandbox` (see the comment above the sandbox mode in `cloudflare.config.ts`).

### 2. Cloudflare Web Analytics — automatic setup, leave the token empty

Checked 2026-11-24 (GitHub #47): Cloudflare injects the beacon at the edge into this Worker's HTML
pages, `/widget` and `/calendars`, on both custom domains. Keep the `CF_WEB_ANALYTICS_TOKEN` text binding empty,
or those pages load a second beacon. `/events` returns JSON and never carries one. To check, send an
HTML `Accept` header; without it the beacon isn't injected:

```sh
curl -s -H 'Accept: text/html' https://events.bikesiliconvalley.org/widget | grep cloudflareinsights
```

To use a token instead (a fork outside a proxied zone, say), turn automatic setup off first, then
set the text binding. Left empty, the Worker emits no beacon of its own.

### 3. ~~Set the secrets~~ Done

```sh
pnpm exec cf workers secrets update EVENTBRITE_TOKEN --worker svbc-calendars
pnpm exec cf workers secrets update SLACK_WEBHOOK_URL --worker svbc-calendars
pnpm exec cf workers secrets update LEGISTAR_TOKENS --worker svbc-calendars   # optional, see Setup step 5
```

See "Setup" above for where each value comes from.

### 4. ~~Point Workers Builds at this subdirectory~~ Done

In the Cloudflare dashboard, this Worker's connected [Workers
Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) root directory is
`/svbc-calendars` (it previously pointed at one of the two predecessor directories,
`/committee-calendars` or `/events-widgets`), so pushes to `main` auto-deploy the right directory
instead of a now-deleted one.

In December 2026 the `deploy-production` job replaced Workers Builds, and the connection was
disconnected. On a rebuild, skip this step: give the Worker a `production` entry in
`.github/workers.json` and add it to the production deploy token instead.

### 5. ~~Deploy~~ Done

```sh
pnpm run deploy   # cf deploy
```

Deploys to both custom domains configured in `cloudflare.config.ts`: `events.bikesiliconvalley.org`
(widget + JSON events API) and `committees.bikesiliconvalley.org` (calendar feeds + staff
listing page).

### 6. ~~Verify, then retire the old Workers~~ Done

Cloudflare custom domains are exclusive to one Worker, so step 5's deploy reassigned both
`events.bikesiliconvalley.org` and `committees.bikesiliconvalley.org` away from their previous
Workers (`svbc-events-widgets`, `svbc-committee-calendars`) to this one. Both old Worker scripts
have since been deleted. On a rebuild, verify both domains serve correctly — widget, JSON API,
calendar feeds, listing page — **before** deleting whatever they replace.

### 7. ~~Exempt the feeds from Super Bot Fight Mode~~ Done 2026-10-02

The `bikesiliconvalley.org` zone runs Super Bot Fight Mode with both "definitely automated" and
"likely automated" traffic set to Managed Challenge. Calendar apps fetch feeds with non-browser
clients that can't solve a challenge, so without an exception a feed request gets a `403` "Just a
moment..." page (`cf-mitigated: challenge`) instead of a calendar, and the subscription silently
fails. That is what every route here returned to plain `curl` from 2026-09-25, when the mode was
turned on, until this rule went in.

A WAF custom rule on the zone (**Security → Security rules**, "Skip SBFM for feeds, calendar
Worker routes and the portal webhook") skips Super Bot Fight Mode for this Worker's routes. It is
one rule shared with the Squarespace RSS/iCal feeds and `member-portal`'s Monday webhook
(widened 2026-10-06 from an ICS-only rule); the clause for this Worker is:

```text
(http.host in {"events.bikesiliconvalley.org" "committees.bikesiliconvalley.org"}
 and (http.request.uri.path in {"/calendars" "/events" "/widget" "/status.json"}
      or (starts_with(http.request.uri.path, "/calendars/")
          and ends_with(http.request.uri.path, ".ics"))))
```

Action: **Skip → All Super Bot Fight Mode rules** (API: `action_parameters.phases:
["http_request_sbfm"]`). Every route stays behind the edge cache and the per-IP rate limit.
Only `/` and unknown paths are still challenged, so a script hitting the bare host gets the
challenge page — don't read that `403` as the Worker being down.

The rule lives only in the Cloudflare zone, not in `cloudflare.config.ts` — a deploy neither creates nor
checks it, and a fork on a zone with bot protection needs its own. To check it's still in place:

```sh
curl -sI https://committees.bikesiliconvalley.org/calendars/san-jose.ics
```

Expect `200` with `content-type: text/calendar` and no `cf-mitigated` header. A `403` with
`cf-mitigated: challenge` means the rule is gone or no longer matches. Forks on a Free-plan zone
can't do this: Bot Fight Mode can't be skipped per host, only turned off.

### 8. Actually embed the widget on the live site — partly done

Deploying this Worker doesn't put its content in front of any visitor by itself; something on the
public site has to point at it. Checked 2026-09-21, after steps 1–6: `bikesiliconvalley.org/events`
referenced `events.bikesiliconvalley.org` nowhere — it loaded `https://dist.eventscalendar.co/embed.js`,
an unrelated third-party calendar service, in a Code Block under "Upcoming SVBC Classes & Rides".
(The earlier assumption that a Squarespace iframe already pointed at this Worker was wrong, or that
step was never done.)

**Done 2026-09-21:** that one Code Block was replaced in the Squarespace editor with the iframe in
"Widget embed snippet" below (`…/widget?organizer=21763925459`), and verified live against the
page's actual `<iframe src>`, not just the editor preview.

**Still open:** the same page has a second Code Block, under "The Silicon Valley Bike Calendar",
that still runs its own `eventscalendar.co` embed — a broader community calendar (BPAC committees
and more) rather than the single widget documented here. Replacing it needs a URL this README
doesn't define (possibly `committees.bikesiliconvalley.org`'s listing in some embeddable form), so
it was left alone rather than guessed at. `committees.bikesiliconvalley.org` itself was also never
checked for a similar third-party embed needing the same swap. Neither point has been re-checked
since 2026-09-21.

## Widget embed snippet

In Squarespace, edit the events page → add a **Code Block** → paste an iframe pointing at the Worker:

```html
<iframe
  id="svbc-events"
  src="https://events.bikesiliconvalley.org/widget?organizer=21763925459"
  style="width:100%;border:none;min-height:800px;overflow:hidden"
  loading="lazy"
  title="SVBC Upcoming Events"
></iframe>
<script>
window.addEventListener("message", function(e) {
  if (e.data && e.data.svbcEventsHeight) {
    document.getElementById("svbc-events").style.height = e.data.svbcEventsHeight + "px";
  }
});
</script>
```

The widget posts its content height to the parent page via `postMessage`, and the listener script resizes the iframe to fit. This eliminates scrollbars and blank space.

## Commands

```sh
pnpm install
pnpm test           # vitest run
pnpm run dev         # cf dev — local Worker at http://localhost:8787
                     # no separate build step — cf bundles on deploy
pnpm run typecheck   # cf workers types && tsc --noEmit
pnpm run deploy      # cf deploy (add `-- --mode sandbox` for svbc-calendars-sandbox)
pnpm run tail        # cf observability tail — stream live Worker logs
```
