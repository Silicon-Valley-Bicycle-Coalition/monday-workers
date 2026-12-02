# UAT script: DTD sync

**Status 2026-12-01: not testable yet.** The Worker is built but not deployed, and the sandbox DTD
Sync board is not created. Run this after the operator steps in
[`dtd-sync/README.md`](../../dtd-sync/README.md), "Operator setup", Sandbox. The link to the sandbox
DTD Sync board is the one printed by `setup-columns.mjs` (`dtdSyncBoard.boardId`).

## What it does

Double the Donation (DTD) emails donors to ask whether their employer matches gifts. DTD gets
Funraise gifts on its own, but event tickets and typed-in gifts reach it only through this sync.
Once a week the system builds a file of those gifts for you to import into DTD, and reads the file
you download from DTD to write each donor's match status and employer back onto the gift and the
person in Monday. DTD's own API would cost an account upgrade, so SVBC does not use it; the two file
moves are by hand.

It writes to Monday only. It never touches DTD.

**Careful:** DTD has no sandbox. Anything you import here goes into SVBC's real DTD account. Use only
staff test addresses (the sandbox file contains no other), the campaign `SVBC Sandbox Test`, and don't
click **Send Emails** unless every address in the import is one of yours.

## Set up the test

1. In the sandbox Donations board, make sure there is a test donor on People with a staff test
   email, and add a test gift for them: Gift Type **Donation**, Status **Received**, Amount, today's
   date, no Funraise ID. Add a second gift of Gift Type **Sponsorship** for the same donor.
2. The sandbox has no weekly schedule. Ask the development team to run the weekly step once (they
   set the cron by hand and restore it), or to tell you when the item has appeared. For them: the
   cron must be set to exactly `0 15 * * 1` (`runCron` dispatches on exact strings, so any other
   expression does nothing), and it only fires on a Monday at 15:00 UTC. Before that, `push.allowEmails`
   in `config/sandbox.json` must list the test donors' addresses; with the default `null` the item
   says **Nothing to send**.

## Try it

1. On the **DTD Sync** board an item named `DTD sync <today's date>` has appeared, assigned to the
   owner, Status **Ready to upload**, with a file in **To DTD** and a note giving the count.
   - [ ] The file lists the Donation gift (Identifier `monday-<item id>`, the test donor's name and
     email) and **not** the Sponsorship gift.
   - [ ] The owner got a Monday notification.
2. In DTD: Data Import/Export, Data Import, **Add New Records**, upload the file, set the time zone
   to **Pacific Time**, import. Open Import History. (Only click **Send Emails** if the file holds
   nothing but your own test address.)
3. In DTD, Donations, last 90 days, **CSV Download**.
4. Drop that file on the item's **From DTD** column. Within a couple of minutes:
   - [ ] Status becomes **Done** and the item has a note with counts.
   - [ ] The test Donation gift has **Sent to DTD** set to today, and **Match Status**, **DTD Status
     (raw)** and **Match Company** filled once DTD has identified the employer (they may read
     `Identifying employer` at first).
   - [ ] The donor on People shows **DTD Company** (if DTD found one).
5. Drop the **same file** again. Nothing changes and no error appears.
6. Next week's step: the same gift is not in the new file, because DTD confirmed it. A gift that DTD
   never confirmed stays in the file.
7. Drop a file that isn't a DTD export (any other CSV) on a new item's From DTD column, or on the
   item again.
   - [ ] Status becomes **Needs review** and the note says what is wrong, in plain words.
8. Drop a file on the **To DTD** column instead. Nothing should happen (only From DTD is watched).
9. Remove the test import in DTD (Import History, Undo) and delete the test gift if you added it just
   for this.

## Check the notes

Read each note aloud to someone who doesn't know the system. Is it clear what happened and what, if
anything, they should do? Anything that reads as jargon is a bug to report.

## Don't report these

- Records DTD holds for older gifts, or for donors who are organizations, are counted in the note as
  "not matched to a gift yet"; that is deliberate. The same gift can stay in each week's file until
  DTD shows it back.
- The note never lists donor names or emails. That is on purpose.
- The weekly item is created Monday morning Pacific time; testing on another day needs the
  development team to run the step.

---

*Engineers: [`dtd-sync/README.md`](../../dtd-sync/README.md) has the file formats, the matching and
ownership rules and the setup; staff steps are in
[`docs/runbooks/dtd-weekly-sync.md`](../runbooks/dtd-weekly-sync.md).*
