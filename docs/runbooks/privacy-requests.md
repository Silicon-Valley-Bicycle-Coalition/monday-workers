# Privacy requests: see, correct, stop fundraising, remove

**Status: draft for Deanna's approval** (issue
[#2](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/2)). Nothing here
is in use until the revised privacy policy is published. The policy draft promises: "You can ask
what personal information we hold about you, ask us to correct it, or ask us to remove it or stop
using it for fundraising, including any wealth-screening information … We will reply within
30 days." This runbook is how staff keep that promise. It isn't a legal opinion.

## Decisions needed before use

| # | Decision | Suggested |
|---|---|---|
| 1 | Who answers requests | One named staff member, with a backup; the IT volunteer helps with the technical steps |
| 2 | Reply time | Acknowledge within 5 working days; finish within 30 days |
| 3 | Keep a suppression record after a removal | Yes: name, email and the removal date only, so the person isn't re-added by the next gift or import |
| 4 | Where the request log lives | A private monday board, or a sheet in the development team's Drive, seen only by the people in decision 1 |
| 5 | Backup retention | Set one for `monday-backup` snapshots (they're kept indefinitely today), or keep the policy's backup sentence |

## 1. Receive and log

Requests reach `svbc@bikesiliconvalley.org`, the contact form, a phone call or a staff member.
Forward each one to the person in decision 1. Log:

- date received, how it came in, and the requester's name and email;
- the request type: **see**, **correct**, **stop fundraising**, or **remove**;
- the date acknowledged, each system checked (section 3), and the date finished;
- what was kept and why (for example, gift records for tax purposes).

Keep the log for as long as the gift records it mentions. It holds only what's above, never the
data that was exported or removed.

## 2. Confirm who is asking

- **Reply only to an email address or phone number already on the person's record.** If the
  request came from another address, send the reply to the address on file and ask the person to
  confirm from there.
- Don't ask for ID documents. SVBC holds nothing that needs more than this, and collecting ID
  creates a new record to protect.
- A request about someone else (a spouse, a parent, a deceased donor's family) needs that person's
  own confirmation, or the executor's for a deceased donor. Ask Deanna before acting.
- Acknowledge within 5 working days (decision 2): say what you received and when you'll finish.

## 3. Where a person's data is

Search each place by email address, then by name and postal address. Record each one in the log,
even when nothing is found.

| Place | What it holds | Who can search it |
|---|---|---|
| monday: People and People (Historical) | Contact details, membership, rollups, timeline (emails, calls, notes), employer | CRM staff |
| monday: Donations | Each gift, linked to the person | CRM staff |
| monday: Wealth Screening (private) | Purchased Windfall estimates, frozen since July 2025 | The three staff with access |
| monday: other boards | Volunteers, event registrations, Pledge to Ride, Sponsorships, Organizations' contacts, Benevity Uploads, DTD Sync, contact-form items | CRM staff (search the whole account) |
| Mailchimp | Email address, merge fields, tags, consent, email activity | Communications staff |
| Funraise | Donor profile, gifts, saved payment methods (held by the payment processor) | Development staff |
| Eventbrite | Orders and attendee answers | Events staff |
| QuickBooks Online | Customer record and gift transactions | Finance |
| Benevity Causes Portal | Workplace gifts and the donor's own sharing choices | Development staff |
| Double the Donation | Gift and employer records synced for matching | Development staff |
| Retained Salesforce org (read-only) | Full pre-migration history, including Windfall and political fields | IT volunteer |
| `monday-backup` snapshots (Google Drive, encrypted) | Every nightly copy of monday, kept indefinitely | IT volunteer; see section 5 |
| Gmail, Google Drive, Box | Correspondence and files staff keep | Each staff member searches their own |
| Zoom Phone | Call and text logs (when `zoom-phone-sync` goes live, also timeline entries in monday) | Admin |
| Worker databases (Cloudflare D1) | Short-lived copies of incoming gifts and orders, purged on schedules (for example `funraise-sync` 90 days after the write, 365 days if never written); member-portal sign-in records, purged after 24 hours | IT volunteer; usually nothing to do |
| Windfall | The list SVBC uploaded for screening | Windfall (ask them, section 4) |

## 4. Act on the request

### See

Send the person, within 30 days, a plain summary of what SVBC holds:

- contact details, membership status and dates, and email preferences;
- gift history (the member portal already shows it to them);
- events and volunteer shifts;
- that SVBC holds wealth-screening estimates about them, if it does, with the categories (net
  worth range, employment, giving and property indicators). Send the values only if they ask for
  them.

Don't send internal notes about other people, or staff opinions, without checking with Deanna.

### Correct

Change the record at its source so the next sync doesn't undo it:

- contact details: People in monday (Mailchimp and the portal pick them up);
- employer: the Employer column on People;
- a gift: Funraise or QuickBooks, as finance directs; the Donations board follows.

Wealth-screening estimates can't be "corrected", because they're a vendor's model. If someone
disputes one, delete their row on the Wealth Screening board.

### Stop fundraising

1. Tick **Do Not Solicit** on their People item. On its next sync `mailchimp-sync` adds the
   `do-not-solicit` tag, which fundraising sends and Customer Journeys exclude; newsletters still
   go out (`mailchimp-sync/README.md`, "Do Not Solicit").
2. If they also want no newsletters, have the compliance owner set **DNS Reason Status** to
   "Confirmed". `mailchimp-sync` then unsubscribes their Personal Email in Mailchimp. Tick
   **Member Emails Off** too, which stops renewal and stewardship emails.
3. Delete their row on the Wealth Screening board, if there is one.
4. Tell development staff to leave them off call lists and personal asks.

They still get receipts, tax letters and messages about events they register for.

### Remove

1. Do everything under **Stop fundraising** first, including step 2.
2. **Keep what the law requires.** Gift records needed for tax and audit stay in QuickBooks and
   on the Donations board. Ask finance how long. Replace the person's name on those gifts with
   "Removed on request, YYYY-MM-DD" only if finance agrees the books still work.
3. Delete the person's other monday items (People or People (Historical), event and volunteer
   rows, Wealth Screening row) and their timeline.
4. **Mailchimp:** use "Permanently delete" rather than archive, so a later import can't re-add
   them. (Mailchimp then blocks re-adding that address without the person signing up again.)
5. Funraise, Eventbrite, Double the Donation: delete or anonymise the donor or attendee record
   where the vendor allows it; note in the log where it doesn't.
6. Retained Salesforce org: the IT volunteer deletes the Contact, or records that the org is
   read-only and will be closed.
7. Add the suppression record (decision 3).
8. Backups: see section 5.

## 5. Backups

`monday-backup` keeps an encrypted copy of monday every night, indefinitely. A removed person is
still in every snapshot taken before the removal. Don't edit snapshots. Instead:

- never use a snapshot for fundraising or lists; it is only for recovering from a failure;
- after any restore, re-apply every removal in the request log before the restored data is used;
- if decision 5 sets a retention period, old snapshots, and the removed person with them, age out.

## 6. Reply and close

Write back to the address on file: what you did, what you kept and why (for example "gift records
we must keep for tax purposes"), and that removed data may stay in encrypted backups that aren't
used for fundraising. Fill in the finished date in the log.

## Sources

- Policy draft: [`docs/reviews/2026-12-01-privacy-policy-draft.md`](../reviews/2026-12-01-privacy-policy-draft.md)
- Groundwork and vendor list: [`docs/reviews/2026-12-17-privacy-policy-groundwork.md`](../reviews/2026-12-17-privacy-policy-groundwork.md)
- Do Not Solicit and opt-outs: `mailchimp-sync/README.md`, "Do Not Solicit"
- Backups: `monday-backup/README.md`, "Retention"
- Wealth Screening board: [`windfall-private-board.md`](windfall-private-board.md)
