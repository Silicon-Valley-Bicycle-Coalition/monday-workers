# Stewardship emails: read bounces, mark them, pause the address

Date: 2026-12-01. Worker: `mailchimp-sync`. Status: design, awaiting approval.

## Why

The first production send (2026-12-01, 191 emails) had three hard bounces. Cloudflare Email
Service accepted all three at send time, so the Worker recorded them as sent: the People items
show the Stewardship Email label and a normal timeline entry. The bounces were found only by
querying Cloudflare's analytics by hand, and the three "Not delivered" timeline entries were added
by hand. Nothing stops the next email going to the same dead address.

## Goals

- A bounce or spam complaint for a stewardship email puts a "Not delivered: <subject>" entry on
  the person's People timeline, with the reason, without anyone looking at Cloudflare.
- After a hard bounce, no stewardship email goes to that address again. When staff change the
  person's Personal Email, emails resume with no other step.
- After a spam complaint, no stewardship email goes to that person or that address again.

## Non-goals

- No new Monday column, and no change to Member Emails Off or the Personal Email consent column
  (the hourly consent sync owns that column and would overwrite it).
- No handling of other Workers' email. The apex domain is shared; their events are ignored.
- No backfill for the three 2026-12-01 bounces. Their next email either bounces, which is
  recorded and paused then, or is refused by Cloudflare's suppression list.
- The existing `E_RECIPIENT_SUPPRESSED` path is unchanged and creates no pause (builder's call,
  2026-12-01): Cloudflare is already refusing the address, its suppressions for a full mailbox or
  a soft bounce expire (24 hours to 7 days), and a pause from a refusal would outlive them. Once
  a suppression expires the email goes; if it bounces, that event creates the pause.
- No bounce handling in the sandbox beyond tests (see "Sandbox").
- Delivered, deferred, failed and rejected events are not consumed.

## Anti-goals

- An email address stored in D1 or written to a log.
- A person silenced for good because of a mailbox that was full once and an address since fixed.
- A bounce event for another Worker's email creating a timeline entry or a pause.

## Approaches

How the Worker learns of a bounce:

1. **Queues event subscription (chosen).** Email Sending publishes `message.bounced` and
   `message.complained` to a queue per sending domain; `mailchimp-sync` consumes it. Near real
   time, carries the message id and SMTP response, needs no API token.
2. Poll the GraphQL analytics dataset (`emailSendingAdaptive`) from the daily cron. Needs an
   Analytics Read API token as a new secret, is a day late, and analytics data is sampled.
3. Poll the suppression list. Misses bounces Cloudflare does not suppress (the dell.com one was
   not), and gives addresses with no link to a send.

How emails stop after a hard bounce (David chose A on 2026-12-01):

- **A. The Worker remembers a keyed fingerprint of the bounced address (chosen).** Self-healing
  when the address is corrected; nothing for staff to untick.
- B. Tick Member Emails Off. Mixes opt-out with a broken address; needs unticking.
- C. A new 🔒 "Email Bounced" column. Filterable, but needs a column on both People boards and
  unticking.

## Design

### Matching a bounce to a send

`sendStewardshipEmail` returns the binding's `messageId`. `markSent` stores it and an address
fingerprint on the ledger row. Migration `0014` adds to `stewardship_sends`:

- `message_id TEXT` (indexed), `address_hash TEXT`.

The fingerprint is `HMAC-SHA256(STEWARDSHIP_UNSUBSCRIBE_SECRET, "bounce:" + trimmed lowercased
Personal Email)`, unpadded base64url. It is computed from the person's People address, not from
the event's `recipient`, so the sandbox (where every message goes to the sink) works the same.

Cloudflare documents the id a send returns and the id an event carries in different forms, and no
real event has been captured to compare. So the consumer matches by message id first and, when
that finds nothing, fingerprints the event's `recipient` (in memory; it is never stored) and takes
the latest accepted send with that fingerprint from the 7 days before the event (added at planning,
2026-12-01). In production the recipient is the person's address, so the fingerprints agree.

### The bounce record

New table `stewardship_bounces` (same migration):

- `event_id TEXT PRIMARY KEY` (the event's `payload.eventId`; makes redelivery a no-op)
- `item_id TEXT NOT NULL`, `stage TEXT NOT NULL`, `cycle_key TEXT NOT NULL`
- `address_hash TEXT NOT NULL`
- `kind TEXT NOT NULL`: `hard`, `soft` or `complaint`
- `reason TEXT` (the SMTP response, addresses scrubbed with `redactEmails`, capped at 400)
- `bounced_at TEXT NOT NULL` (the event timestamp), `written_at TEXT` (timeline entry confirmed)
- index on `address_hash`, index on `item_id`

### The event

Taken from Cloudflare's documentation (Email Service > Reference > Event subscriptions), not from
a captured event; none has been captured yet. Fields used:

- `type`: `cf.email.sending.message.bounced` or `cf.email.sending.message.complained`
- `payload.eventId`, `payload.messageId`, `payload.sender`, `payload.bounce.type`
- reason: `payload.bounce.reason`, else `payload.delivery.smtpResponse`
- time: `metadata.eventTimestamp`

The documented `sender` is a bare address; compare it case-insensitively after taking the address
out of a `Name <address>` form, in case it arrives that way. The complaint event's payload is not
shown in the pages read so far: the builder reads that page's `message.complained` example first
and uses its fields. An event of a handled type that lacks `eventId` or `messageId` is logged
`stewardship-bounce-unparsed` with its key names only (never values) and acked, so a wrong
assumption about the shape shows up in Workers Logs instead of passing silently.

### Sandbox

Production and sandbox send from the same domain and the same From address, and a subscription is
per domain, so a sandbox subscription would receive every production bounce (real recipients'
addresses sitting in a sandbox queue). So only production gets a subscription. The sandbox gets
the queue, DLQ and consumer wiring (so one config shape deploys to both) but no subscription; its
consumer is exercised by unit tests and, when wanted, a hand-made message published to the sandbox
queue. Sandbox sends go to the sink and their events reach the production queue, where they match
no production ledger row and are dropped by step 2 below.

### The consumer

New queue `mailchimp-sync-email-events` (sandbox: `mailchimp-sync-email-events-sandbox`), each with
a `-dlq`, wired in `wrangler.jsonc` like the other two queues and routed in `queue()` by name. One
subscription, production only, sends `message.bounced` and `message.complained` for
`bikesiliconvalley.org` to the production queue. New module `src/stewardship/bounces.ts`. Per message:

1. Not a bounced or complained event, or `payload.sender` is not `stewardship.email.from`: ack.
2. Find the ledger row by `message_id`. None: retry with a 60 s delay while `message.attempts`
   is under 3 (the event can beat `markSent`), then log `stewardship-bounce-unmatched` and ack.
3. `kind` is `complaint` for a complained event, else `payload.bounce.type` (`hard` or `soft`;
   anything else counts as `soft`).
4. Insert the `stewardship_bounces` row (`ON CONFLICT DO NOTHING`).
5. If `written_at` is null: create the timeline entry (below), then set `written_at`. A Monday
   failure retries the message with the Worker's outage backoff; the insert is already safe.

Write switch, read once per batch: the D1 insert always happens under `on` and `off` (like
opt-outs, it can only stop mail). The timeline write happens only under `on`; under `off` it is
logged as a dry run and the message is acked. Under `hold`/`unknown` the batch is retried.

Logs carry item id, stage, kind and event id. Never the recipient, never the raw SMTP response.

### The timeline entry

Same activity type as a send (`stewardship.timelineActivityId`), title
`Not delivered: <subject>` (complaint: `Reported as spam: <subject>`), summary the sequence name,
timestamp the event's. Content, one paragraph:

- hard (this includes a full mailbox when the receiving server calls it permanent, as Yahoo did on
  2026-12-01; the pause then lasts until the address changes or someone releases it by hand):
  "Not delivered: the email bounced (<reason>). Member emails to this address are paused.
  Check the address with the person; when Personal Email is corrected on People, emails resume."
- soft: "Not delivered: the email bounced after several tries (<reason>). This may be temporary;
  later emails will still be sent."
- complaint: "The person reported this email as spam. Member emails to them are stopped."

### Pausing

Before sending, the daily run reads the pauses once: the set of `address_hash` with a `hard` or
`complaint` row, and the set of `item_id` with a `complaint` row. After planning, each planned
send (not a label clear) is dropped when its person's current-address fingerprint is in the first
set or its item id is in the second. Only planned sends are fingerprinted, so the cost is a few
hundred HMACs at most.

- Counted as `skippedBounced` in the run summary and logged `stewardship-skipped-bounced` with the
  item id and stage. It does not hold the cursor and claims nothing in the ledger.
- A failed read of the pauses sends nothing that run (logged; sends deferred, cursor held): a
  pause must not be skipped because D1 hiccuped.
- Two People items sharing an address are both paused, because the pause is by address.
- Releasing a pause by hand is a D1 delete of the `stewardship_bounces` row (runbook).

### Also touched

- `src/stewardship/staffPage.ts`: one line saying a bounced address is paused until corrected.
- `docs/runbooks/stewardship-emails.md`: creating the queues and the production subscription
  (`wrangler queues create`, `wrangler queues subscription create <queue> --source email.sending
  --events message.bounced,message.complained --zone-id <zone> --domain bikesiliconvalley.org`),
  the retention step, the bounce totals query, releasing a pause.
- `mailchimp-sync/README.md`: the new queue, table and behaviour.
- Tests beside each module; `config/split.test.ts` if it lists queue names.

### Rollout

1. Apply migration `0014` to sandbox and production D1 (CI holds the deploy until it is applied).
2. Create the queues and DLQs in both environments, and the production subscription, before the
   deploy that binds the consumer.
3. Deploy. Sends made before the deploy have no `message_id`; their bounces go unmatched.

## Left to the builder

- Module and function names, test layout, the exact wording of log events.
- Whether the consumer shares the existing outage breaker or only uses its backoff helper.
- Whether `scripts/flags.mjs retention` or any CI roster needs the new queue names.
