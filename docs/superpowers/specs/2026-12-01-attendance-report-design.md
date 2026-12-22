# Unique attendees report — design

**Status:** Decided 2026-12-10. Staff answered the 2026-12-01 sketch's questions (Kendra, in the
Box note "DRAFT - Counting unique event attendees (for review)"); David chose the Education
Tracker as the list of classes and asked for a tracker backfill. Built as `attendance-report`.

## The ask

Pick a date range and a kind of event and see **how many different people** came. Someone at three
classes in the range counts once. Mostly for reporting: classes by funder for the VTA and SMCTA
grant reports, and the whole Bike Education program for the Impact Report.

## Staff answers (2026-12-10) and what they decide

| Question | Answer | Decision |
|---|---|---|
| Which events are classes? | ~95% Public, ~5% Private (e.g. SRP's, not on Eventbrite). Public also holds the Summit, Pledge to Ride and parties. | Program can't say what a class is. **A class is an Events item linked from an Education Tracker row**; its funder is that row's Funder. |
| Does attended mean checked in? | Yes; unchecked classes count nobody. Registrants too if possible. | Show **unique attendees** (Attended) and **unique registrants** (Registered, Attended, No Show) side by side. |
| Families under one email? | Two names under one email are two people. | A person is **household + name** (below). |
| How far back? | 2025 forward; Deanna may want prior grant periods. | Back to 2023 for VTA and SMCTA classes (decided 2026-12-21). See "Data coverage". |
| List or number? | Just the number. | No CSV, no names on the page. The events list (no people) stays. |
| Breakdowns? | By funder, by overall program, and zip. | Funder and zip breakdowns. |

Not taken up: Cherie's existing report that "pulled almost everything". Which one it is is still
to be found out; the funder-report docs (`scripts/funder-report.mjs`) are a candidate.

## Data coverage (checked 2026-12-10)

- Events board: 246 events dated 2025 or later, but only one before 2025-10-23. Jan–Oct 2025
  isn't in Monday. Filling it means importing those Eventbrite events and registrations first.
  **Decided 2026-12-21 (dwk): import them.** Monday is the system of record, and the funder reports
  need the old data: SMCTA classes from January 2025 and VTA classes from 2023. This no longer waits
  on Deanna. `eventbrite-sync/scripts/backfill-classes.mjs` lists and loads them; then the tracker
  backfill below, run for the same dates, adds their rows.
- Education Tracker (board 18433254640): 41 rows, the earliest dated 2026-09-28. Funder labels
  VTA, SMC (shown as SMCTA), SRP, Lyft, Other; an empty Funder reads Other. Several recent rows
  aren't linked to their Event yet and count only once linked.
- Some tracker rows aren't classes (tabling, the LCI Seminar, a Lyft social ride, repair clinics
  linked to a "Volunteer:" listing). The page lists every event it counted so staff can see them;
  removing a row from the count is a tracker edit, not a page setting.
- **Backfill:** 49 classes from 2025-10 to 2026-09 (28 VTA, 21 SMCTA by name; 25 more Public
  events to check by hand) are on Events with "(VTA)" and similar in
  the name and have no tracker row. `attendance-report/scripts/backfill-tracker.mjs` proposes one
  tracker row per such event (date, name, funder, link) as a review file; staff approve it; only
  `--apply` with the approved file creates the rows, in the tracker's Archived group. The
  eventbrite-sync tracker sweep skips rows dated before its `startDate`, so it won't overwrite them.

## What staff see

```
 Unique attendees
 From [2026-01-01]  To [2026-12-31]
 Count  (•) Classes (Education Tracker)   Funder [x] VTA [x] SMCTA [x] SRP [x] Lyft [x] Other
        ( ) Events by Program             Program [x] Public [ ] Private [ ] Group Rides …
                                                                     [ Count ]
 ─────────────────────────────────────────────────────────────────────────────
  212 unique attendees (checked in)       301 unique registrants
  264 check-ins across 31 events          402 registrations
    3 rows with no email and no People link, each counted as its own person

  By funder     attendees  registrants      By zip    attendees  registrants
  VTA                 160          230      95112            14           19
  SMCTA                41           55      …
  (A person in two funders' classes counts once in each, so the rows can add up to more than the total.)

  ▸ Events counted (31) — date, name, funder, check-ins, registrations
```

## How it counts

1. **Events.**
   - *Classes:* Education Tracker rows (skipping Status Cancelled) whose Funder is one of those
     checked; the Events items they link to. An event linked from two rows takes both funders.
   - *By Program:* Events items whose Program is one of those checked.
   - Either way: the Events Date (a Pacific calendar day) inside the range, and Event Status not
     Canceled (the Events label is spelled with one l; the tracker's Status is "Cancelled").
2. **Rows.** Event Registrations rows linked to one of those events, Role not Volunteer.
   Attendance Attended counts for attendees; Registered, Attended and No Show for registrants;
   Canceled never.
3. **A person.** eventbrite-sync links a registration to People **by email alone**, so a parent's
   two children both link to the parent's People item. The link can't be the person by itself.
   - **Household:** the People link's item id; otherwise the lowercased email; an email that also
     appears on a linked row takes that row's household. No link and no email: the row is its own
     person (the "no email" line).
   - **Name:** the attendee name, lowercased, accents and punctuation removed, spaces collapsed.
   - **Person = household + name.** A blank name counts as one more person in that household
     only if the household has no named person; otherwise it joins the household's only named
     person if there is exactly one, or stays separate.
   - Known limit: "Sam" and "Sam Lee" under one email are two people.
4. **Zip:** a person's zip is the one on their latest registration that has one; "no zip" otherwise.

## Build shape

`attendance-report`, a Worker copied from `member-map`'s shape:

- **Access:** a Cloudflare Access application on `attendance.bikesiliconvalley.org` (sandbox
  `attendance.sandbox.bikesiliconvalley.org`), checked again in the Worker (`access.*` in config;
  an empty `aud` refuses everything until the operator creates the application). `workers_dev: false`,
  assets with `run_worker_first`.
- **Monday:** `monday-auth`'s `ReadOnlyToken`; a copy of `graphql.ts` in the CI roster. Reads only,
  so no write switch (not in `IN_SCOPE`).
- **Live, nothing stored:** each Count reads the tracker (tens of rows), the Events items by id or
  by Program, and Event Registrations paged at 500 with only the six columns it needs. No D1, KV or
  cron. Logs carry counts only.
- **API:** `POST /api/count` (JSON body, same-origin, the member-map CSRF guard); the page is static.
- **Config:** `config/svbc.json` and `config/sandbox.json` hold board and column ids (the same
  ones as eventbrite-sync's `attendeeSync`), funder display names, Program labels and Access;
  `config/split.test.ts` keeps them apart.

## Not doing

- Writing counts to Monday; Volunteers-board sign-ups; importing past events other than VTA and SMCTA classes;
  county (waits on `homeCountyColumn`).
