# UAT script: DTD sync

**Status 2026-12-16: not testable yet.** The sandbox Worker is deployed and the sandbox DTD Sync
board exists, but the From DTD webhook is not subscribed. Run this after the operator steps in
[`dtd-sync/README.md`](../../dtd-sync/README.md), "Operator setup", Sandbox. The link to the sandbox
DTD Sync board is the one printed by `setup-columns.mjs` (`dtdSyncBoard.boardId`).

## What it does

Double the Donation (DTD) finds a donor's employer and tells us whether it matches gifts. Once a
week the system creates an item on the DTD Sync board asking you to download DTD's Donations records
and drop the file on it. It then reads the file and writes each donor's match status and employer
back onto the gift and the person in Monday. SVBC does not send gifts to DTD (its API costs about
$5,000 a year, so the system makes no DTD calls); donors outside Funraise are emailed by SVBC's own
post-gift email once that is switched on, which has its own test.

It writes to Monday only. It never touches DTD, and nothing you do here changes anything in DTD.

## Set up the test

1. Pick a gift on the sandbox Donations board that came through Funraise (it has a Funraise ID) and
   whose donor's email and amount match the same gift in DTD. Note its Funraise ID.
2. Get a DTD export file to drop: in DTD, Donations, last 90 days, **CSV Download**. It should
   contain that gift's row (Identifier = the Funraise ID).
3. The sandbox has no weekly schedule. Ask the development team to run the weekly step once (they
   set the cron by hand and restore it), or to tell you when the item has appeared. For them: the
   cron must be set to exactly `0 15 * * 2` (`runCron` dispatches on exact strings, so any other
   expression does nothing), and it only fires on a Monday at 15:00 UTC.

## Try it

1. On the **DTD Sync** board an item named `DTD sync <today's date>` has appeared.
   - [ ] It is assigned to the owner, and the owner got a Monday notification.
   - [ ] Status is **Waiting for export**.
   - [ ] The item has one note telling you to open Donations in DTD, pick the last 90 days, download
     the CSV and drop it in **From DTD**.
   - [ ] There is no file in any column.
2. Run the weekly step a second time. No second item, no second note, and Status is unchanged.
3. Drop the DTD export on the item's **From DTD** column. Within a couple of minutes:
   - [ ] Status becomes **Done** and the item has a note with counts.
   - [ ] The gift you picked has **Match Status**, **DTD Status (raw)** and **Match Company** filled once DTD has identified the
     employer (they may read `Identifying employer` at first).
   - [ ] The donor on People shows **DTD Company** (if DTD found one).
4. Drop the **same file** again. Nothing changes and no error appears.
5. Drop a file that isn't a DTD export (any other CSV) on a new item's From DTD column, or on the
   item again.
   - [ ] Status becomes **Needs review** and the note says what is wrong, in plain words.
6. Drop a file on any other column. Nothing should happen (only From DTD is watched).

## Check the notes

Read each note aloud to someone who doesn't know the system. Is it clear what happened and what, if
anything, they should do? Anything that reads as jargon is a bug to report.

## Don't report these

- Records DTD holds for older gifts, or for donors who are organizations, are counted in the note as
  "not matched to a gift yet"; that is deliberate.
- The note never lists donor names or emails. That is on purpose.
- The weekly item is created Monday morning Pacific time; testing on another day needs the
  development team to run the step.

---

*Engineers: [`dtd-sync/README.md`](../../dtd-sync/README.md) has the file formats, the matching and
ownership rules and the setup; staff steps are in
[`docs/runbooks/dtd-weekly-sync.md`](../runbooks/dtd-weekly-sync.md).*
