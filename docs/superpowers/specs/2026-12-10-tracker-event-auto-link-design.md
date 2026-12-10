# Tracker event auto-link and dated event names — design

> **Status (2026-12-10):** Part 1 (auto-link) was built separately and merged first as PR #334
> (`src/tracker/link.ts`, migration 0006). This branch ships Part 2 (dated names) plus two matching
> fixes to that auto-link: a part-number guard and the every-word rule. The rest of this document
> is the original design and is not updated for either.

2026-12-10. Worker: `eventbrite-sync`. Builds on
[`2026-11-04-event-counts-design.md`](2026-11-04-event-counts-design.md) (the tracker sweep).

## Why

Bike Education staff link each row of the Bike Education Lifecycle Tracker (board 18433254640) to its
Events item through the **CRM Event** column. Classes repeat every year under the same Eventbrite
name, so the link picker's search for "winter biking" lists every Winter Biking event with nothing to
tell them apart. Staff can't find the current event, and until a row is linked the sweep writes it no
totals and its event no Grant.

## Goals

1. **Auto-link:** the hourly tracker sweep fills an empty CRM Event link when exactly one event fits
   the row.
2. **Dated names:** every Eventbrite-synced Events item is named `YYYY-MM-DD <Eventbrite name>`
   (Pacific start date), so a hand search in any connect column shows which year's event is which.
   The tracker already names rows this way (`2027-03-04 Smart Cycling Part 1 (VTA) - in-person`).

## Non-goals

- Linking anything other than the tracker's CRM Event column.
- Renaming Events items that have no Eventbrite ID (Salesforce-only campaigns, hand-made items).
- Creating Events items or Eventbrite listings from tracker rows.

## Anti-goals

- Overwriting or removing a link a person made.
- Re-adding a link a person removed.
- Guessing between several plausible events. An unclear row stays unlinked and is reported.
- Showing the date twice on donor-facing pages (member-portal shows the event's date beside its name).

## Approaches considered

1. Auto-link in the hourly sweep: no staff effort, reuses what the sweep already reads.
2. Date in Events item names: fixes the picker everywhere, but renames every Eventbrite event in the
   CRM, and staff still link by hand.
3. **Both (chosen by David, 2026-12-10).** Auto-link handles the clear cases; dated names make
   the remaining hand links, and every other connect column to Events, easy to pick.

## Part 1: auto-link

Runs inside `sweepTracker` (`src/tracker/sweep.ts`), before qualification, so a link made this run
gets its totals and Grant the same run (or the next, if simpler; builder's call).

**Rows considered:** CRM Event empty; Status not in `skipStatusLabels`; Date set and on or after
`tracker.autoLink.startDate` (config, default to `tracker.startDate`, 2026-11-24, so finished
history isn't touched).

**Candidate events:** active Events items with an Eventbrite ID, Program not in `volunteerPrograms`,
Event Status not Canceled, whose Date ≤ row Date ≤ End (End blank = Date only). That is the same
date rule `qualify()` applies, so a link the matcher makes always qualifies. An event already linked
from another row stays a candidate: as in the 2026-11-04 design, several rows may share one event
(a multi-day listing with a row per session).

**Choosing** (every rule below is about one row; *score* is defined after the list):

- Score each candidate. A candidate scoring zero is dropped, **even when it is the only one**: a class
  row planned before its listing exists must not grab an unrelated public event on the same day,
  because a wrong link feeds wrong totals and Grant into the funder reports.
- Of what's left, link the top scorer if it strictly beats the next one.
- A tie on name is broken by modality: the row's **Modality** dropdown (`dropdown_mm7qtt3x`,
  in-person / virtual) against the event being online (its Venue and Address are both blank, which is
  how `mapEvent` leaves an online event). The column is optional in config. Still tied: no link.
- Two unlinked rows with the same Date choosing the same event in one run: link neither and warn.
  That's probably a duplicate row.
- None left, or a tie: leave the row. If it had at least one candidate on its date, add it to the
  daily warning at the check hour (`row <id>: N events on <date>, none chosen`). Rows with no
  candidate at all are normal (planned months ahead) and not warned about.

*Score:* word overlap between the event's Eventbrite name and the row's **Event** label
(`color_mm7n9qdc`, e.g. "Smart Cycling Part 1"), falling back to the row name with its leading date,
`(Funder)` and `- modality` stripped when the label is blank. Case, punctuation and digits-as-words
normalized ("Part 1" ≈ "1"). Stop-words ("the", "and", "a", "bike", "biking", "class") don't count;
builder to tune the list against real names on the board.

**Never re-add a removed link.** A new D1 table (migration 0005) records each `(tracker row, event)`
pair the sweep has *seen* linked, whoever made it, with who made it (`worker` or `person`). Each run
adds pairs it sees for the first time (D1 writes only on new pairs). The Worker never auto-links a
pair already in the table, so a link a person or the Worker made and someone then removed stays
removed. It may still link a different event that becomes the sole fit.

**Safety:**

- Honors the write switch like the rest of the sweep: `off` plans and logs, `hold`/`unknown` skips.
- Re-reads the row just before writing; writes only if the link is still empty.
- At most `tracker.autoLink.maxPerRun` links per run (config, start at 10); the rest wait an hour.
  Guards a first run or a bulk paste from linking dozens of rows in one go.
- `tracker.autoLink` set to `null` turns Part 1 off.

**Reading events:** the sweep reads only linked events today. Auto-link needs the Events items dated
inside the window of unlinked rows: query by the Date column, or page the board and filter (about
240 items today). Builder's call.

## Part 2: dated Events item names

**Format:** `YYYY-MM-DD <Eventbrite name>`, the date being `classDate` (Pacific start day) that
`mapEvent` already computes. No date (rare) means the bare name.

**Changes in `eventbrite-sync`:**

- `mapEvent` returns the dated `itemName`; `eventName` stays the bare Eventbrite name. Everything
  that uses `eventName` (the Volunteers Job column, class emails, eventFacts) is unchanged.
- `eventHours.ts` finds sibling volunteer shifts by item name + Date. Switch its Monday lookup to the
  Date column alone and keep the existing Eventbrite name check (`m.eventName === own.eventName`),
  so it no longer depends on how items are named.
- Anything else in the repo that finds an Events item by `name` must be checked; builder to grep.

**Changes elsewhere:**

- `member-portal` shows a donor's events as name plus date. Strip a leading `YYYY-MM-DD ` from the
  event name there (`member-portal/src/monday/client.ts`, the `eventName` in the registrations read).
- `nearby-search` shows the event name to staff; the dated name is fine.

**Existing items:** a new one-off script (`eventbrite-sync/scripts/date-event-names.mjs`), dry run by
default, `--apply` to write, `--config config/<env>.json`. It renames every active Events item with
an Eventbrite ID to `<Date> <current name>` unless the name already starts with a date. It reads the
Date column, not Eventbrite, so no API calls there. Run in the sandbox, then production, right after
the deploy. Until it runs, an item keeps its old name until its next Eventbrite update.

**Registration and Volunteers item names** (`{buyer} - {event}`) come from the Eventbrite order, not
the Events item, so they don't change.

## Rollout

1. Sandbox: deploy, run the rename script with `--apply`, check the rehearsal tracker
   (18441450135) links a seeded row with one same-day event and refuses a tie.
2. Production: deploy, run the rename script, watch the first hourly run's log (`linked N`, warnings).
3. Tell Bike Education staff: CRM Event fills itself in once the Eventbrite listing exists and its
   date matches the row; a row with several same-day events still needs them, and the picker now
   shows dates.

## Left to the builder

- Exact scoring and normalization, within the rule above; unit tests on real names from the board.
- Whether links made this run are qualified this run or next.
- How the Events window is read.
- Log and warning wording, the D1 table's shape.
- Docs: `eventbrite-sync/README.md` ("Class totals on the tracker"), `docs/manual/workers/eventbrite-sync.md`.
