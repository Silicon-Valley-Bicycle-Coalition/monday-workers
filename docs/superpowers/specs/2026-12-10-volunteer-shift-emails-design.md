# Per-shift volunteer emails and times (Volunteers board)

Status: approved 2026-12-10. Date: 2026-12-10. Size: project (two repos: this one and the private
`monday-migration`, which holds the send page's Apps Script source).

## Why

A Bike Parking event's Eventbrite listing sells several ticket types, one per role (Shift Lead,
Valet, …), and each role works different hours and has different duties. Today the send page
("SVBC Event Emails") sends one email to every volunteer on a listing, filling `{{Start Time}}` and
`{{End Time}}` from the whole listing. So everyone gets the same arrival time and the same
instructions. Staff want each role to get its own email with its own start and end and its own
duties. They also want that role's real length to be the volunteer's Hours, which feeds the
member portal's volunteer totals and organizations' year-end statements.

## Goals

- The coordinator sets a start and end per ticket type, on the Volunteers rows, in Monday.
- The send page can send to one ticket type at a time, filling that role's times into the draft.
- A Completed sign-up's Hours is its own shift's length when the row has times.
- The times show in **Upcoming by event**, so staff can see who works when.

## Non-goals

- A new board or subitems for shifts (considered; see Approaches).
- Sending anything automatically. The coordinator still writes, tests and sends every email.
- Storing duties in Monday. Each role's duties live in its own Gmail draft.
- Changing how Hours is filled for rows without times, or recomputing Hours already written.
- Eventbrite-side changes (ticket descriptions, timed-entry slots).

## Anti-goals

- The sync overwriting a time the coordinator set.
- A role getting another role's times, or an email going out with times that are ambiguous.
- Breaking today's send flow for events with one ticket type or for classes.

## Approaches

| | Approach | Outcome |
|---|---|---|
| A | Coordinator enters times on a separate screen per send (send page) | Rejected: times live only in the email, are retyped for each kind, and never reach the board or Hours. |
| B | Times stored in Monday | **Picked** (David, 2026-12-10). |
| B1 | A new Shifts board (event × ticket type), linked and mirrored onto Volunteers | Rejected: one more board for staff to learn. |
| B2 | Subitems on Events items | Rejected: subitems are a hidden second board, clumsy to mirror or filter. |
| B3 | **Times on the Volunteers rows themselves**, keyed by the existing 🔒 Shift (ticket type) column | **Picked** (David, 2026-12-10). No new board; times sit on the rows staff already use. Cost: a change after sign-ups means re-editing those rows, and rows in one Shift can disagree (handled below). |

## Design

### Monday: Volunteers board

- Two new **Hour** columns, **Start Time** and **End Time**, editable by staff (no 🔒, not in
  `MARKED_COLUMNS`). Config: `attendeeSync.volunteers.startTimeColumn` and `endTimeColumn`, both
  optional like `shiftTimeColumn`: a placeholder id writes and reads nothing, so a deploy can come
  before the columns. *(My call: Hour columns batch-edit well, and the page needs start and end
  separately.)*
- 🔒 **Shift Time** stays as it is, as the listing's own time.
- Volunteers is not People, so the People (Historical) column rule doesn't apply. The donation form
  isn't involved.
- Views: `setup-volunteers-board.mjs` creates the columns and adds them after Shift in a newly made
  Upcoming by event. Production views get them by hand: Upcoming by event, Completed by event, Recent
  events.

### Staff flow

1. When sign-ups are in, the coordinator opens Upcoming by event, filters or groups by Shift, selects one
   ticket type's rows and batch-sets Start Time and End Time. Repeat per ticket type.
2. Write one Gmail draft per role, with that role's duties and the existing placeholders
   (`{{Start Time}}`, `{{End Time}}`, `{{Arrival Time}}`, …). Existing drafts keep working.
3. On the send page, choose a Shift (or **All shifts**, today's behaviour), check the recipients and
   times, choose the draft, test, send. Repeat per Shift.

### Sync (eventbrite-sync, `processVolunteer.ts`)

- **New Volunteers item:** if other rows with the same Eventbrite Listing and the same Shift have
  times (see "Which rows count"), and they all agree, copy them. Otherwise leave Start Time and End
  Time blank. The sync never writes the listing's own time into them, so a set time always means the
  coordinator set it (directly or by copy), and 🔒 Shift Time still shows the listing's time.
  *(My call, from the builder check: filling the listing's time would have quietly moved almost every
  new row off the whole-event Hours rule.)*
- **Existing item:** never writes Start Time or End Time.
- **Hours:** when a sign-up becomes Completed and Hours is blank (unchanged rule), and the row has both
  Start Time and End Time (that is, the coordinator set its role's times), Hours = End − Start. An End at or before Start is taken to cross midnight
  (+24 h), still capped at `volunteerHoursCapPerDay`. Without both times, the current whole-event rule
  applies. Hours already present is never overwritten.
- Hour columns hold only a time of day. The date is the listing's Pacific start date. A role running
  past midnight uses the cross-midnight rule above. A multi-day listing (rare for volunteers) is out of
  scope: rows on one keep today's rules by leaving the times blank. *(My call.)*
- `scripts/backfill-volunteer-hours.mjs` gets the same rule so a replay matches the consumer.

### Worker routes (`/class-emails`)

- `GET /class-emails/:eventId` adds `shifts`: for a volunteer event, each distinct Shift value with its
  recipient count, its Start/End when every row in it agrees, or `conflict: true` listing the distinct
  times when they don't. Rows with a blank Shift form a "(no ticket type)" group.
- `claim`, `result` and `release` take an optional `shift`. With it, the audience is only rows whose
  Shift matches exactly, and `fields.Start Time`, `End Time`, `Arrival Time` and the Spanish time
  fields come from that Shift's row times (the listing's when the Shift has none). A `claim` for a
  Shift in conflict is refused with a message naming the Shift.
- **Refusals with a Shift that has times** use that Shift's start and end instead of the listing's:
  a reminder is refused once the Shift has started, thank-you and missed-you until it has ended, and
  the "nobody checked in" guard counts only that Shift's rows. A Shift with no times uses the
  listing's, as today. *(My call: a later role can still be reminded after an early role starts.)*
- Without `shift`, behaviour is unchanged.
- **One email per address per kind per Shift.** Someone with two roles gets each role's email. Ledger
  rows stay keyed by registration, so no migration is needed. The "already claimed" check compares
  addresses only within the same Shift. Without `shift`, the current per-event rule stands.
- Missed-you still skips an address that attended on any registration of the event.
- Non-volunteer events: `shift` is refused (400). Classes are unaffected.
- The Events-item update names the Shift when one was used.

### Which rows count

For the sync's copy and the route's agree-or-conflict check, a Shift's times come from its rows that
are not Canceled and have both Start Time and End Time. Blank rows (older ones, or ones not yet
edited) and half-set rows don't cause a conflict: on a per-Shift send they get the Shift's agreed
times, and the page lists how many rows in the Shift are blank or half-set so the coordinator can fill
them in. A conflict is two or more different (start, end) pairs among the counted rows. *(My call.)*

A Shift is a Shift value within one Eventbrite Listing. Bike Parking uses both layouts: one listing
with a ticket type per role, and same-named listings per shift on one day that Upcoming by event
merges into one section. So the staff guide says to filter that section by Eventbrite Listing as well
as Shift before batch-setting times, and the setup script adds the Eventbrite Listing column to the
new view. The send page is already per listing. *(My call.)*

### Send page (Apps Script, `monday-migration`)

- A Shift picker (default **All shifts**) filled from `shifts`, showing each Shift's times or its
  conflict. The picked Shift is passed to claim/result/release, and the recipient list and field
  preview reload for it.
- Preview-then-test stays per draft and per Shift: changing the Shift resets the test gate.

## Rollout

Sandbox v4 first: create the columns, config ids, deploy, sign up test attendees on two ticket
types of one listing, set times, send a reminder per Shift to the sandbox recipient, complete one, and
check Hours. Then production after the operator's go-ahead: columns, config, deploy the Worker, then
redeploy the Apps Script page. The writes switch stays as it is. No email is sent by any step except
the coordinator's own test sends.

## Known limits

- Times set after some sign-ups don't reach rows created earlier by the sync, but a per-Shift send
  still fills them from the Shift's agreed times, and Hours on a blank row uses the whole-event rule.
- A batch edit made without filtering by listing can give one listing's rows another's times. The
  per-listing send page won't see that as a conflict.
- A ticket type renamed in Eventbrite after times are set starts a new Shift group for new sign-ups.
- Hours is written once, so a time corrected after completion needs Hours corrected by hand.

## Left to the builder

Column ids, helper names and files, test layout, the exact shape of `shifts` in the GET response,
and how the page lays out the picker.
