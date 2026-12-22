# attendance-report

[Appendix A](../reference/attendance-report.md) lists this Worker's routes, storage and bindings.

`attendance-report` runs as the Cloudflare Worker `svbc-attendance-report` on `attendance.bikesiliconvalley.org` (sandbox: `svbc-attendance-report-sandbox` on `attendance.sandbox.bikesiliconvalley.org`). Both hostnames sit behind Cloudflare Access applications ("SVBC Attendance Report" and its sandbox twin), whose AUD tags are in config. CI deploys the sandbox; production is deployed by hand. It reaches Monday through the `monday-auth` broker's `ReadOnlyToken` entrypoint and never writes to Monday.

## What it does

A staff-only page that counts **different people** who attended or registered over a date range. It counts either classes on the Education Tracker (by funder) or events by Program. Bike Education staff use it for the VTA and SMCTA grant reports and the Impact Report. If it stops, staff lose the count; nothing else depends on it.

## Trigger and data flow

| Trigger | What it does |
|---|---|
| `GET /api/options` | The funder and Program checkboxes, from config |
| `POST /api/count` (the **Count** button) | Reads Monday live and returns counts only: unique attendees and registrants, totals, funder and zip breakdowns, events counted. 400 with a message for a bad request; 502 if Monday can't be read. |
| Any other path | The static page from `public/` |

Every request is rate limited (60 per minute per client), then must carry a valid Access JWT whose email ends in `@bikesiliconvalley.org`. A POST must be JSON and same-origin.

A count:

1. Reads Events (Date, Program, Event Status) and, for classes, the Education Tracker (Event link, Funder, Status).
2. Picks the events: tracker-linked events of the chosen funders, or events of the chosen Programs, inside the dates and not Canceled.
3. Reads Event Registrations for those events only (an `any_of` filter on the Event link, 50 events per query).
4. Counts people as household (People link, else email) plus normalized name. See [`src/count.ts`](../../../attendance-report/src/count.ts) and the README.

Nothing is stored: no D1, KV, R2, cron or queue.

## Monday boards and columns

Column ids live in [`config/svbc.json`](../../../attendance-report/config/svbc.json) and [`config/sandbox.json`](../../../attendance-report/config/sandbox.json); they are the same ids as eventbrite-sync's `attendeeSync`. Read only.

| Board | Columns read |
|---|---|
| Events | Date, Program, Event Status, item name |
| Event Registrations | Event link, Attendee (People) link, Attendee Email, Attendee Name, Attendance, Role, Home Zip |
| Education Tracker | CRM Event link, Funder, Status (the backfill script also writes Date and creates items) |

## Secrets

No Monday token: access comes from the `MONDAY_AUTH` service binding. The Access team domain and AUD tag are config values.

| Name | Purpose | Issued by | Rotate |
|---|---|---|---|
| `ACCESS_DEV_BYPASS` | Local development only, in `.dev.vars`; `1` skips the Access check on `localhost`. | You, locally | Never deploy it. |

## Write switch

No write switch. The Worker never writes to Monday. Only the operator script `backfill-tracker.mjs --apply` writes, with the operator's own token.

## Failure modes

| Symptom | Cause | What to do |
|---|---|---|
| Every request returns 403 | `access.aud` is empty (Access not set up) or doesn't match the application, or the user isn't on `bikesiliconvalley.org`. | Put the application's Audience tag in config and deploy. |
| "Monday could not be read just now" (502) | Monday outage, a broker token problem, or a column id that no longer exists. Logs show `attendance-report: count failed: <error name>`. | Retry. For auth errors see the `monday-auth` chapter; for a column change, update config. |
| A class is missing from "Events counted" | Its tracker row isn't linked to the Events item, has another Funder, or Status Canceled; or the event's Date is outside the range or blank. | Fix the tracker row's CRM Event link or Funder. |
| A class shows registrants but no attendees | Nobody took check-in in Eventbrite. | Expected: attended means checked in. |
| Counts before 2025-10-23 are near zero | Those events aren't on the Events board. | Needs an import first. |

## Operator scripts

| Script | When | Command |
|---|---|---|
| `scripts/backfill-tracker.mjs` | Once, to give classes from before 2026-09-28 a tracker row. Dry run by default; writes a review TSV. `--apply <file>` creates the approved rows in the Archived group. Safe to re-run. | `node ../scripts/keychain-env.mjs run --env production -- node scripts/backfill-tracker.mjs --config config/svbc.json --out review.tsv` |

## Changing it

- Key files: `src/count.ts` (counting rules), `src/report.ts` (request checks, event selection), `src/monday/client.ts` (reads), `src/index.ts` (routes, gate), `public/` (the page).
- `src/monday/graphql.ts` is a byte-identical copy of the canonical transport. See [Development](../05-development.md).
- Local development: `.dev.vars` with `ACCESS_DEV_BYPASS=1`, then `pnpm run dev`; Count needs the `MONDAY_AUTH` binding, so it fails locally.
- Tests: `pnpm test` (Vitest plus the backfill script tests), `pnpm run typecheck`.
- Deploy: CI deploys the sandbox on merges to `main` that touch `attendance-report/` ([chapter 6](../06-ci-and-deploy.md#what-deploys-when)). Production by hand: `pnpm run deploy`.
- Privacy: the page gets counts only, never names or emails. Keep it that way, and keep logs to counts and error names.

## Further reading

- [`attendance-report/README.md`](../../../attendance-report/README.md)
- [Design](../../../docs/superpowers/specs/2026-12-01-attendance-report-design.md)
- [Accounts and access](../03-accounts-and-access.md) (Cloudflare Zero Trust)
