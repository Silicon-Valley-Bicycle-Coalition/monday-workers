# DTD manual sync: design

**Date:** 2026-12-01. **Worker:** `dtd-sync` (reworked). **Issue:** #48.

## 2026-12-02 amendment: outbound dropped, inbound kept

David decided that `dtd-sync` sends **no gifts to DTD**. Everything below about the weekly import
file ("To DTD", the outbound selection, the `monday-<id>` export ledger, Send Emails, Pacific time
zone, the `Ready to upload` and `Nothing to send` statuses, `push.keepUnconfirmedDays`) is
superseded and kept only as the record of the 2026-12-01 design. What stays:

- The weekly Monday item `DTD sync <date>`, assigned to the owner. Its Status is now `Waiting for
  export` and it carries one note: in DTD, Donations, last 90 days, CSV Download, then drop the file
  in **From DTD**. The Status labels are `Waiting for export`, `Done`, `Needs review`.
- The whole inbound path: webhook, queue, parse, ownership check, writes, `Done` / `Needs review`,
  the watchdog heartbeat, the 8-week file cleanup (now only the From DTD column), the one-time
  backfill, pairing and the Program Summary.
- The D1 `pushes` ledger and its migrations stay for legacy rows; the `monday-<id>` gate in
  `applyRecords` stays and simply never matches a new row.

Outbound contact with donors is the Worker's own post-gift email (`outreach.mode: "email"`, built,
off until its sign-offs), which was this design's approach 3.

**Why.** DTD's API is a paid add-on (about $5,000 a year, offered at half that). SVBC is not renewing
DTD after July 2028. And a hand-imported file plus our email would have DTD and SVBC both emailing
the same donor.

## Why

Double the Donation (DTD) told SVBC on 2026-12-01 that its API needs a paid account upgrade.
SVBC won't buy it, so `dtd-sync`'s hourly API pull and push can't run. The production Worker
(hand-uploaded on 2026-12-02 with no secrets) was deleted the same day.

The reasons for `dtd-sync` still hold:

- DTD only hears about Funraise gifts on its own. Eventbrite ticket donations and hand-entered
  gifts reach DTD through nothing since the Salesforce feed stopped on 2026-10-23, so those donors
  never get DTD's matching-gift emails.
- Staff can't see DTD's match status or employer without logging into DTD, and the member portal
  can't show it.

On the Standard plan, DTD offers a CSV import (Data Import/Export → Data Import) and a CSV export
(the Donations table's CSV Download, and a background Bulk Backup). That supports the same two
directions by file.

## Goals

- Get eligible non-Funraise gifts into DTD weekly, with no hand-typing.
- Bring DTD's match status and employer back onto Donations and People weekly.
- Keep pairing (Matching Donations ↔ gifts) and the Program Summary running as today.
- Staff routine: about 10 minutes a week, entirely in Monday and DTD's web app.

## Non-goals

- Any use of DTD's API, including the public-key `register_donation` endpoint.
- Automating DTD's web app (no browser automation, no scraping, no stored DTD login).
- Sending Funraise gifts (Funraise already does).
- Turning on the post-gift email (`outreach`); it stays built and off, unchanged.

## Anti-goals (failure even if it "works")

- Writing a DTD status onto the wrong gift or the wrong donor's People item.
- Sending DTD a gift the old push rules exclude (matching gifts, sponsorships, grants, anonymous,
  refunded, no email, and the rest of `src/mapping/eligibility.ts`).
- A gift silently never reaching DTD because a file was built but never uploaded.
- Logging a donor email, or leaving donor files anywhere but Monday and DTD.

## Approaches considered

1. **Weekly file routine, Worker does the data work, both directions (chosen).** A Worker builds
   DTD's import CSV and parses DTD's export; staff only move files. Keeps every `dtd-sync` outcome
   and reuses its rules and checks; staff already run the same pattern for Benevity.
2. **Outbound file only.** Same import CSV, no status back. Cheaper, but loses Monday visibility,
   which is half of why `dtd-sync` exists.
3. **Skip DTD for these gifts.** Turn on the built post-gift email and only import status. Least
   DTD work, but needs the six sign-offs carried from #7, and DTD's follow-up emails wouldn't reach
   these donors.

David picked 1 on 2026-12-01.

## How it works

### The weekly routine (staff)

A Monday board, **DTD Sync** (Donors & Contacts workspace, private to the same people as
Donations, plus the integration user), gets one item per week.

1. Monday morning, the Worker creates this week's item (`DTD sync <YYYY-MM-DD>`) and attaches
   **To DTD** (a CSV file) to it. The item's **Status** is `Ready to upload`. If no gift is
   eligible, the item still appears, with Status `Nothing to send`, so staff still do step 3.
2. Staff download **To DTD**, then in DTD: Data Import/Export → Data Import → **Add New Records** →
   upload → map (time zone Pacific) → import. DTD skips duplicates by Identifier. Then Import History → **Send Emails** on that import: importing alone sends DTD's emails to no one.
3. In DTD: Donations, set the date range to the last 90 days, then **CSV Download**. Staff drop
   that file into the item's **From DTD** file column.
4. The Worker reads it and sets Status to `Done` (with counts in an update on the item) or
   `Needs review`.

Felicia runs it. Staff don't type anything into either file. The UAT script and the staff runbook describe these
steps with screenshots.

### Outbound: building "To DTD"

A weekly cron (Mondays 15:00 UTC, about 7–8 am Pacific) runs the existing push selection
(`src/mapping/eligibility.ts`, `config.push`) over Donations in the window, and writes DTD's import
format:

| DTD column | Value |
|---|---|
| Campaign | `config.dtd.campaign` (`SVBC`) |
| Identifier | `monday-<itemId>`, as the API push used |
| Amount | gift Amount, digits and a decimal point only |
| Email | donor's People personal email, else household email |
| Phone Number | People phone, if any |
| First name / Last Name | People first and last name |
| Company Name | blank |
| Timestamp | gift Date, `YYYY-MM-DD` |

Header row and column order exactly as DTD's sample file.

**Which gifts go in:** everything eligible in the window (`push.windowDays`, raised from 30 to 45
so a missed week is still covered) that DTD hasn't confirmed yet. A gift stays in each week's file
until a **From DTD** export shows its `monday-<id>` Identifier; DTD skips the repeats. That closes
the "built but never uploaded" gap without trusting that staff uploaded.

The D1 `pushes` ledger becomes: `itemId`, `firstExportedAt`, `lastExportedAt`, `confirmedAt`.
**Sent to DTD** (date) on Donations is set from `confirmedAt`, not from the export.

The file is uploaded to the item's **To DTD** column through Monday's file-upload endpoint
(`add_file_to_column`, multipart). It holds donor names and emails: it lives only on the private
DTD Sync board, and the Worker never logs its rows.

### Inbound: reading "From DTD"

A Monday webhook on the **From DTD** file column (same shape as `benevity-import`'s upload webhook:
signed, deduped in D1, enqueued, parsed in the queue consumer, 2 MB cap) fetches the asset and
parses the CSV by header name, not position.

Columns used, as DTD's Donations table names them: Identifier, Source, Date, Email, Donation
Amount, Matching Gift Stage, Employer Identification, Company, Matching Gift Eligible.

For each row, resolve the Donations item exactly as `pull` did (Funraise ID, else Salesforce ID,
else `monday-<id>` only if the ledger shows it was exported), then apply the same **ownership
check**: the row's email equals the donor's People personal or household email (trimmed,
case-insensitive), and the amounts agree within 1%. Rows that fail or don't resolve are counted
and stored in D1 for the next file, never written.

Writes, unchanged from `pull` except where DTD's export has less:

- Donations: **Match Status** (mapped from Matching Gift Stage and Employer Identification),
  **DTD Status (raw)** (the stage text as exported), **Match Company** (Company).
- People: **DTD Company** (Company). **DTD Company ID** and **DTD match link** are dropped: the
  export doesn't carry them. Their columns are not created.
- Ledger: `confirmedAt` for every `monday-<id>` row seen, then **Sent to DTD** on Donations.

A paired gift stays `Matched`, as today.

### What keeps running

The hourly cron becomes pairing only, and the nightly Program Summary is unchanged. The
**Matched** counts in the summary keep coming from pairing; DTD stage counts come from the latest
imported statuses, so they lag by up to a week.

### Removed

`src/dtd/client.ts`, the `pull` and `push` jobs, `DTD_PRIVATE_KEY`, `pullOverlapMinutes`, the
`sync_state` watermark, and `dtd.apiBase`. The public key stays only if the member portal widget
config needs it from here (it doesn't today; drop it if unused).

### Write switch

Same `dtd-sync:writes` flag. `off`: the weekly item is created with the file (staff can still use
it), but nothing on Donations or People is written and the ledger isn't confirmed; the inbound
parse logs what it would write. `hold`/`unknown`: the cron skips and the webhook leaves the upload
queued until `on` or `off`.

### Sandbox

`env.sandbox` as today, pointed at the sandbox boards and a sandbox DTD Sync board. The sandbox
To DTD file only includes emails in `push.allowEmails`, so a test upload into DTD's real account
can only create records for staff test addresses (use a test campaign name, and delete them in DTD
afterwards).

### Missed weeks

The weekly item is assigned (People column **Owner**) to the routine's owner, **Felicia Ward** (decided 2026-12-01; Monday user id in config as `routineOwnerId`, not hardcoded), which notifies her.
`sync-watchdog` gets a `dtd-sync:weekly` subject: it alerts in Slack when the newest DTD Sync item
is more than 8 days old without Status `Done`. A gift exported but never confirmed stays in each
week's file until it is confirmed or 90 days past its gift date, then drops out and is counted in
that week's update as `expired unconfirmed`.

### Needs review vs Done

`Needs review` only when staff must act: the file can't be parsed or lacks a required header, or a
`monday-<id>` row (one we exported) fails the ownership check. Rows that don't resolve to a
Donations item (pre-migration gifts, donors on Organizations or People (Historical), gifts not in
Monday) are expected every week: they are counted in the update by reason, not flagged.

### File retention

Both files hold donor names and emails. After a From DTD file is processed, it stays 8 weeks for
re-runs; a weekly cleanup then removes both files from items older than 8 weeks (gated by the write
switch like every other write). Items themselves stay as the run history.

### Program Summary history

Production has no stored DTD records. Once, before the first weekly run, staff export DTD's
Donations CSV for all dates (DTD's records start 2026-07-11, about 155 KB) and drop it on a one-off
`DTD backfill` item. The parse cap is raised from 2 MB to 10 MB for this Worker; if the file is
still bigger, staff export it in date ranges onto separate items. Until it runs, the summary notes
that DTD counts start from the first import.

## Builder's calls (decided here, change if wrong)

- Weekly, Monday morning. 90-day export window; 45-day outbound window, but unconfirmed gifts stay
  in the file up to 90 days past their gift date.
- One board item per week holds both files.
- Raw stage text stored in DTD Status (raw), so a mapping can be fixed without re-importing.
- Needs review only for parse failures and ownership failures on our own exported gifts.
- Files removed after 8 weeks; one-time backfill from July 1, 2025 with a 10 MB cap.

## Left to the builder

- **First, prove the Identifier round trip.** Import one record for a staff test address through
  DTD's Data Import (test campaign name), then confirm the Donations CSV export shows the same
  `monday-<id>` Identifier. If DTD replaces or drops it, stop and redesign confirmation before
  building the ledger: the fallback is matching on email, amount and date, which is weaker than the
  ownership check. Delete the test record in DTD afterwards.
- **The export's exact header names and stage values.** Before mapping, get one real Donations
  CSV (staff download it; David reviews the header row and the distinct values of Matching Gift
  Stage and Employer Identification). Build `statusLabels` from those, replacing today's API
  keyword keys. Unknown values map to `Other`, as today.
- Whether **Identifier** in DTD's export for Funraise gifts equals Monday's Funraise ID, and for
  Salesforce-era gifts the 15- or 18-character Id (the API design had the same open question).
- Board creation script (extend `scripts/setup-columns.mjs`), webhook registration, migrations for
  the ledger change, README, manual chapter, UAT script and staff runbook.
