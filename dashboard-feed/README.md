# dashboard-feed

Monthly giving, event and member-email totals from Monday, served as one CSV for the staff Data
Studio dashboard ("SVBC Staff Dashboard", page **Programs & Giving**). A Google Sheet pulls the CSV
every morning and Data Studio reads the Sheet.

It reads Monday and **never writes it**. It doesn't call Funraise, Eventbrite or Mailchimp: their
data is already on the Monday boards below (`funraise-sync`, `eventbrite-sync`, `mailchimp-sync`),
so the dashboard agrees with what staff see in Monday, and the vendors' keys and Funraise's single
webhook stay with the Workers that own them.

Status: **built, not deployed.** `.github/workers.json` lists it for tests only until its KV
namespaces exist ([Provisioning](#provisioning)).

## Data flow

```
Monday (Donations, Events, Event Registrations, Member Email Results)
  │  daily cron 13:30 UTC, monday-auth ReadOnlyToken
  ▼
dashboard-feed ──► KV FEED "monthly.csv" (written whole, only after every board read succeeds)
  ▲
  │  GET /v1/monthly.csv, Authorization: Bearer FEED_TOKEN   (08:00 Pacific)
Google Sheet `feed` tab (apps-script/Code.gs) ──► Data Studio "Programs & Giving"
```

A failed run (Monday down, a board missing) logs the error name, fails the cron invocation, and
leaves yesterday's CSV in place. A failed pull leaves the Sheet's last good data in place and Apps
Script emails the trigger's owner.

## The CSV

Long format, one number per row, so a new funding stream, program or email stage needs no change
anywhere: `month,section,metric,breakdown,value`. `month` is the first day of the month
(`2026-11-01`), in SVBC time; the window is the last `months` (25) months, the current one included.
`breakdown` is `All` or a label from Monday.

| section | metric | breakdown | from |
|---|---|---|---|
| `giving` | `gifts`, `dollars`, `donors` | `All` and each Funding Stream | Donations, Status = Received, by gift Date |
| `giving` | `new_donors` | `All` | donors whose first Received gift ever is in this month |
| `events` | `registrations`, `attended`, `canceled`, `events` | `All` and each Program | Event Registrations, in the month of the linked Event's Date |
| `email` | `sent`, `bounced`, `spam`, `unsubscribed`, `renewed`, `gave`, `gift_dollars`, `registered` | each stewardship stage | Member Email Results, copied as is |

* `registrations` excludes canceled ones; `events` counts events with at least one registration.
  Pledge to Ride pledges are Event Registrations too, so they count under their event's Program.
* Pledged, Refunded and blank-Status gifts are left out of giving. A gift with no Funding Stream
  shows as `Unclassified` (donation-rollups classifies nightly).
* Email numbers are per email and not exclusive (`mailchimp-sync` README), so there is no `All`.
* Every month gets its `All` rows, zeros included; a stream or program appears only in months it
  has data.

### Privacy

The dashboard is viewable by everyone with an @bikesiliconvalley.org Google account, and Data
Studio reads the Sheet with the owner's credentials, so everything in the CSV is effectively
all-staff. It holds counts and sums only: no names, emails, item ids or single gifts. A relation
column's text (the donor's name) is dropped in `src/monday/client.ts` before anything else sees it.

A `dollars` or `gift_dollars` cell built from fewer than `minCellGifts` (3) gifts is published
blank (its count still shows), and so is one where a single gift is more than `dominantShare`
(80%) of the total, `All` included: either would show roughly what one gift was. While `All` shows,
`All` minus the shown streams gives the blank streams' combined total, so `blankedDollars` keeps
blanking until no one blank stream is more than 80% of that total and the blank streams hold at
least `minCellGifts` gifts between them. Each extra stream it blanks is
the smallest shown stream at least as large as the biggest blank one. If none is that large, every
dollar cell that month, `All` included, is blank. A property test checks this rule over 2,000 generated months.

Labels from Monday that start with `=`, `+`, `-` or `@` are prefixed with `'` so the Sheet shows
them as text instead of running them as formulas.

## Routes

| Route | Auth | Answer |
|---|---|---|
| `GET /v1/monthly.csv` | `Authorization: Bearer <FEED_TOKEN>` (constant-time compare; unset secret refuses all) | the CSV, `X-Generated-At` header; 503 before the first run |
| `GET /health` | none | `{ ok, generatedAt }`, no data |

Every request is rate-limited per IP first (30/min). Anything else is 404/405. No Cloudflare Access:
Apps Script can't complete an Access login, and a service token would be one more secret in the
Sheet for the same protection.

## Config

`config/svbc.json` (production) and `config/sandbox.json`, chosen by `ENVIRONMENT`: board ids,
column ids (each board's own, as in `eventbrite-sync` and `mailchimp-sync`), the Received,
Attended and Canceled labels, `months` and `minCellGifts`. `config/split.test.ts` fails if the two
share a board, or the production and sandbox modes share a KV namespace, rate-limit namespace or domain.

## Provisioning

1. KV namespaces, then put their ids in `cloudflare.config.ts` (replacing the `REPLACE_WITH_…` ids):

   ```sh
   pnpm exec cf kv namespaces create --title svbc-dashboard-feed
   pnpm exec cf kv namespaces create --title svbc-dashboard-feed-sandbox
   ```

2. Change this Worker's `.github/workers.json` entry to `{ "dir": "dashboard-feed", "sandbox": {}, "production": {} }`
   so CI deploys it from `main`, or deploy by hand (`pnpm run deploy:sandbox`, `pnpm run deploy`).
3. The token, one per environment (any long random string; keep a copy for the Sheet):

   ```sh
   openssl rand -base64 32 | pnpm exec cf workers secrets update FEED_TOKEN --worker svbc-dashboard-feed
   openssl rand -base64 32 | pnpm exec cf workers secrets update FEED_TOKEN --worker svbc-dashboard-feed-sandbox
   ```

   To see the production value for the Sheet, generate it into your keychain or password manager
   first and pipe it from there instead.
4. First run: wait for the 13:30 UTC cron, or locally `pnpm run dev:sandbox` and open
   `http://localhost:8787/__scheduled` (needs a `MONDAY_API_TOKEN` in `.dev.vars` that can read
   the sandbox boards, since `cf dev` has no monday-auth binding). Check
   `https://dashboard-feed.bikesiliconvalley.org/health` shows a `generatedAt`.
5. Exempt the routes from Super Bot Fight Mode. The zone challenges non-browser clients, and
   Google Apps Script is one, so without this the Sheet's pull gets a `403` challenge page. Add
   this clause, with `or`, to the zone's WAF custom rule "Skip SBFM for feeds, calendar Worker
   routes, the portal webhook and one-click unsubscribe" (**Security → Security rules**; the same
   rule as `svbc-calendars` README, Deploy step 7):

   ```text
   (http.host in {"dashboard-feed.bikesiliconvalley.org" "dashboard-feed.sandbox.bikesiliconvalley.org"}
    and http.request.uri.path in {"/v1/monthly.csv" "/health"} and http.request.method eq "GET")
   ```

   Both routes stay rate-limited, and the CSV still needs the token. Check with
   `curl -s -o /dev/null -w '%{http_code}\n' https://dashboard-feed.bikesiliconvalley.org/health`
   (expect `200`, not `403`).

## Google Sheet

1. Create a Google Sheet owned by the dashboard's owner, e.g. "SVBC Dashboard Data". Don't share
   it beyond the people who maintain the dashboard; staff see its numbers through Data Studio.
2. Extensions → Apps Script; paste `apps-script/Code.gs`. Project Settings: time zone
   America/Los_Angeles; Script Properties `FEED_URL` = `https://dashboard-feed.bikesiliconvalley.org/v1/monthly.csv`,
   `FEED_TOKEN` = the production secret.
3. Run `setup` once and approve the permissions it asks for (external requests, this spreadsheet).
   It creates the daily 08:00 trigger and pulls the first copy into the `feed` tab.

## Data Studio page

Add data → Google Sheets → "SVBC Dashboard Data" → `feed` (first row as headers). Set `month` to
Date and `value` to Number (Sum). Build the page with filters on `section` and `metric`, e.g. a
time series of `giving`/`dollars`/`All` by `month`, a table of `events` by `breakdown`, a table of
`email` by stage. The report's date range control applies through `month`.

## Not included

* Mailchimp newsletter campaigns (opens and clicks per campaign) and audience growth: they aren't on
  a Monday board. Newsletter traffic to the website is already on the dashboard's Overview page
  through GA4's `utm_source=mailchimp`. If wanted, add a Mailchimp reports read here with its own
  key, or have `mailchimp-sync` write a Monday board.
* QuickBooks revenue: QuickBooks is the system of record for money (2026-11-29); this feed counts
  gifts as Monday holds them, which can differ from the books.

## Development

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run typecheck
```
