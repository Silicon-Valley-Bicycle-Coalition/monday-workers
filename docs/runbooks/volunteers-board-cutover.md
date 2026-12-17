# Runbook: moving volunteer sign-ups to the Volunteers board (production cutover)

Design: `docs/superpowers/specs/2026-11-11-volunteers-board-eventbrite-design.md`. Before the
cutover, `eventbrite-sync` wrote volunteer sign-ups as Event Registrations items (Role =
Volunteer) and `donation-rollups` counted them from there. After it, `eventbrite-sync` writes them
to the Volunteers board (18437909797), `donation-rollups` counts that board, and the old
registrations are archived.

Uses the write switch (root `CLAUDE.md`, "Write switch"). Run commands from the repo root unless
noted. The switch is per Worker, so `hold` stops **all** of `eventbrite-sync`'s writes (orders,
attendees, class emails), not only volunteers; keep the hold short. Leave a hold with `on`, never
`off` (it drops held messages). Every script below needs a `MONDAY_API_TOKEN` that reaches the
Volunteers, Events and Event Registrations boards; the backfill's data lives under
`eventbrite-sync/data/` (gitignored: it holds attendee ids, never commit it).

## Before you start

- **Set these first**, in the shell you run the steps from: `MONDAY_API_TOKEN` (above),
  `CUSTODIAN_SECRET` (the `donation-rollups` custodian Bearer secret, for step 10; its own
  secret, never the webhook's: `donation-rollups/README.md`), and the `donation-rollups`
  production URL for step 10 (`https://rollups.workers.bikesiliconvalley.org`).
- **Note the counts to compare against, before step 3**: for every volunteer event, the number
  of Event Registrations items with Role = Volunteer (the step 5 count check compares the
  Volunteers board against these); and, for three volunteer events, the class-email roster and
  sent counts from the send page (`GET /class-emails/:eventId`). They are not recoverable
  afterwards except from D1.
- **Take a D1 Time Travel bookmark** of the `eventbrite-sync` production database immediately
  before step 5 (written out in step 4 below), and write it down. It is the real recovery path
  for `attendees` and `class_email_recipients`; the rollback depends on it. Time Travel keeps 30
  days.
- **Do not deploy `donation-rollups` from `main` before step 6.** Its config on `main` already
  has `volunteerBoards: []`, so an early deploy stops counting new Event Registrations volunteer
  check-ins until the cutover (the Volunteers board is not fed yet). A full recompute
  (step 10) recovers them. A deploy of `eventbrite-sync` from `main` before step 2 is safe: it
  stays on Event Registrations until the five column ids are filled.

## Order (do not reorder)

1. **Create the production Volunteers columns and views.** From
   `eventbrite-sync/`, dry run first and read what it plans:

   ```sh
   MONDAY_API_TOKEN=... node scripts/setup-volunteers-board.mjs --board 18437909797 --events-board 18437909790 --people-boards 18437909781,18437909784
   ```

   `18437909790` is the production Events board (`monday.boards.events` in
   `eventbrite-sync/config/svbc.json`; check it there). Then the same with `--apply`. It creates Event, Eventbrite Listing, Eventbrite Attendee ID,
   Attendee Name, Attendee Email, Shift, Phone Number and Shift Time (each only if missing) and the
   Recent events view (Date within the last 90 days, newest first, ungrouped), and prints the column
   ids. Since 2026-11-24 it also creates Shift Lead and Shift Lead Email on Events; Event Date, Shift
   Lead, Shift Lead Email, Event and Date and Send event email on Volunteers; and the Upcoming by event view. Then, from the repo root, add the 🔒
   markers (dry run, then `--apply`; the Volunteers entry is already in `MARKED_COLUMNS`;
   `18201685` is the production Donors & Contacts workspace, per
   `docs/production-deploy-checklist.md`):

   ```sh
   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 18201685
   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 18201685 --apply
   ```

2. **Put the production column ids in `eventbrite-sync/config/svbc.json`**, under
   `attendeeSync.volunteers`: `eventColumn`, `listingColumn`, `attendeeIdColumn`,
   `attendeeNameColumn`, `attendeeEmailColumn` are `REPLACE_WITH_COLUMN_ID` until then
   (`monday.boards.volunteers` is already 18437909797). Also set `ticketTypeColumn` ([GL#115](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/115)) from
   the same output. Commit and merge it.

   **Filling all five is what switches the Worker to the Volunteers board**, at the next deploy
   (step 4). While all five are the placeholder, `eventbrite-sync` keeps writing volunteer
   sign-ups as Event Registrations rows (Role = Volunteer) and its class emails read them there,
   exactly as before; so a deploy from `main` before this step is safe. Fill all five or none: a
   half-filled set fails config validation (`pnpm test`, and the Worker at load) rather than
   splitting volunteers across two boards. `ticketTypeColumn` is not one of the five: left as the
   placeholder it only means Shift stays blank. The same goes for `attendeePhoneColumn` and
   Phone Number, and `shiftTimeColumn` and Shift Time.

3. **Hold `eventbrite-sync`** (repo root).

   ```sh
   node scripts/flags.mjs eventbrite-sync writes hold --env production
   ```

4. **Deploy `eventbrite-sync` only** (`cd eventbrite-sync && pnpm run deploy`), from the commit
   with the step 2 ids: this deploy is the switch to the Volunteers board. **Not
   `donation-rollups` yet.**

   **Then, before step 5, record a Time Travel bookmark** for the production DB (read-only; run
   from `eventbrite-sync/`, and write the bookmark down):

   ```sh
   pnpm exec cf d1 time-travel get-bookmark 212c9b84-a5b7-4b01-a9f2-0558b0d54849   # current bookmark; --timestamp <ISO 8601> for a past one
   ```

   Restore, if the rollback needs it, is
   `pnpm exec cf d1 time-travel restore 212c9b84-a5b7-4b01-a9f2-0558b0d54849 --bookmark <bookmark>` (or
   `--timestamp`). It rewinds the **whole** database, so it is acceptable only before step 7
   (Worker on `hold`, the remap the only write since the bookmark), with the previous build
   deployed. After step 7 never restore it (see Rollback).

5. **Backfill, then remap, while the Worker is still on `hold`.** From `eventbrite-sync/`:

   ```sh
   MONDAY_API_TOKEN=... node scripts/backfill-volunteers.mjs                              # dry run: plan + report; read the skips
   MONDAY_API_TOKEN=... node scripts/backfill-volunteers.mjs --apply
   MONDAY_API_TOKEN=... node scripts/backfill-volunteers.mjs --remap-out data/remap.sql
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 pnpm exec wrangler d1 execute svbc-eventbrite-sync --remote --file data/remap.sql
   ```

   The remap file stays on Wrangler (with its own login): cf has no D1 file import, and the file
   can be too large for `cf d1 query --sql`.

   The remap rewrites D1 `attendees.monday_item_id` and `class_email_recipients.registration_item_id`
   from the old registration ids to the new Volunteers item ids. It must finish **before the Worker
   leaves `hold`**: an unremapped ledger id could make a volunteer write land on an old Event
   Registrations item, and a merge could overwrite a `claimed` class-email row mid-send. The SQL is
   idempotent, so re-running it is safe. `--apply` is resumable and idempotent on Eventbrite
   Attendee ID (ledger `data/backfill-volunteers-production.jsonl`). **Verify, per event:** the
   number of Volunteers items for the event equals the number of volunteer registrations it had
   (the counts noted in "Before you start"); and for the three volunteer events noted there, the
   class-email roster and the sent counts (the send page, `GET /class-emails/:eventId`) are
   unchanged.

6. **First, check for Volunteers rows that would start counting without hours.** On the
   Volunteers board (18437909797) in Monday, filter **Historical** is empty (unchecked) and
   **Eventbrite Attendee ID** is empty (that excludes the rows the step 5 backfill created). The
   expected count is **0**: every row that predates the cutover is a migrated Historical row.
   From this deploy, a non-Historical `Completed` row counts towards membership with no Hours, so
   any row this filter shows would start counting. If it shows any, stop and resolve them with
   staff (check Historical on migrated rows) before deploying.

   **Then deploy `donation-rollups`** (`cd donation-rollups && pnpm run deploy`) **after** the
   backfill, so no membership sweep runs while volunteer rows are in neither source. Its config
   already has `volunteerBoards: []` and the Volunteers board under `historicalVolunteerBoards`,
   with the optional `historical` checkbox column; the new nightly membership load pages the
   Volunteers board and enqueues only owners whose rows changed.

   **Overlap until step 9.** From this deploy, the old Event Registrations-sourced rows
   (`source` `sweep`/`webhook`) still qualify alongside the new Volunteers rows. That is harmless
   for correctness: the same person-day from both sources collapses when runs are built
   (`buildRuns`). The only residual risk is an old registration cancelled in Monday in the
   meantime still counting. Run steps 9 and 10 the same day as this step, before the 09:00 UTC
   nightly cron if practical.

7. **Turn `eventbrite-sync` writes on** (repo root). Set `on` before relying on writes (a missing
   key or any other value reads as `off`):

   ```sh
   node scripts/flags.mjs eventbrite-sync writes on --env production
   ```

8. **Archive the old registrations**, only after the count check in step 5 passed. Archive, never
   delete. From `eventbrite-sync/`:

   ```sh
   MONDAY_API_TOKEN=... node scripts/backfill-volunteers.mjs --archive --remap-out data/remap.sql
   ```

   `--archive` is refused without `--remap-out` in the same run, and archives nothing (exit 1)
   unless every eligible attendee is on the Volunteers board. If it wrote new remap SQL, run it
   again with the `wrangler d1 execute` command from step 5.

9. **One-time statement on the `donation-rollups` D1**, by the operator, after confirming the
   Volunteers board holds those people. Without it, old Event Registrations-sourced rows keep
   counting, and a registration later cancelled would still count. Run from `donation-rollups/`.

   **First check the precondition.** Step 9 removes credit from every owner whose only qualifying
   volunteer rows are old Event Registrations ones, so confirm the Volunteers board already holds
   those people. This counts owners with a qualifying `sweep`/`webhook` row and no qualifying
   Volunteers-board (`historical`) row; it should be `0`:

   ```sh
   pnpm exec cf d1 query 58bbaabb-acab-437a-9786-1e6a5cce256e --sql "SELECT COUNT(DISTINCT owner_item_id) AS uncovered FROM volunteer_activity WHERE source IN ('sweep','webhook') AND qualifies = 1 AND owner_item_id IS NOT NULL AND owner_item_id NOT IN (SELECT owner_item_id FROM volunteer_activity WHERE source = 'historical' AND qualifies = 1 AND owner_item_id IS NOT NULL)"
   ```

   A non-zero count means step 9 would remove those people's credit. Find out why before going on
   (the backfill in step 5 may have skipped them, or the nightly load has not reached them yet;
   run step 10's recompute first, or fix the backfill report's skipped rows). Break it down with
   `GROUP BY board_id` to see which registrations board the uncovered owners come from. On the
   2026-11 sandbox rehearsal every uncovered owner came from the deleted v3 registrations board
   (stale rehearsal data), and none from the current one.

   **Then capture what the undo needs**, before the UPDATE. Write down the count, and save the
   ids (`volunteer_activity`'s primary key is `registration_item_id`; migration
   `0009_membership_activity.sql`):

   ```sh
   mkdir -p data
   pnpm exec cf d1 query 58bbaabb-acab-437a-9786-1e6a5cce256e --sql "SELECT COUNT(*) AS qualifying FROM volunteer_activity WHERE source IN ('sweep','webhook') AND qualifies = 1"
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 pnpm exec wrangler d1 execute svbc-donation-rollups --remote --json --command "SELECT registration_item_id FROM volunteer_activity WHERE source IN ('sweep','webhook') AND qualifies = 1" > data/pre-step-9-qualifying.json
   ```

   The count is the number of `sweep`/`webhook` rows that qualify now: it is what step 9 will
   turn off, and what the undo must turn back on. `data/pre-step-9-qualifying.json` lands in
   `donation-rollups/data/`, which the repo-root `.gitignore` (`data/`, at any depth) ignores;
   it holds registration item ids, so never commit it. The ids are saved with Wrangler (with its
   own login) because the undo below reads Wrangler's `--json` format. Then run:

   ```sh
   pnpm exec cf d1 query 58bbaabb-acab-437a-9786-1e6a5cce256e --sql "UPDATE volunteer_activity SET qualifies = 0 WHERE source IN ('sweep','webhook') AND qualifies = 1"
   ```

   The `AND qualifies = 1` writes only the rows being turned off (610 on the sandbox rehearsal)
   instead of rewriting every `sweep`/`webhook` row (13,939 there), with the same end state. Its
   `changes` count should equal the count you wrote down above.

10. **Run the full recompute**, so membership reflects the Volunteers board now rather than over
    several nights (the nightly load enqueues at most `ENQUEUE_PER_RUN` = 3,500 owners a night):

    ```sh
    curl -m 3600 -X POST -H "Authorization: Bearer $CUSTODIAN_SECRET" \
      "https://rollups.workers.bikesiliconvalley.org/custodian/run/membership?all=true"
    ```

    Repeat until `detail.remaining` is `0` (see `donation-rollups/README.md`, "The `membership`
    duty"). Or accept the nightly catch-up, which works through the backlog in slices.

11. **Spot-check at the next sweep:** open a volunteer who attended an event in the last year and
    confirm their membership activity (`Member Until`, Member Type) reflects the volunteering.

12. **Remove the old production webhooks** on the Event Registrations board (18437909792) that
    `donation-rollups` subscribed for volunteers, by hand in Monday. They are now ignored; leaving
    them only wastes deliveries.

## Rollback

Rollback is clean only **before step 7** (writes `on`). Keep `eventbrite-sync` on `hold`
throughout.

1. **Redeploy the previous `eventbrite-sync` build and, if step 6 ran, the previous
   `donation-rollups` build** (re-deploy the prior commit from each Worker directory).
2. **Unarchive** the original registrations in Monday (ids are in the ledger, below).
3. **Restore the eventbrite-sync D1 from the Time Travel bookmark taken before step 5.** This is
   the real recovery path for `attendees` and `class_email_recipients`:
   `pnpm exec cf d1 time-travel restore 212c9b84-a5b7-4b01-a9f2-0558b0d54849 --bookmark <bookmark>`. It rewinds
   the whole database to the bookmark, so it is acceptable **only before step 7**, while the
   Worker is on `hold` and the remap is the only write since the bookmark. **After step 7, never
   restore the whole DB**: it would also erase legitimately received attendees and class-email
   `sent` records, and cause duplicate emails. Use targeted fixes with staff review instead. Pointing
   the ids back by hand is **NOT scripted** and is only a fallback: the forward remap
   (step 5) merged some `class_email_recipients` rows and deleted the duplicates, including `sent`
   records, and those cannot be reconstructed; without the snapshot a second class email could
   go out. Two columns are involved, `attendees.monday_item_id` and
   `class_email_recipients.registration_item_id`. The ledger supplies each old and new id:
   `eventbrite-sync/data/backfill-volunteers-production.jsonl`, one JSON object per line,
   `{"attendeeId":"...","registrationItemId":"<old>","volunteerItemId":"<new>"}` (a line without
   `registrationItemId` has no old item to return to). The operator must write and review any
   reverse statements first. Example for ONE id pair only, not a script to run as is:

   ```sql
   -- EXAMPLE: one attendee. Substitute the ledger's values; review before use.
   UPDATE attendees SET monday_item_id = '<old registrationItemId>' WHERE attendee_id = '<attendeeId>';
   UPDATE OR IGNORE class_email_recipients SET registration_item_id = '<old registrationItemId>'
     WHERE registration_item_id = '<new volunteerItemId>' AND event_id = '<event id>' AND kind = '<kind>';
   ```

   Two traps, in this hand fallback only (pointing ids back by hand before step 7, when the
   Time Travel restore is unavailable; never a step to run otherwise). The primary key is `(event_id, kind, registration_item_id)`, so without `OR IGNORE`
   a row whose old id already exists for the same event and kind aborts with UNIQUE; with it the
   row is silently left on the new id. And one new `volunteerItemId` can map to **several** old
   registrations (an attendee registered twice: what the script's `duplicateMoves` reports), so
   reversing on `registration_item_id = '<new>'` alone repoints every row to one old id; always
   key on `(event_id, kind)` too, and prefer the Time Travel restore for those.
4. **Undo step 9.** This applies only to a rollback after step 9, which is by definition past
   the clean-rollback window (step 9 runs after step 7): read "After step 7" below for what that
   means. Restore exactly the rows captured in step 9. `data/pre-step-9-qualifying.json` is
   wrangler's `--json` output (an array whose first element's `results` holds the rows), and the
   ids are TEXT, so each needs single quotes. From `donation-rollups/`, turn it into a reviewable
   SQL file and run that:

   ```sh
   node -e "const r = JSON.parse(require('fs').readFileSync('data/pre-step-9-qualifying.json', 'utf8'))[0].results; console.log('UPDATE volunteer_activity SET qualifies = 1 WHERE registration_item_id IN (' + r.map((x) => \"'\" + x.registration_item_id + \"'\").join(',') + ');')" > data/undo-step-9.sql
   CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 pnpm exec wrangler d1 execute svbc-donation-rollups --remote --file data/undo-step-9.sql
   ```

   The blanket
   `UPDATE volunteer_activity SET qualifies = 1 WHERE source IN ('sweep','webhook')` is
   equivalent only if the count recorded in step 9 equals the number of `sweep`/`webhook` rows
   now (that is, none of them had `qualifies = 0` beforehand).
5. Leave `hold` with `on` only when the old build and the D1 ids agree.

**After step 7 a rollback is not clean, and a Time Travel restore is off the table** (it would
erase attendees and `sent` records received since the bookmark; see item 3). Attendees created
only on the Volunteers board (new sign-ups since writes went on) have no old registration to
point back to. Do not delete them:
they are not lost. Leave those items on the Volunteers board and leave their D1 ids pointing at
them; decide with staff whether to copy them onto Event Registrations by hand. Re-running the
forward remap SQL is safe (it is idempotent), but that is for finishing step 5, not a rollback
step. Never delete the Volunteers items the backfill created.

## For staff

- **Recent events view.** On the Volunteers board, open the **Recent events** view: every shift in
  the last 90 days, newest first, with its **Event**.
- **Upcoming by event view.** On the Volunteers board, **Upcoming by event** lists everyone signed up
  for today onward, one section per event in date order, with shift, email and phone. Canceled
  sign-ups are hidden, and an event with no sign-ups has no section. One row is one ticket, so someone
  on two shifts is listed twice and two people can share an email.
- **Completed by event view.** The board's first tab (Completed hours until 2026-11-24) lists Completed
  sign-ups that have an event, one section per event, newest first. Eventbrite sign-ups have no hours:
  for hours, and for everything before 2025, use a **Table** view.
- **Emailing an event's volunteers.** In **Upcoming by event** or **Recent events**, click **Send event
  email** on any row: every row of a listing opens the same page, which shows who will get the email
  before anything goes. It is the same link as on the event. Rows with no Eventbrite listing (history)
  have none.
- **Shift lead.** Set **Shift Lead** on the event (Events board); it shows, with their
  Personal Email, on every volunteer's row. The lead must be on People first. **Send event email**
  goes to the volunteers, not the lead: email the lead separately.
- **What the lead gets is your call.** The view shows you everything. Some volunteers are probably
  minors, and the sign-up forms checked on 2026-11-24 don't ask about sharing contact info with
  another volunteer, so decide what each lead needs before sending the list.
- **Who signed up for an event.** On the Events board, open the **Volunteer events** view (events
  with volunteers, newest first) and open an event: its **Volunteers** column lists everyone linked
  to it through the Volunteers board's **Event** column (a two-way connection, so re-pointing
  **Event** moves the volunteer between events).
- **`Event` defaults to the volunteer listing itself.** A stand-alone volunteer event (a listing
  with no attendee event) therefore lists its own volunteers on Events and needs nothing.
- **Re-pointing `Event`.** When a volunteer listing belongs to an attendee event (volunteers for
  a ride or class), open the volunteer's item and pick the attendee event in **Event**. Volunteers
  for the same real event should all point at the one Events item. The sync never writes `Event`
  again after creating the item, so your choice sticks. **Eventbrite Listing** keeps the listing
  they signed up for.
- **Do not edit** the 🔒 columns (Eventbrite Listing, Eventbrite Attendee ID, Attendee Name,
  Attendee Email, Shift, Phone Number, Shift Time): the sync overwrites an edit. Don't rename columns either
  without asking IT; the setup script finds them by name. Staff statuses No-show, Prospect and Confirmed are kept by the sync.
- **Shift Time** (created 2026-11-24; rows fill as the sync next writes or replays them) is when the Eventbrite listing the person signed up for runs. Two listings with the same
  name and date are two shifts of one event and share a section, so use it to see who is on which. It
  stays the listing's time if you re-point **Event**. A listing with several shifts as ticket types
  shows the whole listing's time; **Shift** names the part.
- **Rows that look like duplicates usually aren't ([GL#115](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/115)).** One row is one Eventbrite ticket.
  One order can hold several: two shifts (different **Shift**), or several people bought
  under one buyer's email (same Shift, different Attendee Name). A cancel or refund keeps
  its row with Status **Canceled**; the sync never deletes one. To count people at an event,
  leave out Canceled rows and count Eventbrite Attendee IDs, not emails. Two live rows with
  different Eventbrite orders are a real double registration in Eventbrite.
- **Do not uncheck Historical** on a migrated row. Historical rows count towards membership only
  with Hours >= 1; unchecking it makes the row count as a live sign-up and changes history counts.
  (Monday cannot lock a single checkbox; it is a convention.)

## Known gaps / not verified

- The setup script's live `--apply` path and the backfill's live run were not exercised against
  Monday before the first operator run: only dry-run, tests and an equivalent run through the
  Monday MCP on the sandbox v3 board 18431577321. Read each dry run before applying.
- A Volunteers item deleted in Monday is never removed from `volunteer_activity` (archiving is
  the supported route), so a deleted row keeps counting until its D1 row is removed by hand.
- Staff unchecking Historical on a migrated row would change history counts (see "For staff").
- **Sandbox rehearsal.** Both sandbox configs (`eventbrite-sync` and `donation-rollups`) point at
  Volunteers (sandbox v4) 18437342662, so an end-to-end rehearsal needs no config change. A
  sandbox deploy then needs its own sequence, the same as production's
  with `--env sandbox` throughout: `flags.mjs eventbrite-sync writes hold --env sandbox`, deploy
  (`pnpm run deploy:sandbox`), `backfill-volunteers.mjs --env sandbox` (dry run, `--apply`,
  `--remap-out`), the remap on `svbc-eventbrite-sync-sandbox`
  (`CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 pnpm exec wrangler d1 execute svbc-eventbrite-sync-sandbox --remote --file ...`),
  then `writes on --env sandbox`. The sandbox config is already `ready` (all five column ids set),
  so its next deploy writes to the Volunteers board.
- The first nightly catch-up after cutover is capped at `ENQUEUE_PER_RUN` owners per night; step 10
  avoids that.
- Recent events is not grouped by Event: Monday orders relation groups its own way, ignoring the
  item sort, and has no group sort for them (seen 2026-11-17). The two-way **Event** connection and
  the Events **Volunteer events** view exist on production and sandbox v4; a new board needs the
  two-way toggle in the column settings UI (the API can't set it).
