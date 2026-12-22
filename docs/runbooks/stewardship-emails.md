# Stewardship emails sent by mailchimp-sync

The two welcome emails, three renewal reminders and the lapsed email, sent by the `mailchimp-sync` Worker through
Cloudflare Email Service as **Silicon Valley Bicycle Coalition <membership@bikesiliconvalley.org>**.
Who gets which email and when: `mailchimp-sync/README.md`, "Stewardship emails". Design:
`docs/superpowers/specs/2026-11-29-stewardship-email-from-worker-design.md`.

The old path, `docs/runbooks/stewardship-sequences.md`, is this file. The monday CRM Sequences it
described are retired (step 12).

Copy: Felicia's Google Doc "2026 Donor Stewardship Email Sequences" (approved 2026-11-19). The copy
now lives in one place, one Markdown file per email in `mailchimp-sync/src/stewardship/copy/`, which
staff can read and propose changes to on GitHub (how: `copy/README.md`); the Google Doc is history.
The staff page, `https://email.bikesiliconvalley.org/stewardship/emails`, shows each email, who gets
it and when, and its copy version. `scripts/build-stewardship-emails.mjs` renders previews with sample
values into `docs/email-branding/stewardship/`. Photos are cropped and hosted
at `https://images.bikesiliconvalley.org/email/` (the R2 bucket `svbc-email-images`, `r2.dev` off). Names
end in a hash of the file and are cached for a year, so a new photo gets a new name. They are 1120 px wide (2x the email) and cut from the originals Felicia sent on 2026-11-30. Each email
has one photo, chosen for people seen close up rather than from behind (Clarrissa's review, 2026-11-30).

How the emails are doing (sent, bounced, unsubscribed, renewed, gifts, events) is on the Member Email Results board: `docs/runbooks/member-email-results.md`.

## Why the Worker sends

monday Sequences wrote a bare `From: membership@bikesiliconvalley.org` with no display name, and
neither Gmail's "Send mail as" nor the Sequence editor could set one (tested 2026-11-25). The Worker
sets the name itself. It also keeps a ledger, so no one gets the same email twice, and gives members
a link that stops member emails without touching the newsletter.

## Where things stand

- [x] Worker code in `mailchimp-sync/src/stewardship`, ledger migration `0010`, the unsubscribe
      page, the sandbox lock on the send-email binding.
- [x] Setup steps 1–9, done 2026-11-30: zone backed up (`monday-migration/backup/`), apex
      onboarded (only `cf-bounce` records added; apex MX, SPF and `_dmarc` unchanged), SBFM skip
      rule, secret in both environments, Member Emails Off on both People boards
      (`boolean_mm9ky1vc` on People), seed applied (278 ticked: 414 tagged, 136 with no People
      item), Felicia approved the copy.
- [x] Sandbox run 2026-11-30, from main at PR 172: 15 sent to the sink, all `written`. Worker mail
      passes SPF (`bounces@cf-bounce.bikesiliconvalley.org`), DKIM (`d=bikesiliconvalley.org`,
      selector `cf-bounce`) and DMARC at Gmail.
- [x] Production `stewardship` block (step 10): PR 174, merged 2026-11-30 23:22 UTC. The first sends
      go out at the next 15:00 UTC run.
- [x] Catch-up (migration `0012`, `catchUpFrom`, preview): PR 177, merged 2026-12-01; `0012` applied in
      production and deployed (version `ba09efd8`, 03:42 UTC). First catch-up run 15:00 UTC 2026-12-01
      (preview: 81 emails, one run).
- [x] Lapsed email: PR 178, merged 2026-12-01 03:49 UTC, sending in production from the 15:00 UTC
      run that day (107 in that first catch-up run, 142 by 2026-12-08, all `written`). Copy approved by
      David (2026-12-01); it shares welcome 1's group-ride photo. The `Lapsed: 1 week after` label is on the
      🔒 Stewardship Email column of People and People (Historical) at label id 11, in the sandbox and
      production (added 2026-12-01). Without the label the run sends no lapsed email
      (`stewardship-label-missing`).
- [x] Sequences retired (step 12): the five stewardship Sequences and `TEST: HTML renewal (do not
      use)` deleted 2026-11-30, all already inactive with no one enrolled. The two Smart Cycling
      Sequences on another board are unrelated and stay.
- [ ] Staff audit and opt-out hardening (PR after 176): apply migration `0011`, then the steps in
      "After the audit changes" below.

## After the audit changes

The Markdown copy, staff page, saved opt-outs, bounce skips, suppression handling and renewal credit.

1. **Apply migration `0011`** before deploying the build that uses it (the unsubscribe page writes
   to the new table):
   ```sh
   pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
   pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
   ```
2. **Timeline activity** (done 2026-11-30). Monday can't rename a custom activity (no API mutation,
   and the UI offers only delete), so a new one, **Member email** (`daf5d009-326a-4abd-be29-eaeec741430c`),
   was created and `stewardship.timelineActivityId` points at it in both configs. Entries made before
   this deploy stay under **Mailchimp email** (`8a429b81-…`), which the Journey send log (`journeyLog`,
   off) still uses. Don't delete it: that may remove those entries.
3. **Leave Cloudflare's "Drop suppressed recipients" off** for `bikesiliconvalley.org` (Email Sending >
   the domain > Settings; checked off 2026-11-30 through the API, `drop_suppressed_recipients: false`,
   on `mail.bikesiliconvalley.org` too). Off, a suppressed address makes the send throw `E_RECIPIENT_SUPPRESSED`,
   which the Worker records as "Not delivered" on the person's timeline. On, the send would look
   successful and nobody would know.
4. **Unsubscribe headers are DKIM-signed** (checked 2026-11-30). Gmail's own unsubscribe button needs
   `List-Unsubscribe` and `List-Unsubscribe-Post` covered by the signature. A test sent from
   `membership@` through Email Sending to a staff Gmail showed `DKIM-Signature: d=bikesiliconvalley.org;
   s=cf-bounce; h=List-Unsubscribe-Post:List-Unsubscribe:Reply-To:To:Subject:Date:From:…` (Cloudflare's
   own `d=cloudflare-smtp.org` signature covers the same list), with SPF, DKIM and DMARC passing.
   Cloudflare signs after the Activity log's copy is stored, so the log's raw message has no
   `DKIM-Signature`; check a delivered copy (Gmail, **Show original**) if this ever needs redoing.
5. **"Needs data" view on People** (done 2026-11-30: **Needs data: no gift**, view `294698310` on
   production People) for members the emails skip for having no gift: Membership Status is Active,
   Member Type is New, Last Gift Amount is empty, newest Member Since first. A gift of $0 isn't
   caught by the filter but is skipped too. The daily log's
   `skippedNoGift` counts them (193 of 222 skipped on 2026-11-24 were New); the view lets staff fix
   the records instead of reading logs.

## What reaches Monday

On the person's timeline (Emails & Activities), each entry dated when it happened:

| Entry | When |
|---|---|
| The email's subject, summary the email's name | Sent. The content gives the preview line, the gift amount or Member Until it was filled with, the copy version, and a link to the email on the staff page ("the copy has changed since" when it has). |
| Not delivered: *subject* | Cloudflare refused the address (it bounced or marked an earlier email as spam). Check the address. Never retried. |
| Unsubscribed from member emails | The person used an email's unsubscribe link (names which email), or turned member emails off in the member portal while signed in. Member Emails Off is ticked. |
| Turned member emails back on | The person, signed in to the member portal, turned them back on. Member Emails Off is unticked. |
| Renewed after a reminder | Member Until moved on after at least one reminder or the lapsed email; names the last one. |

On People: the 🔒 Stewardship Email label (the last email, cleared after a renewal) and Member Emails
Off. Opens are not tracked (Apple Mail's privacy protection makes them meaningless) and clicks are in
Google Analytics by `utm_campaign`.

Totals by email, from D1 (from `mailchimp-sync/`):

`stewardship_sends.error` holds the provider's error code, then `: ` and its message with any
address scrubbed (rows from before 2026-12-02 hold the code alone), so match the code with `LIKE`.

```sh
pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT stage, count(*) AS sent, sum(renewed_at IS NOT NULL) AS renewed_after, sum(error LIKE 'E_RECIPIENT_SUPPRESSED%') AS suppressed FROM stewardship_sends WHERE created_at >= date('now', '-90 days') GROUP BY stage"
pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT coalesce(stage, 'unknown') AS from_email, count(*) AS unsubscribed FROM stewardship_unsubscribes WHERE requested_at >= date('now', '-90 days') GROUP BY stage"
```

`renewed_after` credits every reminder a renewing person got, so the stages overlap; a person counts
once per renewal in the timeline entries.

## Setup, in order

Do these before the first send. Steps 1–4 touch the `bikesiliconvalley.org` zone and need Cloudflare
access. SVBC's mail is Google Workspace with DMARC `p=reject; adkim=s; aspf=s`, so a change to the
apex MX, SPF or `_dmarc` records can bounce staff mail.

1. **Back up the DNS zone** for `bikesiliconvalley.org`. Export it and keep the file.
2. **Onboard `bikesiliconvalley.org` in Cloudflare Email Sending.** Today only
   `mail.bikesiliconvalley.org` is onboarded (`member-portal`, `report-digests`). The new records
   go on `cf-bounce` and a DKIM selector. Compare the zone with the backup afterwards: the apex MX,
   apex SPF and `_dmarc` records must be **unchanged**.
3. **Send a test** from `membership@bikesiliconvalley.org` to a Gmail and an iCloud address. In the
   message source, SPF, DKIM (`d=bikesiliconvalley.org`) and DMARC must all pass.
4. **Custom domain `email.bikesiliconvalley.org`** for the unsubscribe page.
   - Check no DNS record exists at `email.bikesiliconvalley.org` (none on 2026-11-29). A Custom Domain
     can't be created over one.
   - Merging to `main` triggers a production deploy once the CI deploy tokens exist. That deploy
     creates the custom domain from `cloudflare.config.ts`. It serves 404 until `stewardship` is configured.
   - Add `email.bikesiliconvalley.org` to the Bot Fight / SBFM skip rule, so mail providers' one-click
     POSTs aren't challenged (the ids are in the project memory note "Cloudflare zone SBFM skip
     rule"). Without it the zone challenges every non-browser client.
5. **Set the secret:** `cd mailchimp-sync && pnpm exec cf workers secrets update STEWARDSHIP_UNSUBSCRIBE_SECRET --worker svbc-mailchimp-sync`
   (and again with `--worker svbc-mailchimp-sync-sandbox`). Use a long random value. Without it the unsubscribe page
   answers 503 to everyone and the run logs `stewardship-no-secret`.
6. **Add Member Emails Off** to People: a checkbox, staff-editable. Don't mark it 🔒: staff and the
   member portal both set it, so it is deliberately not in `MARKED_COLUMNS`. Then, from
   `people-reclassification/`, copy it to People (Historical):
   `node scripts/match-people-columns.mjs --config config/svbc.json --apply`. Without it
   `people-reclassification` refuses every move. Put the new column id in `stewardship.columns.memberEmailsOff`.
   Production People is `18437909781`; sandbox has `boolean_mm9knsht`.
7. **Apply migration `0010`** (the `stewardship_sends` ledger):
   ```sh
   pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
   pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
   ```
   **Migration `0012`** (the `stewardship_state` cursor, see "How it behaves at launch") goes the same
   way, and a deploy that reads it needs it applied first. These apply every pending migration, `0011`
   (saved opt-outs, copy versions) and `0012` included, so run them before deploying the catch-up build.
   The sandbox D1 already has the cursor table, applied under its earlier name
   `0011_create_stewardship_state.sql`; `0012` creates it only if missing, so it applies cleanly there:
   ```sh
   pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
   pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
   ```
8. **Seed Member Emails Off** for people who opted out of renewal reminders in Salesforce. They carry
   the Mailchimp tag `renewal-opt-out` (`renewal-opt-out.mjs` tagged every one, and also unticked
   their Renewal Reminders). The script reads the tag only: Mailchimp returns Renewal Reminders on
   every member, unticked for nearly everyone who isn't an active member, so the interest would tick
   thousands. That was a member-mail opt-out, so the box must be ticked before the first send.

   The script reads the board and columns from the config's `stewardship` block, and
   `config/svbc.json` has none yet. Copy `config/svbc.json` to a scratch file **outside the repo**
   (say `~/stewardship-seed.json`), put the step 10 block in it with the real `memberEmailsOff` id,
   and pass that. Don't edit `config/svbc.json` for this. From `mailchimp-sync/`, with
   `MAILCHIMP_API_KEY` and `MONDAY_API_TOKEN` in the shell:
   ```sh
   node scripts/seed-member-emails-off.mjs --config ~/stewardship-seed.json            # dry run
   node scripts/seed-member-emails-off.mjs --config ~/stewardship-seed.json --apply
   ```
   The dry run prints counts only. Expect about **137** tagged addresses (the count on 2026-11-24);
   if it is far off, stop and find out why before `--apply`. It matches by Personal Email, skips items
   already ticked, never unticks one, and doesn't touch Mailchimp. Re-running is safe. Delete the
   scratch file afterwards.
9. **Felicia approves the copy** (asked 2026-11-24): the renewal date wording, photos, greeting
   ("Dear Friend," when First Name is blank), layout and the footer link "Unsubscribe from member emails".
10. **Set `stewardship` in `config/svbc.json`** with the full block:
    ```json
    "stewardship": {
      "send": true,
      "boardId": 18437909781,
      "columns": { "email": "email_mm8nx6qg", "label": "color_mm98qe1j",
        "membershipStatus": "color_mm8ng6nw", "membershipTier": "color_mm8n5hh8",
        "memberType": "color_mm8pz9ry", "memberSince": "date_mm8nemca", "memberUntil": "date_mm8n6xgb",
        "hasActiveRecurringGift": "boolean_mm8nmjs9", "doNotSolicit": "boolean_mm8nf0wq",
        "lastGiftAmount": "numeric_mm8pd89h", "firstName": "text_mm8scaqj",
        "memberEmailsOff": "boolean_mm9ky1vc", "emailConsent": "color_mm8ntb35" },
      "plan": { "labels": { "welcomeDayAfter": "Welcome: day after", "welcome3Weeks": "Welcome: 3 weeks",
          "renewal3Weeks": "Renewal: 3 weeks before", "renewal1Week": "Renewal: 1 week before",
          "renewalDayOf": "Renewal: day of", "lapsed": "Lapsed: 1 week after" },
        "activeStatusValue": "Active", "lifetimeTierValue": "Lifetime", "newMemberTypeValue": "New",
        "catchUpDays": 2, "renewalMonthsEarly": 1, "renewalMinGapDays": 3,
        "welcomeMaxDaysLate": 60, "catchUpFrom": "2026-11-01",
        "lapsedStatusValue": "Lapsed", "lapsedDaysAfter": 7, "lapsedMaxDaysAfter": 60,
        "undeliverableConsentValue": "Cleaned" },
      "email": { "from": "membership@bikesiliconvalley.org", "fromName": "Silicon Valley Bicycle Coalition",
        "replyTo": "membership@bikesiliconvalley.org", "unsubscribeBaseUrl": "https://email.bikesiliconvalley.org",
        "sandboxSink": null },
      "timelineActivityId": "daf5d009-326a-4abd-be29-eaeec741430c",
      "copySourceUrl": "https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/blob/main/mailchimp-sync/src/stewardship/copy",
      "maxSendsPerRun": 100
    }
    ```
    `catchUpFrom` (2026-11-01, the migration) is where the first catch-up window starts; `welcomeMaxDaysLate`
    (60) is how long after Member Since a welcome 1 may still go. `memberEmailsOff` is the column
    from step 6. `send: true` sends; `false` stops the
    emails and keeps the unsubscribe page up (see Turning it off). Every key is required: a block missing
    one fails validation, which fails the tests and would stop the whole Worker. The old
    `renewalOptOutTag`, `renewalInterest`, `welcomeInterest` and `maxWritesPerRun` keys are refused.
    Links are tagged `utm_source=membership` (it was `monday`), `utm_medium=email` and `utm_campaign=`
    `new-member-welcome-1`, `new-member-welcome-2`, `membership-renewal-3wk`, `membership-renewal-1wk`,
    `membership-renewal-dayof`, `membership-lapsed`.
11. **Deploy, then test.**
    1. Set `mailchimp-sync:writes on` for the environment you're testing, **before** deploying a build
       that reads the switch (`scripts/flags.mjs mailchimp-sync writes on --env sandbox`).
    2. Deploy the sandbox (`pnpm run deploy:sandbox`). Its sends go only to
       `sandbox@bikesiliconvalley.org` (the binding's `allowedDestinationAddresses`, and the wrapper).
       Run it against a People item that has a gift and a Member Until, and forward the six emails
       to staff.
    3. Look at all six in an inbox, on a phone as well. Check the sender name, reply-to, the links
       and UTM tags, and that **Unsubscribe from member emails** opens a confirm page. Click it in the
       sandbox only: it ticks Member Emails Off on that item.
    4. **Preview the backlog before the first production run with catch-up.** From `mailchimp-sync/`:
       ```sh
       MONDAY_API_TOKEN=... node scripts/stewardship-preview.mjs --config config/svbc.json [--from YYYY-MM-DD]
       ```
       It reads People and prints, per stage, how many emails the first run would send. It writes
       nothing and calls only Monday. The counts are an **upper bound**: it can't see the ledger, so
       anyone already emailed is still counted, and it can't tell a late welcome from an on-time one.
       If a cursor exists, read it
       (`pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT value FROM stewardship_state"`)
       and pass `--from` as that value **plus one day** (it returns `2026-12-03`, so `--from 2026-12-04`);
       without it the window starts at `catchUpFrom`. If the numbers look wrong, stop. **Never preview by
       running the Worker with writes `off`:** that advances the cursor and drops the backlog.
    5. Before the production deploy, confirm `mailchimp-sync:writes` is `on` in production:
       `node scripts/flags.mjs status --env production` (from the repo root). Under `off` the run only
       logs what it would send; under `hold` it skips.
    6. Merge, deploy production (`pnpm run deploy`).
12. **Retire the Sequences.** In monday CRM, deactivate (they already are) and then delete the five
    Sequences and `TEST: HTML renewal (do not use)`. The five label automations were never built.

## How it behaves at launch

- **Catch-up rule.** Each run looks at a window of due dates, from the day after the last good run
  through today (`plan.catchUpFrom`, 2026-11-01, before the first run). Each person gets **only the
  latest email due in that window**, so a run after a gap sends one email, not a burst. Never
  backwards: nothing at or before the person's current label.
- **Per-stage limits.** A renewal reminder only while today is on or before Member Until. A late
  3-week or 1-week reminder is held when the next reminder is due within `renewalMinGapDays` (3)
  days, so nobody gets two a day or two apart; day-of is never held. Welcome 1
  up to `welcomeMaxDaysLate` (60) days after Member Since. Welcome 2 only on its normal window
  (`catchUpDays` after its own date) and never after a late welcome 1 (one sent more than
  `1 + catchUpDays` days after Member Since). Someone who joined before launch and got a late welcome
  gets no second.
- **The cursor.** D1 `stewardship_state.last_good_day` (migration `0012`). It moves to today only
  after a run with nothing deferred (cap, outage, stop, D1 error) and no send rejected or failed to
  render this run. Under the cap (`maxSendsPerRun`) on-time sends go first, then late ones by the
  soonest day they stop going, so a backlog of late ones can't hold up today's.
  Under `off` it always moves. Otherwise it stays, so the next good run's window
  starts where the last good one ended. A failed cursor read plans the normal window and leaves the
  cursor alone. Look at it with:
  `pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "SELECT value FROM stewardship_state"`.
- **First run.** With no cursor the window starts at `catchUpFrom`, so the first production run picks
  up everyone the migration left out whose window is still open. Run the preview first (step 11.4).
- **The lapsed email.** Someone whose Membership Status is `Lapsed` gets one email
  `lapsedDaysAfter` (7) days after Member Until, and up to `lapsedMaxDaysAfter` (60) days after it,
  whatever the window, but only if Member Until is on or after `catchUpFrom`, so the first run reaches
  anyone who lapsed since the migration, not 60 days back. Once per
  term: the `Lapsed: 1 week after` label and the ledger's Member Until key stop a second, and a
  renewal clears the label (and credits the lapsed email, "Renewed after a reminder"). Before it
  ships, add that label to the 🔒 Stewardship Email column on
  People and People (Historical), with the same label id (`people-reclassification`'s
  `match-people-columns.mjs` checks). Each run reads the column's labels first; while one is
  missing it logs `stewardship-label-missing` with the stage and holds that stage back (below).
  Nobody else whose membership already lapsed is emailed.
- **Who is skipped:** Member Emails Off (or an opt-out saved but not yet ticked) on the person's
  item or on any other People item with the same Personal Email, Do Not Solicit, no
  Personal Email, a Personal Email whose Mailchimp consent is Cleaned (it bounces), no gift on record
  (222 active members on 2026-11-24, 193 of them Member Type New), recurring donors, Lifetime, not
  Active (except `Lapsed`, for the lapsed email, which skips all the rest the same way). Mailchimp
  unsubscribes are not checked, on purpose: someone unsubscribed from the
  newsletter still gets member mail, since these emails are about their own membership and carry
  their own unsubscribe. If someone complains, untick nothing: tick Member Emails Off.
- **A missing label holds its stage back.** monday won't create a status label on write, so a send
  whose label isn't on the Stewardship Email column would go out and then fail its label write every
  day. Each run reads the column's labels first and, for a stage whose label is missing, logs
  `stewardship-label-missing` (the stage key), leaves that stage's owed repairs alone and sends none
  of it: a lapsed email is just dropped for the day (it ignores the cursor, so it goes once the label
  exists, within its 60 days); any other stage's sends are deferred, which holds the cursor so they
  catch up once the label is added. If the label read itself fails (`stewardship-labels-read-failed`)
  the run goes on as if every label were there.
- **After the first morning**, read the log line `stewardship-run` (counts: `welcome`, `renewal`
  (the three reminders) and `lapsed` are emails sent; `skippedNoGift` is people due an email but with
  no gift; `skippedOptOut` and `skippedUndeliverable` are people left out for an opt-out or a Cleaned
  address; `skippedBounced` is people whose address hard-bounced or who reported an email as spam (see "Bounces"); `skippedBadAddress` is people whose Personal Email is not one usable address (two
  addresses in the cell, a name, a stray space), so fix it on People; `skippedLabelMissing` is sends held back for a missing label (non-lapsed ones are in
  `deferred` too); `windowFrom` is the window's first day, `late` counts sends whose due
  date was before today less `catchUpDays`, never the lapsed email, `cursorAdvanced` says whether the cursor moved) and the Email Sending log in Cloudflare.
- **Replies** go to `membership@`, which Martha manages in Gmail. The mailbox is no longer connected
  to Monday for these emails.
- **A person's timeline** shows one entry per send, titled with the subject (see What reaches Monday).

## Bounces

Cloudflare accepts an email before the receiving server answers, so a bounce arrives after the
Worker has recorded the send. Email Sending publishes each bounce and spam complaint to a queue
(`mailchimp-sync-email-events`), and the Worker (`src/stewardship/bounces.ts`) then:

- adds **Not delivered: <subject>** (or **Reported as spam: <subject>**) to the person's People
  timeline, with the receiving server's reason;
- records it in D1 `stewardship_bounces`, keyed by a fingerprint of the address (never the address);
- from the next daily run, sends no member email to an address that **hard-bounced** until the
  person's Personal Email is a different address, and none to a person who **reported spam**. A soft
  bounce is recorded only. The run log counts these as `skippedBounced`.

A full mailbox counts as a hard bounce when the receiving server calls it permanent. Nothing is
unticked or cleared when an address is fixed: correcting Personal Email on People is the whole fix.

**Production only.** Sandbox and production send from the same address on the same domain, and a
subscription is per domain, so a sandbox subscription would receive real members' bounces. The
sandbox has the queue and consumer but no subscription.

**Set up, once, before the deploy that adds the consumer** (from `mailchimp-sync/`):

```sh
pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
for q in mailchimp-sync-email-events mailchimp-sync-email-events-dlq \
         mailchimp-sync-email-events-sandbox mailchimp-sync-email-events-sandbox-dlq; do
  pnpm exec cf queues create --queue-name "$q" --settings-message-retention-period 1209600
done
CLOUDFLARE_ACCOUNT_ID=f323cb191edeb5d30acc4d289427a010 \
  pnpm exec wrangler queues subscription create mailchimp-sync-email-events \
  --source email.sending --events message.bounced,message.complained \
  --zone-id <bikesiliconvalley.org zone id> --domain bikesiliconvalley.org
```

The subscription stays on Wrangler (with its own login): cf's `queues subscriptions create` has no
email-sending source.

A deploy fails while a queue it consumes doesn't exist, and CI holds the production deploy until
migration `0014` is applied.

**Checking.** Counts by kind, and events whose timeline entry is still owed:

```sh
pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql \
  "SELECT kind, count(*) AS n, sum(written_at IS NULL) AS unwritten FROM stewardship_bounces GROUP BY 1"
```

Log events: `stewardship-bounce-recorded`, `stewardship-bounce-unmatched` (an event for a send this
environment didn't make, or one from before message ids were kept; dropped after three tries),
`stewardship-bounce-unparsed` (Cloudflare's event didn't have the documented fields: read the key
names it lists and fix `bounces.ts`), `stewardship-bounce-dead-letter`, `stewardship-skipped-bounced`,
`stewardship-pauses-read-failed` (nothing was sent that run; the next run catches up).

**Releasing a pause by hand** (a mailbox that was full and is now fine, or a complaint the person
says was a mistake): delete the person's rows, using the item id from the People item's URL.

```sh
pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql \
  "DELETE FROM stewardship_bounces WHERE item_id = '<item id>'"
```

That releases the pauses recorded against that item. A person paused through another item that
shares the same Personal Email needs that item's rows deleted too.

**Rotating `STEWARDSHIP_UNSUBSCRIBE_SECRET` releases every hard-bounce pause**, because the
fingerprints are keyed with it and stop matching (complaint pauses hold, by item id). The bounced
addresses then get one more email each, which bounces and pauses them again.

Cloudflare keeps its own suppression list as well (hard bounces 7 days or for good, complaints for
good): an address on it is refused at send time, which the run records as "Not delivered" too.
Remove it there (Email Service > Email Sending > Suppressions) before expecting a send to go.

Bounces of sends made before this was deployed (2026-12-01's three were marked by hand) match
nothing and are dropped.

## Turning on the portal link

The footer's "Unsubscribe from member emails" link can open the member portal's email settings
instead of the unsubscribe page (design:
`docs/superpowers/specs/2026-11-30-unsubscribe-link-portal-session-design.md`). The
`List-Unsubscribe` header, and so a mail app's own unsubscribe button, keeps the unsubscribe page
either way, and links in emails already delivered keep working.

Order matters. A Worker can't bind an entrypoint that isn't deployed, the sandbox deploy job never
applies migrations, and CI deploys `member-portal` before `mailchimp-sync`. So `mailchimp-sync`
merges first, in its own pull request.

1. **`mailchimp-sync`**: apply migration `0013`, then merge and let it deploy (it adds the
   `MemberEmails` entrypoint and changes nothing a donor sees).
   ```sh
   cd mailchimp-sync
   pnpm exec cf d1 migrations apply 12d8cae3-159d-47d0-a6e4-d2deb459a627 --mode sandbox
   pnpm exec cf d1 migrations apply af80fc24-f94e-4b6c-a4e1-64e48f0eac05
   ```
2. **`member-portal`**: apply migration `0010` to both databases, then merge and let it deploy.
   ```sh
   cd member-portal
   pnpm exec cf d1 migrations apply 490a0d98-e168-46eb-a4ee-ef28ecf92043 --mode sandbox
   pnpm exec cf d1 migrations apply de5bdf9d-d1fd-4f8c-aeb5-d49df43a6c41
   ```
3. **Check the sandbox.** Build a link for a sandbox test person (the token is the one the
   unsubscribe page takes; copy `t=` from a sandbox email's footer link) and open
   `https://member.sandbox.bikesiliconvalley.org/email-settings?lang=en&t=<token>`. It should land
   on Email settings with no name or address shown. Turn Member emails off: Member Emails Off is
   ticked on the sandbox person, and On is now disabled. Open `/en/portal/giving` in the same
   browser: it asks you to sign in.
4. **Point the emails at it.** In a follow-up pull request add to `stewardship.email` in
   `mailchimp-sync/config/sandbox.json`, then `config/svbc.json`:
   ```json
   "preferencesBaseUrl": "https://member.sandbox.bikesiliconvalley.org"
   ```
   (production: `https://member.bikesiliconvalley.org`). `config/split.test.ts` pins each.

**To go back**, remove `preferencesBaseUrl`: new emails carry the old link again. Links already
sent to the portal keep working while the portal is deployed.

What a person can do from the link: turn Member emails or the Newsletter off. Turning either back
on needs a sign-in, so a forwarded email can't undo someone's opt-out.

## Turning it off

- **Stop only the stewardship emails:** set `stewardship.send` to `false` in `config/svbc.json` and
  deploy. The daily run finishes any saved opt-outs, logs `stewardship-sending-off` and does nothing
  else (no sends, no repairs, no label clears), and the unsubscribe page keeps working. The cursor
  stays, so when you turn it back on the next run catches up (latest due only).
- **Stop everything:** `mailchimp-sync:writes hold` (`scripts/flags.mjs mailchimp-sync writes hold`).
  The daily run skips, and every other part of mailchimp-sync holds too. The cursor stays, so the next
  good run catches up.
- **`off` drops, it doesn't pause.** `off` logs `stewardship-would-send`, sends nothing and advances
  the cursor, so what it skipped stays skipped. For a maintenance pause use `send: false` or `hold`,
  which both catch up afterwards. A run that doesn't finish its work (a failed People read, sends
  deferred by the cap or an outage, a rejected send) also leaves the cursor in place.
- **Rolling back to a build without the lapsed stage:** first settle any lapsed sends still owed a
  label, or that build's repair fails on them every day:
  `pnpm exec cf d1 query af80fc24-f94e-4b6c-a4e1-64e48f0eac05 --sql "UPDATE stewardship_sends SET state = 'written', written_at = datetime('now') WHERE stage = 'lapsed' AND state = 'sent'"`
  (the emails went; only their label and timeline entry are lost).
- **Never set `stewardship` back to `null` once emails have gone out.** The unsubscribe page is only
  mounted while the block exists, so every link already in someone's inbox would turn into a 404 and
  that person could no longer opt out from the email.

The unsubscribe page's confirm page (`GET`) always shows. The `POST` saves the opt-out in D1 first and
then answers "unsubscribed" whatever happens next: under `off` and `on` it ticks the box at once; under
`hold`, or when the Monday write fails, the next daily run that isn't held ticks it and logs it, and
until then the person is treated as opted out. Only a D1 failure answers 503 (nothing was saved). Open
opt-outs are finished even with `send: false`.

## If something looks wrong

- **`stewardship-stuck`** in the log: a send timed out after the call, so it is not known whether
  it went. The row stays `pending` and is never retried. Check the Email Sending log for that person
  and stage. Delete the row in D1 only if it did not send and you want it tried again.
- **`stewardship-repaired`**: a send succeeded but the label or timeline write failed; the next run
  finished it. Nothing to do.
- **A sender, quota or account error** stops the run without costing anyone an attempt. Fix it and
  the next day's run picks the person up, if the plan still selects them.
- **Someone asks back in:** untick Member Emails Off on their People item. There is no resubscribe page.
- **`stewardship-unsubscribe-apply-failed`**: an opt-out is saved but Monday refused the tick or the
  timeline entry; the next run tries again, and the person gets no email meanwhile.
- **A copy file is malformed:** the tests and deploy fail, naming the file and the problem; the live
  Worker keeps sending the previous words.

## History: the monday Sequences (2026-11-19 to 2026-11-29)

Kept briefly for why things are the way they are.

- Five Sequences were built on production People on 2026-11-24, all inactive and never turned on:
  `Welcome: day after`, `Welcome: 3 weeks`, `Renewal: 3 weeks before`, `Renewal: 1 week before`,
  `Renewal: day of`. The Worker set the 🔒 **Stewardship Email** label (`color_mm98qe1j` on production
  People, `color_mm9dtn3c` on People (Historical)), and an automation per label was to enroll the person.
  The label stays: it is the visible record and the plan's state; the D1 ledger is what keeps an
  email from going twice.
- The 2026-11-19 sandbox run read all 7,684 sandbox people and planned 63 labels.
- `membership@bikesiliconvalley.org` became a mailbox on 2026-11-24 (it had been a Google Group, which
  Monday can't connect); the group's address is `membership-team@`.
- Donor Perks are discounts at retailers with a $0 value (David, 2026-11-24), so the renewal emails
  wait on no deductibility answer. Receipts for event tickets are a separate question.
- The emails are fundraising, not receipts: they carry no gift date or goods-or-services statement.
- The reminders go out a month before a 13-month Member Until (`renewalMonthsEarly`), and up to Member
  Until itself for a 12-month one (`termChange`, activity from 2027-01-01), so they say support is
  "due for renewal" and that their support "stays active through" the date.
- Mailchimp Journeys for these emails were dropped. The renewal-due tag and the Welcome Drip and Renewal
  Reminders interests keep being maintained. The 🔒 Email Preferences link column (`profileLinks`) is
  still filled, but no email links to it now.
