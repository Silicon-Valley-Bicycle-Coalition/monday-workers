# Sync failure alerting

Two things post to the **private staff Slack channel** when a production Worker has a problem:

1. **Workers Issues automations** (dashboard): an error a Worker logs or throws.
2. **[`sync-watchdog`](../../sync-watchdog/README.md)** (this repo): a Worker that goes quiet
   without an error.

Sandbox Workers never alert. Design:
[`docs/superpowers/specs/2026-11-17-sync-failure-alerting-design.md`](../superpowers/specs/2026-11-17-sync-failure-alerting-design.md).

## What a message means

| Message | Meaning | What to do |
|---|---|---|
| `sync-watchdog: cron:<worker>:<cron>: no run since <time>` | That schedule hasn't fired within its allowed gap. | Check the Worker in the dashboard (Settings → Trigger Events). A redeploy that dropped the cron, or a cron changed in `cloudflare.config.ts` without updating `sync-watchdog/config/svbc.json`, are the usual causes. |
| `sync-watchdog: writes:<worker>: writes are <value>, expected <value>` | The write switch differs from the value the watchdog expects. | `node scripts/flags.mjs status`, then `node scripts/flags.mjs <worker> writes on` if the hold is over ([migration-hold runbook](migration-hold.md)). If the new value is intended, update `expectedWrites`. |
| `sync-watchdog: queue:<queue>: N messages waiting, oldest H h` | A production queue isn't draining. | Look at the consumer's Workers Issues and logs. If the Worker is on `hold`, that's expected until it's turned back `on`. |
| `sync-watchdog: domains:<zone>: …` | A Custom Domain or Workers route on the zone differs from `domains` in `sync-watchdog/config/svbc.json`: missing, on another Worker, or not listed. It posts again as soon as the list of differences changes. | **Treat an unexpected route or a production hostname on a `-sandbox` Worker as a security incident.** Check the zone's audit log (Manage account → Audit logs) for who changed it, put it back (Worker → Settings → Domains & Routes), and roll the deploy token that did it ([chapter 6](../manual/06-ci-and-deploy.md#the-sandbox-deploy-token)). If the change was intended, update `domains` and redeploy `sync-watchdog`. |
| `sync-watchdog: form:enter-a-gift: …` | The staff "Enter a gift" form lost its login requirement, shows a question it shouldn't, or hides one it needs. It posts again as soon as the list of problems changes. | Fix it in Monday's form editor, then run `node scripts/check-donation-form.mjs --form <token>`. If the form view was replaced, update the `DONATION_FORM_TOKEN` secret. |
| `sync-watchdog: dtd-sync:weekly: …` | No Double the Donation export has been applied for 8 days. | Ask staff for this week's file ([DTD weekly sync runbook](dtd-weekly-sync.md)). If a file was sent, check `dtd-sync`'s logs. |
| `sync-watchdog: mailchimp:contacts: N contacts, P% of the L on <plan> …` | The Mailchimp count is near the plan's limit. On Legacy Monthly the next tier costs more; on the current plans, contacts over the limit are billed as overage. | Archive contacts who never engage (the IT Requests ticket "re-engage, then archive"), or move to the next plan size before the limit. If the plan changed, update `mailchimp` in `sync-watchdog/config/svbc.json`. |
| `sync-watchdog: mailchimp:jump: … rose by N in an hour …` | Contacts jumped between two hourly runs. | Find the import, integration or bulk change in Mailchimp (Audience → Contacts → recent activity, and the account's import history). Undo it if those people didn't opt in. It clears itself on the next run. |
| `sync-watchdog: mailchimp:sends: N campaign emails sent this month …` | This month's sends are near the plan's monthly limit. | Hold non-urgent sends until the 1st, or segment them. |
| `… still failing: …` | The same problem, 24 hours later (`mailchimp:contacts`: 7 days later). | As above. |
| `… recovered` | The problem cleared. | Nothing. |
| `sync-watchdog: running, N of M subjects healthy` | Monday 16:40 UTC heartbeat. | If it **stops arriving**, the watchdog itself is down: check `svbc-sync-watchdog` in the dashboard. |
| A Workers Issues message | A Worker logged an error, threw, or returned a 5xx. Dead-lettered messages show up this way too. | Open the issue, fix the cause, and resolve the issue. Re-drive dead letters with the Worker's `scripts/redrive-failed.mjs` where it has one. |

## Taking a Worker live

`sync-watchdog/config/coverage.test.ts` fails CI until every Worker with production crons is
either `watched` or `notLive` in `sync-watchdog/config/svbc.json`. When a Worker goes live, move
it from `notLive` to `watched` with its script name, expected write switch, and a `maxGapHours`
for each cron (2× the interval; at least 3 h for hourly, 30 h for daily, 192 h for weekly), then
redeploy `sync-watchdog`.

A new Custom Domain in any mode of any `cloudflare.config.ts` fails the same test until it is in `domains`:
`customDomains` once deployed, or `pending` (with its script and a reason) until it is. For a Worker that
lives in another repository, add the hostname to `customDomains` and to `otherRepos` in that test.

## Workers Issues automations (dashboard)

Two per production script, both to the `staff-slack-private` Chat destination (a Slack incoming
webhook into the private staff channel): **When an issue occurs once** (occurrence threshold 1)
and **When an issue recurs after 24 hours** (recurrence after inactivity). Each automation holds
one trigger, which is why there are two. The 34 below were created and enabled on 2026-11-17. Production Workers added
since then (`svbc-attendance-report`, `svbc-dtd-sync`, `svbc-nearby-search`, `svbc-status-page`, `svbc-tracker-list`) aren't
recorded here: check the dashboard, create what is missing and add the rows. To create one:
the Worker's **Issues → Automations → Add automation**.

| Script | Occurs once | Recurs after 24 h | Enabled |
|---|---|---|---|
| `svbc-benevity-import` | ✓ | ✓ | yes |
| `svbc-bp-feedback-notify` | ✓ | ✓ | yes |
| `svbc-calendars` | ✓ | ✓ | yes |
| `svbc-contact-roles` | ✓ | ✓ | yes |
| `svbc-donation-rollups` | ✓ | ✓ | yes |
| `svbc-eventbrite-sync` | ✓ | ✓ | yes |
| `svbc-funraise-sync` | ✓ | ✓ | yes |
| `svbc-impact-attribution` | ✓ | ✓ | yes |
| `svbc-mailchimp-sync` | ✓ | ✓ | yes |
| `svbc-member-map` | ✓ | ✓ | yes |
| `svbc-member-portal` | ✓ | ✓ | yes |
| `svbc-member-portal-writer` | ✓ | ✓ | yes |
| `svbc-monday-auth` | ✓ | ✓ | yes |
| `svbc-monday-backup` | ✓ | ✓ | yes |
| `svbc-people-reclassification` | ✓ | ✓ | yes |
| `svbc-report-digests` | ✓ | ✓ | yes |
| `svbc-sync-watchdog` | ✓ | ✓ | yes |
