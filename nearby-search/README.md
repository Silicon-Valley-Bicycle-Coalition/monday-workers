# nearby-search

A staff-only page that finds **People, People (Historical) and Organizations near an address, an
intersection or a road segment** and shows them on a map. Confirming a search queues the matches
onto a results board in Monday, one row per contact, and adds the search's label to each matched
person's **Nearby** column, which `mailchimp-sync` turns into a Mailchimp tag. Design:
[`docs/superpowers/specs/2026-11-02-nearby-search-design.md`](../docs/superpowers/specs/2026-11-02-nearby-search-design.md).

**Status: deployed in the sandbox and in production, by CI on merge. Sandbox provisioned 2026-11-23:** D1
`svbc-nearby-search-sandbox` (migration `0001` applied), both sandbox queues (14-day retention), a
Nearby dropdown column on both sandbox People boards, and the board and column ids in
`config/sandbox.json` (sandbox v4 workspace 18210301). Organizations has no State column in either
environment, so its `address` is `null` and the geocode cron skips it. **The sandbox is deployed**
at `nearby.sandbox.bikesiliconvalley.org`: uploaded by hand 2026-11-23, then by CI on each merge
that touches this directory since 2026-11-26. Its Access application, "SVBC Nearby Search
(sandbox)", was created 2026-11-29 with the reusable "SVBC Staff" policy and Google Workspace
login, and its AUD tag is `access.aud` in `config/sandbox.json`. Until that config was deployed,
the placeholder made every route except `/health` error. **Sandbox verified 2026-11-30:** the write switch is `on` and every item under
[Verify during sandbox rollout](#verify-during-sandbox-rollout) passed.

**Production provisioned 2026-12-01:** D1 `svbc-nearby-search` (migration `0001` applied), both
queues (14-day retention), a Nearby dropdown on People and People (Historical), "Item ID" and
"Find nearby" columns on Events, and the Access application "SVBC Nearby Search" (SVBC Staff
policy, Google Workspace login, SameSite Lax) at `nearby.bikesiliconvalley.org`. Results boards
come from the Donors & Contacts workspace. Production People and Organizations have no State
column, so their `address.state` is `null` and the geocoder sends street, city and zip only. CI
deploys production from `main` (`production` in `.github/workers.json`).

## How a search works

1. **Preview** (`POST /api/preview`). The organizer types an address, a place, an intersection
   ("Bascom Ave & Hamilton Ave") or a segment pasted from a city notice ("Stevens Creek Blvd
   between Saratoga Ave and Winchester Blvd, San Jose") and a distance in miles. The text resolves
   through OpenStreetMap (Nominatim for addresses and places, Overpass for streets), limited to
   `serviceArea` and sent with an identifying `osm.userAgent`; every OSM answer is cached for 24
   hours. The public Overpass servers are often overloaded, so `osm.overpassUrls` lists several:
   each is tried in turn (30 s apiece) on no answer, a 429 or 5xx, or an Overpass runtime error. The page shows what it matched, labelled with OSM's own street names ("South Bascom
   Avenue & East Hamilton Avenue"), on a map with every contact within the distance. Preview never
   writes anything.
   * A trailing place on any part of the text ("…, San Jose", "… in Campbell") is taken as the
     city: it's looked up in Nominatim (`"<city>, CA"`) and its bounding box, clipped to the
     service area, bounds the street lookup.
   * A street pair whose crossings fall more than 0.5 mi apart (the same two names in two cities)
     is refused with a message asking for the city, never silently picked. Anything else that
     can't be found is a message saying what's missing.
   * Contacts come from the Lat/Lng columns on the source boards; a contact without coordinates
     is counted as skipped.
   * The three source boards are read concurrently, asking only for each item's name and the
     Lat/Lng (and name) columns. Each board's list is then kept for 5 minutes, in the isolate and
     in the data center's Cache API, so a radius change, a second preview and the confirm re-run
     skip the walk even when they reach a different isolate ([GL#98](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/98)). A coordinate the geocode cron
     adds shows up within those 5 minutes. No binding is needed; the Cache API works on the
     custom domain only, which is the only way this Worker is served.
2. **Confirm** (`POST /api/confirm`), with a results board and a label (1-60 characters, no
   commas, since commas separate dropdown labels and tags). The Worker re-runs the search itself
   (the preview in the browser is only a picture), drops contacts already linked on that board or
   already recorded in D1, and queues one message per remaining contact. A search that would queue
   more than 9,000 is refused with a request to narrow the distance, and one that would take the
   staff member past 18,000 queued in the last 24 hours is refused with 429 (summed from
   `searches`, checked in the same statement that records the confirm). Each confirm is recorded in
   the D1 `searches` table (who, what, how many matched and how many were actually sent).
3. **Queue consumer** writes, one message at a time:
   * for a person (People or People (Historical)), adds the label to the contact's Nearby
     dropdown column (`create_labels_if_missing`), then
   * creates a results-board item **named after the contact**, with the "Nearby contact" column
     linking the contact and the "Nearby search" column holding the label.

   Organizations get the row only, no label.

### Columns created on the results board

On the first write to a board, the consumer creates whichever of these two columns is missing.
They're found again by title and type, so don't rename them.

| Title | Type | Holds |
|---|---|---|
| Nearby contact | `board_relation`, connected to People, People (Historical) and Organizations | the matched contact |
| Nearby search | `text` | the search's label |

The board picker offers only main boards in `monday.resultsWorkspaceIds`, never a source board or
the Events board.

### Duplicates, claims and dead letters

A contact is claimed in D1 (`result_rows`, keyed by board and contact) before its row is written,
so a double confirm or a redelivered message can't create two rows. A claim left by a delivery that
died mid-write is taken over after 10 minutes, after checking the board for a row that did land.

A message that Monday rejects outright (a deleted contact, a bad column value) is dropped and its
claim released. One that keeps failing for other reasons retries with the shared outage backoff
(`maxRetries: 100`, about four days) and then lands in the dead-letter queue, whose consumer
logs the board and contact ids and releases the claim. **Operator action for a dead letter:**
fix the cause, then confirm the same search again on the same board. Only the contacts not
already on the board are queued.

## Monday prerequisites

* **A Nearby dropdown column on People and on People (Historical), with the same title on
  both.** It must be a *dropdown* (the consumer writes labels with `create_labels_if_missing`).
  `people-reclassification` moves people between the two boards and maps columns by title, so a
  different title loses the labels on a move. Put each board's column id in `nearbyColumn`.
* **Lat and Lng columns on Organizations** (as on People and People (Historical)). Until the
  geocode backfill fills them, an organization search returns nothing.
* **An `address` block in config for each board the cron should geocode** (street, city, state
  and zip column ids; `state` may be `null` for a board with no State column). A source with
  `address: null` is never geocoded.
* A results workspace (`monday.resultsWorkspaceIds`) holding the boards organizers pick from.
* The Events board id and its address column, for the `?event=` link below.

## Geocode backfill (hourly cron)

At `17 * * * *` the Worker geocodes a bounded batch (`geocode.perRun`) of contacts that have an
address but no coordinates, using the US Census `onelineaddress` geocoder (`geocode.censusUrl`).
One budget is shared across the sources in config order.

* No match, or a Census 4xx other than 408/429, is a **miss**: recorded in `geocode_misses` with a
  hash of the address and not retried until that address changes.
* A Census 5xx, 408, 429, timeout or unreadable answer says nothing about the address: the item is
  retried next hour, and three in a row end the run.
* A Monday write rejected for that item (deleted, bad value) skips it; any other Monday error
  stops the run and fails the cron invocation.
* The run logs one summary line of counts, with failures counted by class (`census5xx`,
  `timeout`, `mondayTerminal`, …), never an address.

Side effects: each write changes Lat/Lng on a People item, which triggers a `mailchimp-sync`
outbound update (merge fields only, harmless). The Organizations backfill takes roughly
(organization count / `geocode.perRun`) hours, then the cron has nothing left to do.

## Write switch

Every Monday write is gated on `nearby-search:writes` in the shared `FLAGS` KV namespace (see the
root `CLAUDE.md` and `docs/runbooks/migration-hold.md`). A missing key means `off`.

| | `on` | `hold` / `unknown` | `off` |
|---|---|---|---|
| Preview | never writes | never writes | never writes |
| Confirm | queues | queues (the page says rows appear when writes resume) | queues messages stamped `dropped` (the page says nothing will be added) |
| Consumer | writes | retries with backoff until the switch changes | logs a dry run and acks |
| Geocode cron | writes Lat/Lng | skips the hour | geocodes and records misses, writes nothing to Monday |

Turn it on **before** deploying a build that should write:

```sh
node scripts/flags.mjs nearby-search writes on --env sandbox
```

## After an event: clearing labels and tags

Nothing clears a Nearby label automatically. When a campaign is over, remove the label in Monday
(edit the dropdown on the People items, or delete the label from the column's settings);
`mailchimp-sync` sees the change and sends the matching `Near: …` tag `inactive` in Mailchimp. The
results board is the organizer's to keep or archive.

## Known caveat: People (Historical) and Mailchimp ([GL#83](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/83))

The Nearby column goes on People (Historical) as well as People. `mailchimp-sync` can now sync
that board
([#83](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/work_items/83)),
but only once its Monday webhook is registered there (its README, "People (Historical)"). Until
then a Historical match gets its results-board row and label but no Mailchimp tag, so no email;
the confirmation step says so. Remove that note when the webhook is on. A Historical match whose
address is also on People gets no tag from this label even then, because the People item owns the
contact.

## "Find nearby" link on the Events board

The page opens prefilled from an Events row at `/?event=<item id>` (2 miles by default). To put a
link on each row without touching `eventbrite-sync`, add a **Formula** column to the Events board:

```
CONCATENATE("https://<host>/?event=", {Item ID})
```

If Monday doesn't render that as a clickable link (see the checklist), staff open the page
directly (`https://<host>/`) and type the event's address, or put the item id in the URL.

## Access and security

* Every route except `GET /health` sits behind Cloudflare Access; the Worker also verifies the
  Access JWT itself (`access.teamDomain`, `access.aud`) and refuses an email outside
  `access.allowedEmailDomain`. `validateConfig` accepts only a bare `<team>.cloudflareaccess.com`
  team domain. Requests are rate-limited (60 a minute).
* `POST /api/*` must be `application/json` (else 415) and, when the browser sends
  `Sec-Fetch-Site`, `same-origin` (else 403).
* Leaflet and turf load from pinned CDN URLs with SRI (sha384) hashes.
* The page is sent with a nonce-based `Content-Security-Policy` (`contentSecurityPolicy` in
  `src/page.ts`; no inline handlers, `frame-ancestors 'none'`), and every response with
  `X-Content-Type-Options: nosniff`.
* Monday access is the `monday-auth` broker's `SyncToken` entrypoint (`MONDAY_AUTH` service
  binding); the Worker holds no Monday token.
* Point and corridor matching is `src/geometry.ts`, a byte-identical copy of
  `geo-filter/src/geometry.ts` (CI job `geo-geometry-copies`). Edit geo-filter's, then copy it.
  `src/flags.ts`, `src/environment.ts` and `src/monday/graphql.ts` are byte-identical copies too.

### Cloudflare Access setup

1. In Cloudflare One, add a self-hosted Access application for the Worker's hostname with a policy
   that allows only SVBC staff.
2. Copy the team domain (`<team>.cloudflareaccess.com`, no `https://`) into `access.teamDomain`, and the
   application's **AUD tag** into `access.aud`, and the staff email domain (no `@`) into
   `access.allowedEmailDomain`. Each environment is its own Access application
   with its own AUD tag.
3. Exclude `/health` from the application (a Bypass policy for that path) if an uptime check needs it.
4. Under the application's cookie settings, set **SameSite** to **Lax** or **Strict**, so a
   cross-site request doesn't carry the Access cookie.

## Config

`config/svbc.json` and `config/sandbox.json` (chosen by the `ENVIRONMENT` var) hold the board and
column ids. They ship with `null` / `REPLACE_WITH_*` placeholders, and `validateConfig` rejects a
placeholder, so a search fails loudly until every id is wired. Sandbox and production must use
different board ids and a different `access.aud` (`config/split.test.ts`).

## Provisioning and deploy

```sh
cd nearby-search
pnpm exec cf d1 create --name svbc-nearby-search          # then paste its id into cloudflare.config.ts
pnpm exec cf queues create --queue-name nearby-search-writes
pnpm exec cf queues create --queue-name nearby-search-writes-dlq
pnpm exec cf d1 migrations apply <database id>               # the DB binding's id in cloudflare.config.ts
pnpm run deploy
```

Repeat with the `-sandbox` names, sandbox mode's database id and `pnpm run deploy:sandbox` for the sandbox.

## Verify during sandbox rollout

These depend on Monday or browser behaviour that no unit test can prove. **All passed in the
sandbox on 2026-11-30**, with one search ("Checklist test 2026-11-30", 0.1 mi, one contact of each
kind) confirmed onto a scratch board, "Nearby search checklist (sandbox)" (18442129425):

- [x] `create_column` with `column_type: board_relation` and `defaults: {"boardIds": [...]}`
      creates a "Nearby contact" column connected to all three source boards.
- [x] One connect column accepts `item_ids` from different boards (a People, a People (Historical)
      and an Organizations item on the same results board).
- [x] The Events board **Formula** link (`CONCATENATE(...)`) renders as a clickable link. It needs
      an **Item ID** column to reference; sandbox Events has both ("Item ID", "Find nearby").
      Clicking opens the page prefilled with the event and 2 miles.
- [x] `change_column_value` with `create_labels_if_missing: true` adds a new label to the Nearby
      dropdown on both People boards.
- [x] A Nearby label survives a `people-reclassification` move between People and People
      (Historical), and the results-board link still points at the moved item. Tested both ways
      with `move_item_to_board` and `moveMapping`. The move first needed the two boards to match:
      People had a "Mailchimp Campaigns" connect column that Historical lacked.
- [x] The board picker lists the results workspace's main boards and none of their subitem boards
      or docs (`listBoards` keeps Monday board `type` `board` only).
- [x] The page loads Leaflet and turf with their SRI hashes (no integrity errors in the console).
- [x] The Access application's cookie is SameSite Lax or Strict. It was unset (`None`) until
      step 4 of [Cloudflare Access setup](#cloudflare-access-setup) was done.
- [x] A second preview within 5 minutes, and its confirm, return quickly with no Monday
      `items_page` walk: 21 ms against 33 s for the first (`wrangler tail --env sandbox`).

The run also found that OSM's tile servers refused every map tile (403, tile usage policy),
because the page sends `Referrer-Policy: no-referrer`. The tile layer now sends the origin only
(`referrerPolicy: 'strict-origin-when-cross-origin'`).

## Commands

```sh
pnpm test            # vitest run
pnpm run typecheck   # cf workers types && tsc --noEmit
pnpm run dev         # cf dev (pnpm run dev:sandbox for the sandbox config)
```
