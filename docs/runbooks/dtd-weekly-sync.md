# DTD weekly sync: the weekly routine, and setup for the operator

Double the Donation (DTD) is the service that finds a donor's employer and emails them about a
matching gift. Funraise sends its own gifts to DTD. Everything else (event tickets, gifts someone
typed in) reaches DTD only through this weekly routine. It also brings DTD's answers (who works
where, whose employer has a matching program) back into Monday.

DTD told SVBC on 2026-12-01 that connecting the two directly costs an account upgrade, and SVBC is
not buying it. So once a week someone moves two files by hand: one from Monday into DTD, one from
DTD back into Monday. It takes about ten minutes. The system does everything else.

Part 1 is for the person who does the weekly routine (Felicia Ward). Part 2 is for whoever sets it
up or fixes it.

---

## Part 1: the weekly routine

**When:** Monday morning. Monday notifies you when the week's item is ready, assigned to you.
**Where:** the **DTD Sync** board in Monday, and DTD (360MatchPro) in your browser.

You will do four things: download a file, import it in DTD, download a second file from DTD, and drop
it back on the Monday item.

### 1. Find this week's item

Open the **DTD Sync** board. At the top is the item for this week, named `DTD sync` and the date
(for example `DTD sync 2026-12-07`). Its **Status** is one of:

| Status | What it means | What you do |
|---|---|---|
| **Ready to upload** | There are gifts to send, and the file is on the item | Do steps 2 to 4 |
| **Nothing to send** | No gift needs sending this week | Skip step 2; do steps 3 and 4, so DTD's answers still come back |

Open the item. The note on it says how many gifts are in the file.

### 2. Import the file into DTD

1. On the item, download the file in the **To DTD** column (its name starts with `dtd-import-`).
2. In DTD, go to **Data Import/Export**, then **Data Import**.
3. Choose **Add New Records** and upload the file.
4. DTD shows how it understood each column; they should already be matched. Set the **time zone to
   Pacific Time**. (DTD assumes Eastern if you don't, which shifts gift times by three hours.)
5. Finish the import.
6. Go to **Import History**, find the import you just did, and click **Send Emails** on it.
   **This is the step that matters:** importing alone sends nothing. Until you click Send Emails, no
   donor hears from DTD.

If a gift is in the file but DTD already has it, DTD skips it. That is normal: the same gift can
appear in the file for a few weeks until DTD shows it back to us.

### 3. Download DTD's records

1. In DTD, go to **Donations**.
2. Set the date range to the **last 90 days**.
3. Click **CSV Download**.

### 4. Drop the file on the Monday item

Drag the CSV you just downloaded onto the item's **From DTD** column. Don't open and re-save it in a
spreadsheet first.

Within a minute or two the **Status** changes and the item gets a note:

| Status | What it means | What you do |
|---|---|---|
| **Done** | DTD's answers are in Monday. The note gives counts: how many gifts were updated, how many DTD confirmed receiving, how many it could not match to a gift yet | Nothing. You are finished |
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
Fix the cause and drop a new file; nothing needs undoing.

**The good rows were applied** (the note gives counts, and Status is still Needs review): malformed
rows, or an identifier whose donor email or amount does not agree. Every other row in the file was
written to Monday already; only the bad ones were skipped. Dropping a corrected file again is safe:
applying a file is idempotent, so rows already applied just show as unchanged.

| The note says | What to do |
|---|---|
| The file is missing a required column | You downloaded the wrong file. Download it again from **Donations** with **CSV Download** (not from Data Export or Import History) and drop the new file on the same item's **From DTD** column |
| A quote left open (nothing applied), or rows with too few cells (the other rows were applied) | The file was edited or cut off. Download it again from DTD and drop the new one |
| The file is over 10 MB | Use a shorter date range, such as the last 30 days, and download again |
| The identifier points at a gift whose donor email or amount does not agree (the other rows were applied) | The note ends with "Donations item ids:" and a list of `monday-<id>` identifiers; each number is the Donations item id of a gift that shows up in DTD with a different email or amount. Search for that identifier in DTD and check that record. If the Monday gift or the donor's email on People is wrong, fix it there, then drop the file again. If you are unsure, ask the development team |
| The file was not in this item's From DTD column | Drop it on the **From DTD** column of the right item |

To try again, drop a new file on the same column. Don't delete the item.

### If nothing happens

Wait two minutes and refresh the board. If **Status** is still **Ready to upload** after five, tell
the development team which item and when you dropped the file: it may not have reached the system.

If the item is there but **Status** says **Needs review**, has no file in **To DTD** and the note says
"The file could not be attached", nothing was sent and nothing is lost: next Monday's file will
include these gifts. Tell the development team if you want them sooner.

If **no item appeared on a Monday**, tell the development team. Once the system is fully set up, it
also posts a Slack alert when a week goes more than eight days without reaching **Done**.

### If you missed a week

Do the routine whenever you can; nothing is lost. A gift stays in each week's file until DTD shows
it back, so a missed week's gifts appear in the next file. A gift is dropped from the file only once
it is 90 days past its gift date, and the week that happens the item's note says `expired
unconfirmed: N`: that many gifts never came back from DTD and will not be sent again. If you see
that count, ask the development team to check those gifts. Don't leave the routine more than a few
weeks.

### Privacy

Both files contain donor names and email addresses. The board is private. Don't email the files or
save them to a shared folder, and delete them from your Downloads folder once Status says **Done**.
The system removes the files from the item after eight weeks; the item and its notes stay.

---

## Part 2: for the operator (setup, checks and fixes)

Engineering detail is in [`dtd-sync/README.md`](../../dtd-sync/README.md); the acceptance test is
[`docs/uat/dtd-sync.md`](../uat/dtd-sync.md). Run commands from the repo root. Entering a secret is
the operator's own step; never paste one into chat or a file in the repo.

### What exists

- A private Monday board, **DTD Sync**, with the columns Owner, To DTD, From DTD and Status.
- A weekly job (Mondays 15:00 UTC) that creates the item and its file and assigns it to the owner.
- A Monday webhook on From DTD that sends each dropped file to the Worker, which reads it and sets
  Done or Needs review.
- The Worker, `svbc-dtd-sync` (production) and `svbc-dtd-sync-sandbox`, and its write switch,
  `dtd-sync:writes`.
- The watchdog's `dtd-sync:weekly` check, once the Worker is live. Its heartbeat is written when a
  weekly item's file was read and applied: **Done**, or **Needs review** caused only by row
  problems (malformed rows, ownership mismatches). It is not written when nothing was applied.

### Setup, sandbox first

The exact commands, in order, are in the README's "Operator setup". In short:

1. Run `dtd-sync/scripts/setup-columns.mjs` (plan, then `--apply`) against the sandbox boards. It
   creates the DTD Sync board and its columns and **DTD data from** on the Program Summary board.
   If it says the Status column lacks labels, edit them by hand to exactly `Ready to upload`,
   `Nothing to send`, `Done` and `Needs review`, and re-run. Paste the printed ids into
   `dtd-sync/config/sandbox.json`, and set `dtdSyncBoard.ownerUserId`.
2. Add the staff who use the board to it. It must stay private.
3. **Before merging this branch:** create the two sandbox queues. The sandbox deploy that runs on
   merge has no migrations check and fails only if those queues are missing (`main` goes red). Also
   apply D1 migrations `0005` and `0006` (`--remote --env sandbox`); not needed for the deploy to
   pass, but the Worker needs them before the UAT.
4. `wrangler secret put MONDAY_SIGNING_SECRET --env sandbox` (the sandbox Staff sync app's signing secret).
5. Deploy, then run `dtd-sync/scripts/setup-webhook.mjs` to subscribe the From DTD webhook (plan
   first; `--apply` makes it).
6. `node scripts/flags.mjs dtd-sync writes on --env sandbox`, then the UAT.

### Setup, production

1. The same `setup-columns.mjs` run against the production boards. Paste the ids into
   `dtd-sync/config/svbc.json`, then run `scripts/mark-read-only-columns.mjs` (preview, then
   `--apply`).
2. Create the two production queues and apply D1 migrations `0005` and `0006`. CI refuses a
   production deploy until they are applied.
3. `wrangler secret put MONDAY_SIGNING_SECRET`. Then, in one change, add `"production": {}` to the
   `dtd-sync` entry in `.github/workers.json` (it ships with `sandbox`
   only, so main never deploys production by accident), together with the filled `config/svbc.json`.
   Merge, let CI deploy, subscribe the webhook.
4. `node scripts/flags.mjs dtd-sync writes on`.
5. **One-time history load**, before the first weekly run. Create an item named `DTD backfill` on the
   DTD Sync board. In DTD, Donations, set the date range from before 2026-07-11 (DTD's records start
   then; about 537 records, 155 KB), CSV Download, and drop the file on that item's From DTD column.
   It should finish **Done**. A `DTD backfill` item does not count as a weekly run for the watchdog.
6. In the same change that moves `dtd-sync` off `notLive` in `sync-watchdog/config/svbc.json`, add
   `{ "subject": "dtd-sync:weekly", "key": "dtd-sync:weekly-done", "maxAgeHours": 192 }` to its
   `heartbeats` (see `docs/runbooks/sync-alerting.md`).

### What the write switch does here

| Switch | The Monday job | An uploaded file |
|---|---|---|
| `on` | Makes the item and file | Applied |
| `off` | Makes the item and file, but records nothing, so no gift counts as sent | **Dropped.** Upload it again after switching to `on` |
| `hold` or unknown | Skipped | Kept and retried until the switch is `on` (applied) or `off` (dropped) |

A file whose retries run out (about four days, while Monday is down, say) goes to the dead-letter
queue and is only logged; upload the file again.

### Checks and fixes

| Problem | Cause and fix |
|---|---|
| No item on a Monday | Check the flag is not `hold`. Tail the Worker for `dtd-sync: weekly`. `boardId is not set` means the config still has `boardId` 0 |
| Item exists with Status `Nothing to send` | No gift passes the rules, or DTD has confirmed them all. The update on the item gives any left-out count |
| Dropped a file, nothing happens | The webhook is missing or points at the wrong URL (`setup-webhook.mjs` without `--apply` lists it), `MONDAY_SIGNING_SECRET` is wrong or unset (the log says the JWT was rejected), or the flag is `off` (the upload was dropped) |
| `Needs review`: file not in From DTD | A file went onto another column or board. Drop it on From DTD |
| A gift never gets Sent to DTD | It is in the file but DTD's export doesn't show it: it wasn't imported, or Send Emails wasn't clicked, or its Identifier was changed. Compare with the import in DTD's Import History |
| Watchdog alert: weekly sync missed | The newest item is more than eight days old without Done. Ask Felicia; check the board and the Worker logs |

### Sandbox rehearsals reach real DTD

DTD has no sandbox. A sandbox file contains only gifts for the addresses in `push.allowEmails` in
`config/sandbox.json` (none while it is `null`). Import it under the campaign `SVBC Sandbox Test`,
and afterwards undo the import in DTD's Import History and delete the test records. Don't click Send
Emails on a sandbox import unless every address in it is a staff test address.
