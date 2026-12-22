# DTD weekly sync: the weekly routine, and setup for the operator

Double the Donation (DTD) is the service that finds a donor's employer and tells us whether their
employer matches gifts. SVBC does not send gifts to DTD from Monday: DTD's connection costs about
$5,000 a year, and SVBC is not renewing DTD after July 2028. Donors who give outside Funraise are
emailed by SVBC's own system instead (the post-gift email, once it is switched on).

What is left is one small job a week: bring DTD's answers (who works where, whose employer has a
matching program) back into Monday. You download one file from DTD and send it with a form on a Monday board.
It takes about two minutes. The system does everything else.

Part 1 is for the person who does the weekly routine. Part 2 is for whoever sets it
up or fixes it.

---

## Part 1: the weekly routine

**When:** Monday morning. Monday notifies you when the week's item is ready, assigned to you.
**Where:** the **DTD Sync** board in Monday, and DTD (360MatchPro) in your browser.

You will do two things: download a file from DTD, and send it to Monday with a form.

### 1. Download DTD's records

1. [Sign in to DTD](https://doublethedonation.com/members/login/) and go to **Donations**.
2. Set the date range to the **last 90 days**.
3. Click **CSV Download**.

### 2. Send the file with the form

Open the **DTD Sync** board. Its first view is the **Upload DTD file** form, with these steps at the
top. Give the upload a name you'll recognize (it starts as "DTD upload"), attach the CSV you just
downloaded, and press **Submit**. Don't open and re-save the file in a spreadsheet first.

The form makes a new item on the board's **Main table**. Within a minute or two its **Status**
changes and it gets a note:

| Status | What it means | What you do |
|---|---|---|
| **Done** | DTD's answers are in Monday. The note gives counts: how many gifts were updated, how many it could not match to a gift yet. This week's `DTD sync` item turns Done too | Nothing. You are finished |
| **Needs review** | The file could not be used. The note says why | See "If it says Needs review", below |

**What "not matched to a gift yet" means.** DTD holds records for gifts from before the move to
Monday, gifts that aren't in Monday, and donors who are organizations. The note counts these, but
they are not a problem and you don't need to do anything. The same goes for a note that DTD's match
"could not be checked against a person": add that donor to People if you want their match status to
show, and the next file picks it up.

### If it says Needs review

Read the note on the item; it says which of these happened. Some problems mean **nothing was
applied**; for two of them the good rows **were applied** and only the bad ones were held back.

**Nothing was applied** (the note ends "Nothing was applied"): a missing column, a quote left open,
a file over 10 MB, a file not in this item's From DTD column, or a file that is gone from the board.
Fix the cause and send a new file with the form; nothing needs undoing.

**The good rows were applied** (the note gives counts, and Status is still Needs review): malformed
rows, or an identifier whose donor email or amount does not agree. Every other row in the file was
written to Monday already; only the bad ones were skipped. Dropping a corrected file again is safe:
applying a file is idempotent, so rows already applied just show as unchanged.

| The note says | What to do |
|---|---|
| The file is missing a required column | You downloaded the wrong file. Download it again from **Donations** with **CSV Download** (not from Data Export or Import History) and send the new file with the form |
| A quote left open (nothing applied), or rows with too few cells (the other rows were applied) | The file was edited or cut off. Download it again from DTD and drop the new one |
| The file is over 10 MB | Use a shorter date range, such as the last 30 days, and download again |
| The identifier points at a gift whose donor email or amount does not agree (the other rows were applied; this can only happen for older gifts sent to DTD before December 2026) | The note ends with "Donations item ids:" and a list of `monday-<id>` identifiers; each number is the Donations item id of a gift that shows up in DTD with a different email or amount. Search for that identifier in DTD and check that record. If the Monday gift or the donor's email on People is wrong, fix it there, then drop the file again. If you are unsure, ask the development team |
| The file was not in this item's From DTD column | Send it with the form, or drop it on the **From DTD** column of the right item |

To try again, send a new file with the form. Don't delete the item.

**Dropping the file on the week's item still works.** If you'd rather, drag the CSV onto the
**From DTD** column of this week's `DTD sync` item (Status **Waiting for export**) on the Main
table. It is read the same way.

### If nothing happens

Wait two minutes and refresh the board. If **Status** is still **Waiting for export** after five,
tell the development team which item and when you dropped the file: it may not have reached the
system.

The form works any day. Each Monday the board also gets a `DTD sync` item with the date, assigned
to you, as a reminder; Monday notifies you when it appears. A file sent with the form that ends
**Done** marks that item Done too. If **no `DTD sync` item appeared on a Monday**, tell the
development team. The system
also posts a Slack alert when a week goes more than eight days without a file read and applied.

### If you missed a week

Do the routine whenever you can; nothing is lost. DTD's export covers the last 90 days, so a missed
week is picked up by the next file. Don't leave the routine more than a few weeks.

### Privacy

The file contains donor names and email addresses. The board is private. Don't email the file or
save it to a shared folder, and delete it from your Downloads folder once Status says **Done**.
The system removes the file from the item after eight weeks; the item and its notes stay.

---

## Part 2: for the operator (setup, checks and fixes)

Engineering detail is in [`dtd-sync/README.md`](../../dtd-sync/README.md); the acceptance test is
[`docs/uat/dtd-sync.md`](../uat/dtd-sync.md). Run commands from the repo root. Entering a secret is
the operator's own step; never paste one into chat or a file in the repo.

### What exists

- A private Monday board, **DTD Sync**, with the columns Owner, From DTD and Status, and a pinned
  form view, **Upload DTD file**, that staff use to send the file. The form requires a Monday sign-in;
  it shows the name and From DTD questions and hides Owner and Status. If you remake it, turn
  **Require login** on (a new form starts public) and never put its link in this repo.
- A weekly job (Mondays 15:00 UTC) that creates the item, sets Status `Waiting for export`, posts the
  steps on it and assigns it to the owner. It sends nothing to DTD.
- A Monday webhook on From DTD that sends each dropped file to the Worker, which reads it and sets
  Done or Needs review.
- The Worker, `svbc-dtd-sync` (production) and `svbc-dtd-sync-sandbox`, and its write switch,
  `dtd-sync:writes`.
- The watchdog's `dtd-sync:weekly` check. Its heartbeat is written when a
  file is read and applied on any item but a backfill (a weekly item or one the form made): **Done**, or **Needs review** caused only by row
  problems (malformed rows, ownership mismatches). It is not written when nothing was applied.

### Setup, sandbox first

Both environments are set up (production since 2026-12-21). These steps are for a rebuild or a fork.

The exact commands, in order, are in the README's "Operator setup". In short:

1. Run `dtd-sync/scripts/setup-columns.mjs` (plan, then `--apply`) against the sandbox boards. It
   creates the DTD Sync board and its columns and **DTD data from** on the Program Summary board.
   If it says the Status column lacks labels, edit them by hand to exactly `Waiting for export`,
   `Done` and `Needs review`, and re-run. Paste the printed ids into
   `dtd-sync/config/sandbox.json`, and set `dtdSyncBoard.ownerUserId`.
2. Add the staff who use the board to it. It must stay private.
3. **Before the first merge:** create the two sandbox queues. The sandbox deploy that runs on
   merge has no migrations check. It fails (`main` goes red) if those queues are missing, or if
   `svbc-dtd-sync-sandbox` is not in the sandbox deploy token's Workers policy
   ([manual, chapter 6](../manual/06-ci-and-deploy.md#the-sandbox-deploy-token)). Also
   apply D1 migrations `0005` and `0006` (`pnpm exec cf d1 migrations apply f5d5fad2-fa10-43f7-8b1e-9bcd269a2a66 --mode sandbox`); not needed for the deploy to
   pass, but the Worker needs them before the UAT.
4. `cf workers secrets update MONDAY_SIGNING_SECRET --worker svbc-dtd-sync-sandbox` (the sandbox Staff sync app's signing secret).
5. Deploy, then run `dtd-sync/scripts/setup-webhook.mjs` to subscribe the From DTD webhook (plan
   first; `--apply` makes it).
6. `node scripts/flags.mjs dtd-sync writes on --env sandbox`, then the UAT.

### Setup, production

1. The same `setup-columns.mjs` run against the production boards. Paste the ids into
   `dtd-sync/config/svbc.json`, then run `scripts/mark-read-only-columns.mjs` (preview, then
   `--apply`).
2. Create the two production queues and apply D1 migrations `0005` and `0006`. CI refuses a
   production deploy until they are applied.
3. `cf workers secrets update MONDAY_SIGNING_SECRET --worker svbc-dtd-sync`. Then, in one change, add `"production": {}` to the
   `dtd-sync` entry in `.github/workers.json`, together with the filled `config/svbc.json`.
   Merge, let CI deploy, subscribe the webhook.
4. `node scripts/flags.mjs dtd-sync writes on`.
5. **One-time history load**, before the first weekly run. Create an item named `DTD backfill` on the
   DTD Sync board. In DTD, Donations, set the date range from before 2026-07-11 (DTD's records start
   then; about 537 records, 155 KB), CSV Download, and drop the file on that item's From DTD column.
   It should finish **Done**. An item with "backfill" in its name does not count as a weekly run for
   the watchdog, and it closes no `DTD sync` item.
6. In the same change that moves `dtd-sync` off `notLive` in `sync-watchdog/config/svbc.json`, add
   `{ "subject": "dtd-sync:weekly", "key": "dtd-sync:weekly-done", "maxAgeHours": 192 }` to its
   `heartbeats` (see `docs/runbooks/sync-alerting.md`).

### What the write switch does here

| Switch | The Monday job | An uploaded file |
|---|---|---|
| `on` | Makes the item | Applied |
| `off` | Makes the item, but deletes no old files | **Dropped.** Upload it again after switching to `on` |
| `hold` or unknown | Skipped | Kept and retried until the switch is `on` (applied) or `off` (dropped) |

A file whose retries run out (about four days, while Monday is down, say) goes to the dead-letter
queue and is only logged; upload the file again.

### Checks and fixes

| Problem | Cause and fix |
|---|---|
| No item on a Monday | Check the flag is not `hold`. Tail the Worker for `dtd-sync: weekly`. `boardId is not set` means the config still has `boardId` 0 |
| Sent or dropped a file, nothing happens | The webhook is missing or points at the wrong URL (`setup-webhook.mjs` without `--apply` lists it), `MONDAY_SIGNING_SECRET` is wrong or unset (the log says the JWT was rejected), or the flag is `off` (the upload was dropped) |
| `Needs review`: file not in From DTD | A file went onto another column or board. Drop it on From DTD |
| Watchdog alert: weekly sync missed | The newest item is more than eight days old without Done. Ask the person who does the weekly routine; check the board and the Worker logs |

### Sandbox rehearsals

Nothing goes to DTD, so a rehearsal only reads a file. Use an export from DTD's Donations table (or a
hand-made CSV with the same header) and drop it on a sandbox item; the sandbox Donations board
decides what it can match.
