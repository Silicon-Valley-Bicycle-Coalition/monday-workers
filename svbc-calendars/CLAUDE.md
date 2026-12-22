# CLAUDE.md

## Project overview

SVBC Calendars — a Cloudflare Worker that proxies the Eventbrite API (keeping the private token
server-side) for an embeddable events widget, and serves twelve subscribable ICS calendar feeds
(SVBC's own Eventbrite events, eight local Bicycle & Pedestrian Advisory Committee meetings, and
San José's Climate Advisory Commission and Transportation & Environment Committee)
with a staff-facing listing page. Deployed on two custom domains:
`events.bikesiliconvalley.org` (widget + JSON events API) and `committees.bikesiliconvalley.org`
(calendar feeds + listing). Edge-cached via `caches.default` — 15 min for the events/widget
routes, 24h for the calendar routes — with a KV last-known-good fallback per source.

## Architecture

- `src/index.ts` — router: CORS, `withCache` (the shared cache-aside wrapper), dispatches every route.
- `src/eventsApi.ts` + `src/widget.ts` — the Eventbrite events JSON API and embeddable widget, unchanged behavior from the original events-widget.
- `src/adapters/*` — one file per source platform (Legistar, CivicPlus, Caltrain BATAC, iQM2, Eventbrite, Google Calendar), dispatched via `src/adapters/dispatch.ts`. A Legistar source may name a `fallback` page on the agency's own site (`bartAdvisoryPage`, `openCitiesMeetings`), read only when the Legistar Web API fails (`src/adapters/legistarFallback.ts`, GH#310).
- `src/calendarSource.ts` + `src/calendarStore.ts` — live-fetch-or-KV-fallback orchestration, and the KV read/write layer, for calendar sources.
- `src/ics.ts` — ICS building. `src/util/parseIcs.ts` parses an upstream feed; given a window, it expands recurring series (EXDATE and RECURRENCE-ID overrides applied), which only the Google Calendar adapter asks for.
- `src/listing.ts` — the staff-facing listing page of every subscribe link.
- `src/metrics.ts` — per-route, per-source metrics recorded to Workers Analytics Engine.
- `config/sources.json` — the 12 source definitions (id, adapter, platform-specific config).
- `config/eventbriteOrganizers.json` — the Eventbrite organizer ids allowed via the `organizer` query param (`src/eventsApi.ts`'s `ALLOWED_ORGANIZERS`, derived at module load, not hardcoded).

## Development commands

- `pnpm run dev` — Start local Worker at http://localhost:8787 (requires `.dev.vars` with `EVENTBRITE_TOKEN` and `SLACK_WEBHOOK_URL` — copy `.dev.vars.example`)
- `pnpm run deploy` — Deploy Worker to Cloudflare
- `pnpm run tail` — Stream live Worker logs
- `pnpm run typecheck` — Regenerate Worker types and run `tsc --noEmit`
- `pnpm test` — Run unit tests (Vitest + `@cloudflare/vitest-plugin`)

## Key details

- TypeScript with `@cloudflare/workers-types`. cf (through its Wrangler bundler) handles transpilation — no separate build step.
- Tests use `@cloudflare/vitest-plugin` with `fetchMock` to intercept outbound calls. Tests live alongside their source files (`*.test.ts`) and in `test/`.
- `EVENTBRITE_TOKEN`, `SLACK_WEBHOOK_URL` and the optional `LEGISTAR_TOKENS` (JSON, Legistar client → token; it goes in the request URL, so never log that URL) are secrets, set via `pnpm exec cf workers secrets update <NAME> --worker svbc-calendars`, never stored in code.
- CORS is `Access-Control-Allow-Origin: *` on every response — never reflect the request's `Origin`, since cached responses carry no `Vary: Origin` ([GL#72](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/72)).
- Public error bodies stay generic (`/events` 502s, `/status.json` omits `lastError`); upstream detail goes to the console log (a calendar source logs at `warn` until its failure streak reaches the 3-strike alert threshold, then `error`, so Cloudflare's real-time issue alerts track that threshold), KV and the Slack alert only.
- Full route list (from `src/index.ts`): `OPTIONS` → CORS preflight (204); any non-`GET` method → 405; `GET /widget` → embeddable HTML widget; `GET /` or `GET /events` → Eventbrite JSON API; `GET /calendars` → staff listing page; `GET /calendars/:id.ics` → one source's ICS feed; `GET /status.json` → live per-source health (never cached); `GET /fonts/:name.woff2` → the widget's self-hosted Nunito Sans (`src/fonts.ts`, served before the rate limiter, immutable); everything else → 404. A daily cron (`scheduled` handler) proactively warms every source into `CALENDAR_KV`.
- `/widget` accepts query params: `max`, `images`, `descriptions`, `layout` (`grid`; anything else is a list), `organizer`. `/events` accepts `organizer` and `page_size`.
