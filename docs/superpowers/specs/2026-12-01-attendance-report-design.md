# Unique attendees report — design sketch

**Status:** Sketch for discussion with staff (2026-12-01). Nothing built. The open questions below
need answers before an implementation plan.

## The ask

Staff want to pick a date range and a type of event (for example classes) and see **how many
different people attended**. Someone who came to three classes in the range counts once.

## Why Monday can't do this alone

The data is already in Monday. Event Registrations has one row per attendee: Attendance, the
Event link, the People link (Attendee) and Attendee Email. The Events board has the event Date and
Program. A view can filter to Attended rows in a Program and a date range, but it counts **rows**.
Monday has no distinct count, and a dashboard number widget can't do one either. The Education
Tracker's Registered, Checked in and No-shows numbers are per event, so adding them up across
events counts repeat attendees more than once.

## What staff see

A staff-only page behind Cloudflare Access, the same way the Member Map is protected:

```
 Unique attendees
 ┌──────────────────────────────────────────────────────────┐
 │ From [2026-01-01]  To [2026-11-30]                        │
 │ Program  [x] Public  [ ] Private  [ ] Group Rides  …      │
 │ Count    (•) Checked in   ( ) Registered (incl. no-shows) │
 │                                         [ Count ]         │
 ├──────────────────────────────────────────────────────────┤
 │  412  unique people                                       │
 │  587  attendances across 38 events                        │
 │    9  attendances with no email or People link (each      │
 │       counted as its own person)                          │
 │                                                           │
 │  ▸ Events counted (38)     — name, date, attended count   │
 │  ▸ Download CSV            — one row per unique person    │
 └──────────────────────────────────────────────────────────┘
```

The headline is the unique count. The attendance and event totals are shown beside it so the
number can be checked against the Education Tracker. The unmatched line makes the weakest part of
the count visible instead of hiding it.

## How it counts

1. **Events in range:** Events items whose Date (Pacific day) falls in the range and whose
   Program is one of those selected. Events with Event Status Cancelled are left out.
2. **Attendances:** Event Registrations rows linked to one of those events whose Attendance is
   Attended, or Attended or No Show or Registered when "Registered" is chosen. Cancelled rows are
   never counted.
3. **One person, one key**, tried in this order:
   1. the People link (Attendee) item id;
   2. otherwise Attendee Email, trimmed and lowercased;
   3. otherwise the registration row itself, which goes in the "unmatched" line.

   A row that has a People link and an email counts under the link. Two rows for the same person,
   one with a link and one with only an email, would count twice. To avoid that, an email that also
   appears on a linked row is assigned to that row's person.
4. **Unique people** is the number of distinct keys.

## Build shape

A small new Worker, `attendance-report`, copied from `member-map`:

- **Auth:** a Cloudflare Access application plus a check of the Access JWT in the Worker
  (`access.teamDomain`, `access.aud`, `access.allowedEmailDomain` in config), `workers_dev: false`,
  and a custom domain on the `bikesiliconvalley.org` zone. A sandbox twin points at the sandbox
  boards.
- **Monday:** the `monday-auth` broker's `ReadOnlyToken` entrypoint, plus the shared
  `src/monday/graphql.ts` copy, added to the `monday-graphql-copies` roster.
- **No write switch:** like `member-map`, it only reads Monday, so it stays out of `IN_SCOPE` in
  `check-worker-flags.mjs`.
- **Live query, no stored copy.** On Count:
  1. `items_page` on Events, filtered by Date range and Program (`query_params` rules), returning ids,
     names and dates. That is tens of items a year.
  2. `items_page` on Event Registrations, filtered to the chosen Attendance labels. It returns only
     the Event link, Attendee link and Attendee Email, and is joined to the event ids in the Worker.
     The board also holds the Pledge to Ride 2026 rows (about 2,557) and the Salesforce history,
     so this means paging through a few thousand rows at 500 a page. If that turns out too slow or
     too costly in complexity, there's a fallback: read each event's Registrants link instead
     (`linked_items`), which only works for events that have one.
- **Nothing personal at rest:** the Worker keeps no cache. The CSV is built for that request and
  holds name, email and attendance count per person. Logs record counts only (the
  `check-log-safety` rule applies).
- **Config** (`config/svbc.json`, `config/sandbox.json`): board ids, the column ids already in
  `eventbrite-sync/config/*.json` `attendeeSync`, the Program labels offered, and the Access
  values. `config/split.test.ts` keeps sandbox and production apart.

About a day of work: Worker and page, tests for the counting rules (including the email-and-link
merge), the Access application, and the sandbox and production deploys.

## Open questions for staff

1. **Which Program means "classes"?** The Program labels are Public, Private, Group Rides,
   Volunteering, Bike Parking and Fundraiser. Are the Bike Education classes Public alone, or
   Public and Private? Does Public include events that aren't classes? If so, we'd need a new
   label or a filter on another column.
2. **Does "attended" mean checked in?** Classes where nobody took check-in count zero. The
   Education Tracker skips those events for the same reason.
3. **Families under one email.** A parent who registers two children under one email, with no
   People link, counts as **one** person. Is that acceptable, or should an email with different
   attendee names count as several people?
4. **How far back?** Rows carried over from Salesforce are on the board. Do they have Attendance
   and a linked event filled in the same way as rows from the Eventbrite feed? This needs checking
   before a range that reaches before 2026-11 is trusted.
5. **Is the list needed, or only the number?** If only the number, the CSV goes and the page
   handles no personal data at all.
6. **Other breakdowns?** Grant (VTA, SMCTA), city or zip are cheap to add while the rows are
   loaded. Only zip is captured on Event Registrations, so county would wait on
   `homeCountyColumn`.

## Not doing

- Writing a count back to Monday. A count for a range nobody has picked yet has nowhere to go.
- Volunteers-board sign-ups. Volunteering events write there, not to Event Registrations. Add it
  only if staff ask.
