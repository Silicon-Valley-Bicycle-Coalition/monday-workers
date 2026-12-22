# Event update emails — design

**Date:** 2026-12-10
**Worker:** `eventbrite-sync` (class email routes), then the send page (Apps Script, private
`monday-migration` repo)
**Builds on:** `2026-11-03-class-emails-from-monday-design.md`

> **Changed 2026-12-22:** an update now goes to everyone still Registered, not only to people whose
> reminder was sent. Staff changed a class time a month ahead, before any reminder, and the update had
> nobody to go to. An update doesn't use up a person's reminder. The audience rules below are the
> original ones; the current ones are in the `eventbrite-sync` README, "Who gets each email".

## Why

After an event's reminder has gone out, the location or the weather plan sometimes changes, and
staff need to tell the people coming. Today they can't: the ledger allows one reminder per person
per event, by design, so a double click or a second staff member can't email anyone twice.

## What

A fourth event email kind, **Event update** (`update`), beside Reminder, Thank-you and Missed-you,
that can be sent more than once per event: Update 1, Update 2, … Each update reaches each person at
most once, with the same claim → send → result → release flow as the other kinds.

- **Audience:** the event's audience (Participants, or Volunteers on a volunteer event, as today)
  whose **reminder was sent** (a `sent` reminder ledger row) and who are **still Registered**. One
  email per address, first registration wins, as for the other kinds. A late sign-up with no
  reminder gets the normal reminder instead, written with the new details by staff.
- **When:** same Eventbrite status allowlist as every kind (`live`, `started`, `ended`,
  `completed`). Refused once the event has **ended** (not when it starts, unlike the reminder), and
  refused with no end time.
- **Numbering:** each update has a number, starting at 1. A claim is accepted only for the latest
  update or the next one (latest + 1). Starting a new update is a deliberate act on the page
  ("Start a new update"); a reload or a double click can't. Older updates can't be reopened.
- **After a send:** the Monday update on the Events item and each person's timeline entry say
  "Event update N" (e.g. "Event update 2 for Learn to Ride"). No follow-up write: Attendance and the
  People link are untouched.

## Goals / non-goals

- Goal: staff can tell everyone who has been reminded about a change, as many times as needed,
  until the event ends.
- Non-goal: changing how reminders, thank-yous or missed-yous behave. Their ledger rows, refusals
  and audiences are unchanged.
- Non-goal: automatic sends (e.g. on an Eventbrite venue change). Staff decide and write each one.
- Anti-goal: any path where a reload, retry or second tab emails someone the same update twice.

## Approaches

- **A. An update number in the existing ledger (chosen).** `class_email_recipients` gains a
  `round` column, key (event, kind, round, registration). Existing rows become round 0, so the
  other kinds are unaffected. Costs one migration that rebuilds the table (SQLite can't change a
  primary key in place).
- B. Number in the kind string (`update:2`). No schema change, but every route, label and
  validation parses kinds, and the kind set stops being closed. Rejected: cheap now, messy forever.
- C. A separate table for updates. Isolates the old kinds, but duplicates claim/resolve/release
  and their race protection. Rejected.

## Design

**Migration `0005_class_email_rounds.sql`:** create the new table with `round INTEGER NOT NULL
DEFAULT 0` and `PRIMARY KEY (event_id, kind, round, registration_item_id)`, copy rows in with
round 0, drop the old table, rename. Applied before the deploy that reads it (the CI pending
migrations check holds the production deploy until then).

**Ledger (`db/classEmails.ts`):** `ClassEmailRow` gets `round`; `claim`, `resolve`, `resolveMany`
and `release` take a round (0 for the other kinds). The SQL conditions add `round = ?`.

**Planning (`classEmails/plan.ts`):** `planKind('update', …, round)` uses ledger rows for that
round only. Eligible: Registered, in the audience, with an address that has a `sent` reminder row
(matched by registration, then address). Refusal: status allowlist, then no end time, then
`now >= endsAt`.

**Routes (`classEmails/routes.ts`):**

- `GET` adds `kinds.update` for the *next* update (recipients = everyone eligible) and
  `updates: [{ number, sent, unresolved }]` for each update so far, with `latestUpdate` (0 when
  none).
- `claim`, `result`, `release` accept `{ kind: 'update', update: N }`. `update` is required for
  `kind: 'update'` and refused for the other kinds. `claim` refuses unless `N` is `latest` or
  `latest + 1` (400 with a plain reason), and `latest` is re-read from the ledger at claim time.
  Claiming `latest` hands out only people that update hasn't reached, so a half-finished update
  can be finished.
- The Events-item update reads "Event update N, "<subject>". Sent by … to … people." Release says
  "Event update N".

**Queue message and timeline (`consumer/processClassEmail.ts`):** the `class-email` message
carries `update` for this kind; the timeline summary is "Event update N for <event>. Sent by …".
No follow-up step for `update`, as for `reminder`.

**Text:** `KIND_LABEL.update = 'Event update'`.

**Docs:** the eventbrite-sync README's routes table and "Who gets each email" section.

## Left to the builder

- Exact wording of refusals and the GET shape's field names, within the above.
- Test coverage: ledger round isolation, plan eligibility and refusals for `update`, claim's
  latest/latest+1 rule (and the race of two tabs starting the same new update: the key gives one
  of them each person), migration keeps existing rows as round 0.

## Second half, separate change

The send page (Apps Script, `monday-migration`): an "Event update" choice that shows the earlier
updates, a "Start a new update" button that claims `latest + 1`, and a way to finish the latest
one. Built after this Worker change is in the sandbox.
