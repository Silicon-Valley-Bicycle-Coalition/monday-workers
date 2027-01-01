# sync-watchdog

Hourly cron Worker (`40 * * * *`) that posts to the private staff Slack channel when a production
Worker:

- **stops running a cron**: no scheduled run of a (Worker, cron expression) pair within its
  `maxGapHours`;
- **is not on its expected write switch**: `<worker>:writes` in the production `FLAGS` KV
  differs from `expectedWrites`;
- **has a queue backlog that isn't draining**: a production main queue's oldest message is older
  than `maxBacklogAgeHours`, or it has messages that Cloudflare can't date even on a second look
  five seconds later;
- **has had its hostname moved**: a Custom Domain or Workers route on `bikesiliconvalley.org`
  differs from `domains` (missing, on another Worker, or not listed). The sandbox deploy token can
  change routes on the whole zone, and Cloudflare has no notification for that
  ([docs/manual/06-ci-and-deploy.md](../docs/manual/06-ci-and-deploy.md#the-sandbox-deploy-token)).
  This subject posts again whenever its list of differences changes.

It also checks that the **staff "Enter a gift" form** still requires a monday login and shows only
the questions it should: see ["Enter a gift" form](#enter-a-gift-form).

It also warns before the **Mailchimp plan's limits** (contacts, a sudden jump in contacts, and
monthly sends): see [Mailchimp usage](#mailchimp-usage).

It posts when a check goes bad, once a day while it stays bad (`mailchimp:contacts`: once a week),
and once when it recovers. Every Monday's 16:40 UTC run posts a one-line heartbeat; if that stops arriving, the watchdog itself is
down. Errors inside Workers are not this Worker's job: Workers Issues automations cover them
(see [`docs/runbooks/sync-alerting.md`](../docs/runbooks/sync-alerting.md)).

Design: [`docs/superpowers/specs/2026-11-17-sync-failure-alerting-design.md`](../docs/superpowers/specs/2026-11-17-sync-failure-alerting-design.md).

## Config

`config/svbc.json` lists every production Worker as `watched` (script, expected write switch,
crons with their maximum gap) or `notLive` (with a reason). `config/coverage.test.ts` fails CI
when any Worker's `cloudflare.config.ts` gains, loses or changes a production cron that this file
doesn't match. To take a Worker live, move it from `notLive` to `watched`.
The same test fails until `domains` lists every Custom Domain in any mode of any `cloudflare.config.ts` on the
script that declares it: in `customDomains` once deployed, in `pending` until then. A Custom Domain
whose Worker lives in another repository goes in `customDomains` and in the test's `otherRepos`.

Cron expressions must be ones `src/cron.ts` can read (numbers, `*`, `*/n`, ranges and lists; no
names, `L`, `W` or `#`); config validation rejects the rest. Weekdays are Cloudflare's: 1 is Sunday.

Heartbeats (`heartbeats` in config) watch a FLAGS key a Worker writes on success. The one entry,
`dtd-sync:weekly` (`dtd-sync:weekly-done`, 192 h), alerts when no DTD export (weekly item or upload
form; backfills don't count) has been applied for 8 days. `validateConfig` rejects a heartbeat for a Worker still in `notLive`.

## How cron runs are read

From Cloudflare's GraphQL `workersInvocationsAdaptive`, filtered to `eventType: "cron"`. It gives
the script and the minute, not the cron expression, so `src/cron.ts` matches runs to expressions by
time (up to 2 minutes late). Where several crons of one Worker share a minute, all of them count as
run only if that minute has that many runs; otherwise the shortest-gap ones are credited first.
The data can lose the odd row, so one missing run never alerts on its own.

`workersInvocationsScheduled`, which does carry the expression, returned no rows for this account
(checked 2026-11-24, 30 days back) while the crons ran, so until then every cron subject alerted
daily. If the data has no run of any watched Worker or of the watchdog itself (`selfScript`) in the
last 2 h, every cron subject is "check failed" (logged, not posted) instead of "no run".

## Mailchimp usage

The `mailchimp` block in `config/svbc.json` describes the Mailchimp plan, and three subjects warn
before its limits, read from `mailchimp-sync`'s `UsageReport` entrypoint (that README, "Usage
report"):

- `mailchimp:contacts`: the billed count reaches `warnPercent` of `limit`. `basis` says what is
  billed: `subscribed` on Legacy Monthly, `contacts` (subscribed + unsubscribed + non-subscribed)
  on Essentials, Standard and Premium. While it stays over, it posts again every
  `contactsRemindEveryDays` (7; leave it out for daily).
- `mailchimp:jump`: the count rose by more than `jumpPerRun` since the previous hourly run, the
  sign of an import or a bulk resubscribe. It clears on the next run unless the count keeps
  climbing. The previous count is `mailchimp:last-count` in `STATE`.
- `mailchimp:sends`: campaign emails sent this month reach `sendWarnPercent` of
  `monthlySendLimit`. Only when `monthlySendLimit` isn't null (Legacy Monthly has no limit).

These alerts go to **#staff-tech-help** through `SLACK_BILLING_WEBHOOK_URL` (to
`SLACK_WEBHOOK_URL` until that secret is set) and @-mention the Slack users in `notify` (Slack
user ids, `U…`; Deanna Chevas, who handles billing, as of 2026-11-30), but not when they recover.
A mention only notifies someone in that channel; Deanna is.

**When the plan changes, change the block and redeploy.** On Legacy Monthly the `limit` is the
current tier's top (it moves up a tier on its own, so the alert means "the bill is about to rise").
SVBC moved to Standard (25,000 contacts) on 2026-12-01, so the block is `"basis": "contacts",
"limit": 25000, "monthlySendLimit": 300000` (12 times the contact limit). The sandbox config has no `mailchimp`
block.

## "Enter a gift" form

`form:enter-a-gift` runs `checkForm()` from [`scripts/lib/donation-form.mjs`](../scripts/lib/donation-form.mjs),
the same rules as `scripts/check-donation-form.mjs`, against the form behind the
`DONATION_FORM_TOKEN` secret. It goes bad when "Require login" is off (anyone with the link could
add gifts to the production Donations board), when a question shows that `EXPECTED_QUESTIONS`
doesn't list (a new 🔒 column staff could overwrite), or when an expected question is hidden or
its Pledged rule is wrong. Like `domains:`, it posts again whenever the list of problems changes.
A new form view defaults to public, so after replacing the form view, set the secret to the new
token. The token stays out of `config/`: this repository is public and the token is the whole
link. The `donationForm` block (`{ "name": "enter-a-gift" }`) turns the check on; it is in both
configs.

## Bindings and secrets

- `FLAGS`: the production `FLAGS` KV namespace, read only.
- `STATE`: this Worker's own KV namespace, holding per-subject alert state, and also
  `snapshot:latest`: every subject's result and the run time, written each run (both environments)
  and read by [`status-page`](../status-page/README.md).
- `CLOUDFLARE_API_TOKEN` (secret): an account token with Account Analytics Read, Queues Read and
  Workers Scripts Read, plus Workers Routes Read on the `bikesiliconvalley.org` zone. Without
  the last two, `domains:` is "check failed" (logged, not posted).
- `SLACK_WEBHOOK_URL` (secret): the private staff channel's incoming webhook.
- `MONDAY_AUTH`: service binding to `monday-auth`'s `ReadOnlyToken` entrypoint
  (`svbc-monday-auth-sandbox` in the sandbox), for the form check only.
- `DONATION_FORM_TOKEN` (secret): the "Enter a gift" form's token, the string after `/forms/` in
  its share link (the sandbox v4 form's in the sandbox). Without it, or without `MONDAY_AUTH`,
  `form:enter-a-gift` is "check failed" (logged, not posted).
- `SLACK_BILLING_WEBHOOK_URL` (secret, optional): an incoming webhook for #staff-tech-help, where
  the `mailchimp:` alerts go. Create it in the same Slack app as `SLACK_WEBHOOK_URL` (Incoming
  Webhooks → Add New Webhook → #staff-tech-help), then `pnpm exec cf workers secrets
  update SLACK_BILLING_WEBHOOK_URL --worker svbc-sync-watchdog`.
- `MAILCHIMP_USAGE`: service binding to `mailchimp-sync`'s `UsageReport` entrypoint
  (`svbc-mailchimp-sync-sandbox` in the sandbox, unused there). Without it, every `mailchimp:`
  subject is "check failed".

No write switch: it writes nothing to Monday (the form check only reads). The sandbox environment has no crons and never
posts to Slack. Run it by hand to see what it would say.

```sh
pnpm test
pnpm run typecheck
pnpm run deploy
```
