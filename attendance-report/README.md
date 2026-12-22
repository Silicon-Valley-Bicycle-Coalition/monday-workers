# attendance-report

A staff-only page that answers "how many **different** people came to our classes between these
dates?" Someone at three classes counts once. Monday can't do this itself: a view or dashboard
counts registration rows, not people. Asked for by Bike Education staff for the VTA and SMCTA grant
reports and the Impact Report. Design:
[`docs/superpowers/specs/2026-12-01-attendance-report-design.md`](../docs/superpowers/specs/2026-12-01-attendance-report-design.md).

It reads Monday and **never writes it**, and it stores nothing: every Count reads the boards live.

Status: **deployed** in the sandbox (by CI) and in production (by hand, since 2026-12-11), behind Access.

## What staff see

Pick From / To dates and either

* **Classes on the Education Tracker**, with funder checkboxes (VTA, SMCTA, SRP, Lyft, Other or
  none). A class is an Events item linked from a tracker row (Status not Canceled); its funder is
  the row's Funder. All funders checked = the whole Bike Education program.
* **Events by Program** (Public, Private, Group Rides, …), for counts beyond classes.

Count shows unique **attendees** (checked in) and unique **registrants** (registered, checked in or
no-show), the check-in and registration totals and number of events (to compare with the tracker's
numbers), how many rows had no email and no People link, a breakdown by funder and by home zip, and
the list of events counted. No names or emails ever reach the page.

## How a person is counted

eventbrite-sync links a registration to People **by email alone**, so children registered under a
parent's email all link to the parent. A person is therefore the *household* (the People link, else
the email; an email seen on a linked row joins that household) **plus the attendee's name**,
normalized. Two names under one email are two people. A row with a blank name joins the
household's only named person; a row with no link and no email is its own person and is reported.
"Sam" and "Sam Lee" under one email count as two. Rules and tests: `src/count.ts`.

## Data coverage

* The Events board has almost nothing before 2025-10-23. `eventbrite-sync/scripts/backfill-classes.mjs`
  lists and loads the VTA and SMCTA classes from before then (its README, "Backfill"); add their tracker rows after it.
* The tracker starts 2026-09-28. `scripts/backfill-tracker.mjs` fills in tracker rows for older
  classes (below). A tracker row that isn't linked to its Event counts nothing.
* A class where nobody took check-in has no attendees, only registrants.

## Backfilling the tracker

```sh
# Dry run: proposes one row per past Public/Private event with no tracker row, funder from the
# name ("(VTA)", "VTA and SVBC", "(Commute.org TA C/CAG)" → SMC, "(SRP)", "Lyft…"). Writes nothing to Monday.
node ../scripts/keychain-env.mjs run --env production -- node scripts/backfill-tracker.mjs --config config/svbc.json --from 2025-01-01 --to 2026-09-27 --out review.tsv
# Staff review review.tsv: `create` rows are created; change to `skip` (or `skip` to `create`
# with a funder) as needed. Then:
node ../scripts/keychain-env.mjs run --env production -- node scripts/backfill-tracker.mjs --config config/svbc.json --apply review.tsv
```

Rows go to the tracker's Archived group with Status Archived. **First turn off the tracker's "When an item is created"
automation**, and turn it on again after: it adds six or seven setup to-dos to each new row, assigned to staff, and sets
Status back to Planning (on 2026-12-22, 385 to-dos on 62 past classes had to be archived).

Then run `eventbrite-sync/scripts/backfill-tracker-numbers.mjs` (its README, "Backfill"): the funder reports count a class
only when its row has numbers and an Event Type. This page needs only the row and its link.

Re-running is safe: an event already linked from a tracker row is skipped. eventbrite-sync's tracker sweep ignores rows dated before its
`startDate`, so it leaves these alone.

## Build shape

Hono Worker with static assets (`runWorkerFirst`), copied from `member-map`: per-IP rate limit,
then the Cloudflare Access JWT check on every request, then `GET /api/options` and
`POST /api/count` (JSON, same-origin). Monday through `monday-auth`'s `ReadOnlyToken` and the shared
`src/monday/graphql.ts` copy. Board and column ids in `config/svbc.json` / `config/sandbox.json`
(the same ids as eventbrite-sync's `attendeeSync`), held apart by `config/split.test.ts`.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run typecheck
pnpm run dev            # needs ACCESS_DEV_BYPASS=1 in .dev.vars to open on localhost
```

## Provisioning

1. Cloudflare Zero Trust → Access → Applications: a self-hosted application "SVBC Attendance
   Report" for `attendance.bikesiliconvalley.org`, policy: emails ending `@bikesiliconvalley.org`
   (and "SVBC Attendance Report (sandbox)" for `attendance.sandbox.bikesiliconvalley.org`).
2. Put each application's AUD tag in `access.aud` of `config/svbc.json` / `config/sandbox.json`.
   Until then the Worker answers 403 to everything.
3. Deploy: CI deploys the sandbox from `main`; production by hand, `pnpm run deploy`.
