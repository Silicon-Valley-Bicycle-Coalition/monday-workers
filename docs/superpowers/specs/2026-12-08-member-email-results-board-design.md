# Member Email Results board — design

2026-12-08. Status: draft for approval.

## Intent

Staff want to see how the member emails are doing without asking someone to query D1. The member
emails are the six stewardship emails `mailchimp-sync` sends (welcome day-after, welcome 3 weeks,
renewal 3 weeks before, renewal 1 week before, renewal day-of, lapsed 1 week after; README
"Stewardship emails"). Today the only record of their results is the Worker's D1 ledger.

A Monday board, one row per email per month, answers: how many went out, how many bounced, how
many people unsubscribed, how many renewed after a reminder, and what else people did afterwards
that Monday can see. Each row links to Google Analytics for that email's UTM campaign, for the
website visits it drove.

## Goals

- One item per (email, month sent), grouped by month, newest month on top.
- Per item: Sent, Bounced, Unsubscribed, Renewed, Gave a gift (people), Gift total ($), Registered
  for an event (people), and a link to the email's Google Analytics report.
- Filled by `mailchimp-sync` once a day, with no staff action.
- Monday's chart widgets can plot it (number columns, a month date column).

## Non-goals

- Newsletters and Customer Journeys sent by Mailchimp. Mailchimp's own reports cover them.
- Open or click tracking. The emails deliberately have none (README: "there is no open or click
  tracking"); this design does not add tracking pixels or per-recipient link tokens.
- Per-person rows. Each person's timeline already shows which emails they got.
- Website actions (volunteer sign-up, local teams, take action). They never reach Monday, so only
  Google Analytics can count them, and only in aggregate.

## Anti-goals

- No email address or name on the board, in D1 or in logs. The ledger stores Monday item ids
  only; keep it that way.
- No member identifier in any URL. The GA link carries only the email's campaign name.
- Staff editing the numbers. Every Worker-written column is 🔒-marked.

## Constraints

- Monday access through the `monday-auth` broker, `SyncToken` entrypoint, as the rest of
  `mailchimp-sync`.
- The write switch (`mailchimp-sync:writes`): this is a recompute job, so under `off` it computes
  and logs but writes nothing; under `hold`/`unknown` it skips; `on` writes (CLAUDE.md, "Write
  switch").
- Sandbox split: the board id and columns live in `config/svbc.json` and `config/sandbox.json`;
  `config/split.test.ts` must keep failing if the two share an id.
- SVBC time (America/Los_Angeles) for "month", the same as the stewardship run's days.
- Sends started 2026-12-01 in production, so the first row is December 2026.

## Approaches

Considered:

- **A. `mailchimp-sync` fills the board (chosen).** It already holds the ledger (`stewardship_sends`,
  `stewardship_bounces`, `stewardship_unsubscribes`) and runs daily. One more step after the
  stewardship run recomputes recent months and upserts the board. No new Worker, no hand-off.
- B. A separate Worker (or `report-digests`) reads the numbers over a service binding, as
  `sync-watchdog` reads `UsageReport`. Keeps `mailchimp-sync` smaller, but adds a Worker to deploy
  and an interface between the data and the board for little gain.
- C. An operator script run monthly by hand. Cheapest; the board goes stale whenever no one runs it.

David picked A (2026-12-08).

## Decided

- **Row shape:** one item per email per month (David, 2026-12-08). The month is the SVBC-time
  month the email was *sent*.
- **Metrics** (David, 2026-12-08): sent, bounced, unsubscribed, renewed after a reminder; plus
  actions that can be tied to a member through Monday.
- **Member actions** (proposed 2026-12-08, not objected to): Renewed, Gave a gift, Registered for an
  event, each counted when it happens within **30 days** after the send.
- **GA links** on each item, per email's `utm_campaign` (David, 2026-12-08).
- **Gave a gift** counts one-time Received gifts, including the renewal gift; not recurring
  installments, event tickets, matching gifts, in-kind or sponsorship (David, 2026-12-08).

## The design

### Where the numbers come from

All counts are of distinct People item ids, per (stage, month sent), over ledger rows in state
`sent` or `written`.

| Column | Source |
|---|---|
| Sent | `stewardship_sends` rows with `sent_at` in the month |
| Bounced | `stewardship_bounces` of kind `hard` or `soft` joined to those sends on `(item_id, stage, cycle_key)` (didn't arrive; my call) |
| Reported as spam | `stewardship_bounces` of kind `complaint`, joined the same way (my call: the strongest bad signal, and the board's columns are hard to change once staff chart them) |
| Unsubscribed | `stewardship_unsubscribes` with `stage` = this email, `requested_at` within 30 days of a send of it to that person |
| Renewed | those sends with `renewed_at` set and within 30 days of `sent_at` |
| Gave a gift | people with a Donations item (board 18437909794) linked through `board_relation_mm8n97wj`, Date `date_mm8nty3x` within 30 days after `sent_at`, Status `color_mm8nspep` = Received, Recurring Gift link `board_relation_mm8nn9n9` empty (no monthly installments), Gift Type `color_mm9afjhr` not one of member-portal's 14 excluded letter labels: Event Ticket, Sponsorship, In Kind Donation / Sponsorship, Matching Donation, Grants, Contracts, Government Grant, Public Contract, Contract Income, Taxable Sales, Auction, Auction Taxable, Program Administration, Bequests (grants and contracts excluded, David, 2026-12-08; the labels go in config). Renewal gifts count (David, 2026-12-08), so on renewal and lapsed rows Gave a gift sits close to Renewed and Gift total is the dollars each reminder brought in |
| Gift total ($) | sum of Amount `numeric_mm8nsb7t` of those gifts |
| Attended an event | people with an Event Registrations item (board 18437909792) linked through `board_relation_mm8nbcw7`, created within 30 days after `sent_at`, leaving out refunded or cancelled attendees and staff/volunteer roles (exact Attendance and Role labels in config; my call). `eventbrite-sync` links the person only once Attendance is Attended, so this counts people who registered in the window and checked in; renamed from "Registered for an event" (David, 2026-12-08). Creation date is right here: the only backfill (2026-11-03) predates the first send |

Column ids above are production's; sandbox ids go in `config/sandbox.json`.

Counts are per email and are **not exclusive**: someone who got two renewal reminders and then
renewed counts under both. Summing a column across emails therefore over-counts people. The
board's description says so. This matches the ledger, which sets `renewed_at` on every reminder
the person got that cycle. (My call.)

Unsubscribes recorded before migration `0011` have no stage and are not counted. (My call: a
handful at most, all before 2026-12-01.)

### When it runs

Once a day, in the `0 15 * * *` cron, after `runStewardship` finishes (success or not, so a
send problem doesn't also hide the results). It recomputes the **current month and the five
before it** (`stewardship.results.recomputeMonths`, 6). A send on the 31st can pick up a gift 30
days later, and gifts are often entered late with a past date (Benevity uploads, the "Enter a
gift" form, a pledge marked paid), so two months would undercount. Six months of ledger and
Donations is small. Older months are left alone; a gift entered more than ~5 months late is
missed, accepted. (My call.)

Each run is a full recompute of those months from D1 and Monday, like `contact-roles`: no cursor,
so a failed run just leaves yesterday's numbers until the next one.

### The board

"Member Email Results", in the CRM workspace (production 18201685; sandbox CRM Sandbox v4,
18210301), visible to all staff (everyone has a seat). Created by a setup script, not by the
Worker.

- Groups: one per month, named like "December 2026", created by the Worker when a month first
  appears, newest on top.
- Item name: the email's staff label from `stewardship.plan.labels` (e.g. "Renewal: 3 weeks
  before").
- Columns: Email (status, one label per stage), Month (date, the 1st), Sent, Bounced,
  Reported as spam, Unsubscribed, Renewed, Gave a gift, Attended an event (numbers), Gift total (number, $),
  Google Analytics (link), Updated (date). All 🔒 (add to `MARKED_COLUMNS`).
- Monday formula columns for Bounce rate and Unsubscribe rate are added by the setup script
  (Monday computes them; the Worker doesn't write them).
- Board description: what each column counts, the 30-day window, and the over-count note.

The Worker finds an item by a D1 mapping (new migration: `email_results_items (stage, month,
item_id)`), not by searching names, so a renamed item is still updated. If the mapped item is
gone (deleted by staff), it creates a new one and replaces the mapping.

### The Google Analytics link

Config holds a URL template (`stewardship.results.gaUrlTemplate`) with `{campaign}`, `{start}` and
`{end}` placeholders. `{campaign}` is the email's `utm_campaign` from its copy file; `{start}` is the
row's month's first day and `{end}` its last day plus the 30-day window, both `YYYYMMDD`. Null leaves
the column blank.

It opens GA4's Traffic acquisition report (property `bikesiliconvalley.org - GA4`, account
28826003, property 317791713, from David 2026-12-08) by Session campaign, searched for the
campaign, over those dates. Checked in Chrome 2026-12-08: the filter and the custom dates both
apply, and `membership-renewal-dayof` showed 7 sessions for December. Production template:

```
https://analytics.google.com/analytics/web/#/a28826003p317791713/reports/explorer?params=_u..nav%3Dmaui%26_u.date00%3D{start}%26_u.date01%3D{end}%26_r.explorerCard..seldim%3D%5B%22sessionCampaignName%22%5D%26_r.explorerCard..filterTerm%3D{campaign}&r=lifecycle-traffic-acquisition-v2
```

The search is a substring match, so no campaign name may contain another (true today). The
sandbox template is null: sandbox sends go to the sink, never to members. Viewers need access to
the GA4 property; staff without it see Google's access page.

### Setup script

`mailchimp-sync/scripts/email-results-board.mjs`, dry run by default, `--apply` to write,
idempotent, refuses any workspace not named on the command line. Creates the board, groups are
left to the Worker, columns, formula columns and description; prints the ids for the config. A
runbook in `docs/runbooks/member-email-results.md`.

## Left to the builder

- How to read Donations and Event Registrations efficiently (an `items_page` filtered on the date
  or creation date over the recompute window, then match the link column to the ledger's item
  ids, is the expected shape).
- Module layout inside `src/stewardship/` and test shape.
- Exact formula column expressions.

## Open

Nothing.
