# sponsor-outreach

**Status: built, not deployed.** The first sandbox deploy is by hand (see Deploy), and
`.github/workers.json` has no `sandbox` or `production` entry yet. It goes to production after Martha's Build
list test on the CRM Sandbox board passes. A new deployment ships **off**: an unset write switch
means `off`, and every press is a dry run that writes nothing and posts nothing.

The Sponsor Outreach board lets Martha build each year's corporate sponsor segments (Lapsed,
Current, Prospect, Hand-picked) from 15 years of sponsorship history. She starts each segment's
email from it. The send goes through her own Gmail and is logged on each recipient's timeline.
Design: [`docs/superpowers/specs/2026-11-09-sponsor-outreach-board-design.md`](../docs/superpowers/specs/2026-11-09-sponsor-outreach-board-design.md).
One-time setup: `scripts/sponsor-outreach-setup.mjs`, runbook in
[`docs/runbooks/sponsor-outreach-setup.md`](../docs/runbooks/sponsor-outreach-setup.md).

**Stack:** TypeScript on Cloudflare Workers, one webhook route, one queue, **no cron, no D1**.

## Data flow

```
Build list button ──► Monday automation "send a webhook"
                      POST /webhooks/monday/build-list?secret=…
                              │  rate limit → route → secret → Monday's challenge → payload → board id
                              ▼
               BUILD_QUEUE.send({ itemId })   (stamped dry run while writes are off) → 202
                              │
                              ▼
queue consumer (one message at a time) ── write mode hold/unknown → retry later
                              │
                              ▼
  read the item: Segment Kind, Events, Years Back, Campaign Year (else the group's year)
  bad setting → post "Build list didn't run" with the problems, write nothing
                              │
                              ▼
  build check: Companies/Recipients changed by hand since the last build?
  yes → write "Replace requested" to Excluded, post a warning, stop
        (a second press within 15 minutes replaces the list; a press within 20 s is a double click)
                              │
                              ▼
  history: every Organization's 🔒 Gift Ledger (JSON) → each gift's Sponsorship Cycle (items(ids:))
         + Sponsorships and Prospecting items
  pick companies by Segment Kind → pick recipients from Sponsor Contact affiliations
                              │
                              ▼
  one change_multiple_column_values: Companies, Recipients, 🔒 No Contact, 🔒 Excluded, 🔒 Built
  then one update on the item with the counts
```

**Reading history:** most gifts on the Donations board are archived in place, and `items_page`
never returns archived items. So history comes from each Organization's 🔒 Gift Ledger (JSON),
which donation-rollups writes from its D1 ledger, plus `items(ids:)` (which does return archived
items) for each gift's Sponsorship Cycle.

## The rules

`Y` is the campaign year, `N` is Years Back (default 15). An Organization's history is each
sponsorship gift (types `Sponsorship` and `In Kind Donation / Sponsorship`, statuses Received,
Received (Historical) and Pledged) counted in its Sponsorship Cycle's year and event, plus each
Sponsorships or Prospecting item at a committed stage (`committedStages` in config). A gift with
no cycle counts in its date's year with no event. Event text goes through
`config/event-names.json`; text not in the table counts for no event and is listed in Excluded,
so the table can grow.

* **Current:** sponsored in `Y-1` for one of the Events (blank Events: any event).
* **Lapsed:** sponsored in `Y-1-N` … `Y-2` for one of the Events, and nothing in `Y-1`.
* **Prospect:** Sponsor Prospect ticked, and no sponsorship in `Y-1-N` … `Y-1`.
* **Hand-picked:** Martha fills Companies; Build list fills only Recipients.

Lapsed and Prospect skip a company that already has a `Y` pipeline item at any stage (it is in
play). Do Not Solicit companies are left out (Hand-picked keeps them in Companies but emails
nobody there). A recipient is a Current affiliation with Sponsor Contact ticked, a work email,
consent not Unsubscribed or Cleaned, and a person record found on a People board that isn't Do
Not Solicit. Anything unclear fails closed: a person whose record isn't found is left out.
Companies with no recipient go to 🔒 No Contact. 🔒 Excluded lists who was left out and why, then
a `Build check:` line (a hash of what Build list wrote) that the next press uses to spot hand
edits.

Logs carry ids and counts only, never a name, email or company.

## Not built yet

* Showing, for a Lapsed company, which events it dropped.
* The per-send columns (`Send sponsor email`, `Sent`): Martha's Gmail mail merge does the send.

## Deploy

CI tests this Worker but does not deploy it yet. Creating a Worker needs Workers Admin, which the
`github-sandbox-deploy` token doesn't have, and a sandbox deploy the token can't make fails and
holds every production deploy in the same run (`docs/manual/06-ci-and-deploy.md`).

1. Create the queues: `sponsor-outreach-builds`, `sponsor-outreach-builds-dlq`,
   `sponsor-outreach-builds-sandbox`, `sponsor-outreach-builds-sandbox-dlq`.
2. Set the `BUILD_WEBHOOK_SECRET` secret in each environment.
3. Add the Monday app (SVBC Integration; SVBC Sandbox Integration in the sandbox) to the private board.
4. On the board, add the automation "When Build list is clicked, send a webhook" to
   `https://outreach.workers.sandbox.bikesiliconvalley.org/webhooks/monday/build-list?secret=…`
   (production: `outreach.workers.bikesiliconvalley.org`). The secret rides in the URL because
   Monday's webhook action has no header field, so treat this Worker's request logs as holding it.
5. Lock the 🔒 columns with `scripts/mark-read-only-columns.mjs`.
6. Deploy the sandbox by hand once (`pnpm exec cf deploy --mode sandbox` in this directory), with
   a token that has Workers Admin. This creates `svbc-sponsor-outreach-sandbox`.
7. Add `svbc-sponsor-outreach-sandbox` to the `github-sandbox-deploy` token's Workers list
   (Individual Workers Editor). Then add `"sandbox": {}` to this Worker's entry in
   `.github/workers.json`, so CI deploys the sandbox from then on.
8. Turn writes on in the sandbox: `node scripts/flags.mjs sponsor-outreach writes on --env sandbox`.
9. After the first deploy, move both domains from `domains.pending` to `customDomains` in
   `sync-watchdog/config/svbc.json`. After the sandbox test, add `"production": {}` to this
   Worker's entry in `.github/workers.json`.

## Tests

`pnpm test` runs the rules (`src/segment.test.ts`), a whole press against an in-memory Monday
(`src/build.test.ts`), the webhook (`src/index.test.ts`, `src/webhook.test.ts`), and the
production/sandbox split (`config/split.test.ts`). No test reaches Monday.
