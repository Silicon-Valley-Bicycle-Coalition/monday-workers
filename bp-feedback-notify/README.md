# bp-feedback-notify

**Staff UAT script:** [`docs/uat/bp-feedback-notify.md`](../docs/uat/bp-feedback-notify.md) — what a non-technical tester can try in the sandbox and what they should see. Keep it in step with this README.

Emails a Bike Parking event's organizer the Organizer Feedback Form link once SVBC staff marks
the event ready for it. Closes the gap documented in `monday-migration`'s `migration-plan.md`
("Organizer Feedback Form" section): the form itself asks the right questions, but nothing ever
pointed an organizer at it.

## The ask

`BP Request Form` (the intake board for booked events) has no signal for "this event happened,
send the organizer their feedback survey." This Worker turns a monday.com automation into that
signal: staff flips a status column, monday calls this Worker's webhook, the organizer gets an
email with the feedback form link.

## Data flow

1. Staff sets an event item's `Post-Event Feedback` status column to `Ready to Send` on
   `BP Request Form`.
2. A monday.com board automation ("Send a webhook") POSTs to
   `POST /webhook/bp-feedback?secret=<WEBHOOK_SECRET>` — monday's webhook action has no custom
   header field, only a URL, so the shared secret rides in the query string (the Worker also
   accepts `X-Webhook-Secret` as a header, for any future caller that can set one). The Worker
   reads only the item id from the body. monday's webhook recipe posts its standard event
   envelope, and the id is `event.pulseId`:
   ```json
   { "event": { "type": "update_column_value", "pulseId": 13089808285, "columnId": "color_mm8rtt99" } }
   ```
   A flat `{ "itemId": 13089808285 }` is accepted too, for a hand-made request. Whatever else
   the body carries is ignored. A body with neither is answered 400 and logged as
   `bp-feedback-bad-payload` with its key names (never a value); monday shows the run as failed
   with "bad request". Until 2026-12-01 the Worker read only the flat form, so every delivery
   from the recipe was refused (found on the first real sandbox delivery; production had had none).

   **The delivery is not signed.** Unlike a webhook an app registers through the API, this
   recipe sends no `Authorization` header (checked on a sandbox delivery, 2026-12-01), so the
   JWT check the other webhook Workers use can't apply here. The URL secret, the board check
   in step 4 and the resend guard are what protect this route.
   Before [GL#66](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/66) the Worker trusted those fields, so anyone holding the URL secret could send
   SVBC-branded mail to any address with any subject.
3. Before monday sends real traffic, it verifies the URL by POSTing `{"challenge": "<token>"}`
   once and expecting that same body echoed back — the Worker handles this ahead of normal
   payload validation.
4. The Worker validates the secret and the item id. It then reads the item from Monday
   (`config/*.json` `board`): the organizer's address from `Preferred Email Address For
   Coordination` (`short_text3z8szxke`), and the event name from `Event Name`
   (`short_textdqu5gf2d`), or the item name if that's blank. It refuses an item that isn't on the
   configured board (404, nothing sent, nothing written back) and an item with no single valid
   address (422, `Send Failed` written back when `sendStatus` is set). A failed Monday read
   answers 502 so monday retries. Control characters in the event name are collapsed to a space
   before it reaches the Subject, a name over 120 characters is cut there, and a name carrying a
   link or an address is replaced by "your event" (`src/email/eventName.ts`), so the only link
   in the email is the feedback form's.
5. It sends the organizer an email with the feedback form link via Cloudflare Email Sending.

The sandbox board, `BP Request Form (sandbox)` (`18441421707`, CRM Sandbox v4 workspace, made
2026-11-24 for #46), has the production board's ids for the two columns the Worker reads, checked
with the sandbox integration user. It was **built, not duplicated**: a duplicate of the live board
brings its live automations along (a notification to Bike Parking staff, and the webhook to the
*production* Worker with its secret), which only the Monday UI can switch off, plus real organizer
requests. To rebuild it, create an empty board and pass each id to `create_column`. Monday refuses
`color_mm8rtt99`, so the status column's id differs (`post_event_feedback`); use that one if
`sendStatus` is ever set in the sandbox. If a sandbox send logs `bp-feedback-no-email` for an item
that has an address, check the ids with `get_board_info`.

No queue here (unlike `funraise-sync`/`quickbooks-sync`): a missed reminder email is low-stakes
compared to a dropped donation write, so a synchronous send-on-receipt is enough. D1 holds only the
per-item resend guard below.

### Resend guard ([GL#105](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/105))

Anyone holding `WEBHOOK_SECRET` could otherwise loop the endpoint over every BP Request item id
and re-email every organizer. So before sending, the Worker claims the item in D1 (`DB`, table
`sends`, `migrations/0001_create_sends.sql`; `src/sendGuard.ts`): an item emailed within
`resendCooldownHours` (`config/*.json`, 24) gets a 200 `{ "sent": false, "alreadySent": true }`
and a `bp-feedback-resend-cooldown` log line, and nothing is sent. The claim is one atomic upsert,
so two concurrent webhooks for an item can't both send. A failed send deletes its own claim, so
monday's retry still goes out. If D1 can't be read (or the binding or table is missing) the Worker
sends nothing and answers 503, so monday retries: it fails closed.

To allow a re-send inside the cooldown (say an organizer lost the email), an engineer deletes the
row, from `bp-feedback-notify/`: `pnpm exec cf d1 query ee63819e-d723-447b-9987-48632f26eceb --sql "DELETE FROM sends WHERE
item_id = <itemId>"` (the `DB` binding's id in `cloudflare.config.ts`; for the sandbox,
`svbc-bp-feedback-notify-sandbox`'s id `6d57074a-7bbc-4b25-9499-879a48c4c69f` and `--mode sandbox`).

Setup, once per environment, before the first deploy that carries the guard:

```sh
cd bp-feedback-notify
pnpm exec cf d1 create --name svbc-bp-feedback-notify          # paste the id into cloudflare.config.ts (production)
pnpm exec cf d1 create --name svbc-bp-feedback-notify-sandbox  # paste into the sandbox mode
pnpm exec cf d1 migrations apply <production database id>
pnpm exec cf d1 migrations apply <sandbox database id> --mode sandbox
```

Deploying doesn't apply migrations; every send answers 503 until they're applied. (SVBC's
production database was created on 2026-11-14; both databases' ids are in `cloudflare.config.ts`.)

## Monday automation setup

On the target board (production: `BP Request Form`, id `18395469629`; prototyped and confirmed
working end-to-end on an earlier sandbox mirror, since deleted. The current one, `18441421707`, has
had the same automation since 2026-12-01, pointed at the sandbox Worker). Per the project convention of never writing directly to
live SVBC boards from an agent session, these steps are for a human with write access (Zachary
Kearsley, the live board's owner, or an account admin) to apply manually — verified against the
sandbox mirror's actual live config on 2026-09-21, not just described generically:

1. **Deploy the Worker to production first** — the webhook URL in step 3 doesn't exist until this
   runs, and monday's connection handshake will fail against a URL that isn't live yet:
   ```sh
   cd bp-feedback-notify
   pnpm exec cf workers secrets update WEBHOOK_SECRET --worker svbc-bp-feedback-notify   # generate with: openssl rand -hex 32
   pnpm run deploy
   ```
   This deploys to `https://bp-feedback.workers.bikesiliconvalley.org`, a Custom Domain like this
   repo's other webhook-only Workers (#379). The zone's Super Bot Fight Mode skip rule must list
   `/webhook/bp-feedback`.
2. Add a status column named exactly `Post-Event Feedback`, with these labels in this order
   (matches the sandbox mirror's live config exactly):

   | Label | Color |
   |---|---|
   | `Not Yet` (default) | orange |
   | `Ready to Send` | blue |
   | `Sent to Organizer` | green |
3. In the board's Automation Center → Create → search "webhook" → use the template "When a
   status changes to something, send a webhook" (monday's natural-language automation-creation
   API could not resolve this action by name — two different phrasings both matched an unrelated
   *inbound* webhook trigger block instead. It only worked by building it directly in the UI).
   Use the template: "Create from scratch" has no webhook action. The template first asks for an
   account connection, which here means the webhook URL: choose "Use another account" and paste it.
   Trigger: `Post-Event Feedback` → `Ready to Send`. Webhook URL:
   `https://bp-feedback.workers.bikesiliconvalley.org/webhook/bp-feedback?secret=<the WEBHOOK_SECRET from step 1>`
   (there's no header field, hence the secret in the query string — see Data flow above). monday
   verifies the URL with a one-off `{"challenge": "..."}` POST before accepting the connection —
   the Worker already handles that ahead of normal payload validation.
4. Staff sets the column back to `Sent to Organizer` once they've confirmed delivery — manual
   unless the optional status write-back below is configured.

### Optional: write Sent/Failed back to the item

Every send is logged (`bp-feedback-sent` / `bp-feedback-send-failed`, with the item id, in
Workers observability), but staff only watch the board, so a failed send is otherwise invisible
to them — the webhook just gets a 500. To surface it, `sendStatus` is set in
`config/production.json` (the sandbox's `config/sandbox.json` keeps it `null`; set it there,
pointing at the sandbox mirror board, to test). Its shape:

```json
"sendStatus": {
  "boardId": "18395469629",
  "columnId": "<the Post-Event Feedback column's id>",
  "sentLabel": "Sent to Organizer",
  "failedLabel": "Send Failed"
}
```

(it uses the same Monday access as the item read; see Secrets). After each send the Worker sets that status
column to `sentLabel` or `failedLabel` via `change_simple_column_value` — in the background
(`waitUntil`, 10-second timeout) after the webhook has been answered, so a slow Monday API can't
push the response past monday's timeout and trigger a retry (a duplicate email). Add the `failedLabel`
(e.g. `Send Failed`, red) to the column first — Monday rejects an unknown label, and the Worker
only logs that rejection. Writing `Sent to Organizer` onto the same `Post-Event Feedback` column
doesn't re-fire the automation, which triggers only on `Ready to Send`; staff re-trigger a
failed send by setting it back to `Ready to Send`. A write-back failure is logged and never
fails the webhook (the email already went out).

**Status-column resend check ([GL#105](https://gitlab.com/silicon-valley-bicycle-coalition/svbc-monday-workers/-/issues/105)):** with `sendStatus` set, the item read also fetches that
status column and the Worker skips the send (200, `{ "sent": false, "alreadySent": true }`,
`bp-feedback-already-sent`) when it already reads `sentLabel`. Staff re-send by moving the column
back to `Ready to Send`, though the D1 cooldown (see "Resend guard" above) still applies. A failed
send never writes `sent`, so a genuine retry still goes through.

Confirmed on the sandbox board on 2026-09-21: the connection's challenge handshake succeeded, and
a real status-change fired the webhook end-to-end (verified via `wrangler tail`). The only
remaining failure at that point was the organizer email send itself, blocked on the Cloudflare
destination-address verification described below — the monday → Worker leg is solid. The sandbox
board's two other automations (an internal notify-me and a broken Gmail send, both left over from
earlier prototyping) are disabled — nothing there worth replicating on the live board.

## Text in Zoom link on BP Intake Form

A second, smaller job on the same Worker: `POST /webhook/bp-text-link` keeps BP Intake Form's
**Text in Zoom** Link column in step with each guest's **Phone**, so staff at a Bike Valet close
can open a Zoom text to an unclaimed bike's owner in one click (the guest list is the board's
"To Text at Close" view). It lives here rather than in a Worker of its own because it needs
exactly this Worker's pieces: a Bike Parking board, a monday webhook with the shared secret,
`SyncToken` access and the write switch.

Why a Worker at all: a monday formula can't make a clickable link (`HYPERLINK()` is an
unrecognized function, and a plain `zoomphonesms://` string renders as text), while a Link column
keeps any scheme. Nothing in monday fills a Link column from another column.

- **Link:** `zoomphonesms://<E.164 number>`, Zoom's scheme for a new SMS in the Zoom app
  (client 6.1+, desktop and mobile; [Zoom docs](https://developers.zoom.us/docs/phone/outbound-sms/)).
  Zoom doesn't document filling in the message, so staff paste the item's **Text to Send**.
- **Flow:** read the item's Phone and link (`src/textLink.ts`); write the link when they disagree,
  clear it when the Phone was removed, and write nothing when they already match, so a replayed
  webhook or the Worker's own write is a no-op. Only the item id is read from the body.
- **Answers:** 200 written/unchanged/cleared; 404 for an item the token can't see or on another
  board; 502 on a Monday failure (monday retries); 503 under `hold`; 200 dry run under `off`;
  200 `configured: false` where `textLink` is `null` (the sandbox, which has no link column yet).
- **Privacy:** a phone number is never logged; log lines carry the item id only
  (`bp-text-link-written`, `-unchanged`, `-cleared`, `-failed`, `-item-refused`).
- **Config:** `textLink` in `config/production.json` (board, Phone and Link column ids, label).

Setup (once, after this deploys):

1. BP Intake Form is a shareable board, so add **SVBC Integration** as a board member; until
   then every call answers 404.
2. Add `/webhook/bp-text-link` to the zone's Super Bot Fight Mode skip rule beside
   `/webhook/bp-feedback`.
3. On BP Intake Form, add two "send a webhook" automations, both to
   `https://bp-feedback.workers.bikesiliconvalley.org/webhook/bp-text-link?secret=<WEBHOOK_SECRET>`:
   "When an item is created" (the intake form's submissions) and "When a column changes" on
   **Phone** (staff corrections).

The 2,915 guests already on the board on 2026-12-21 had the link filled by a one-time script, so
the automations only need to cover new and changed guests.

## Secrets

```sh
pnpm exec cf workers secrets update WEBHOOK_SECRET --worker svbc-bp-feedback-notify          # production
pnpm exec cf workers secrets update WEBHOOK_SECRET --worker svbc-bp-feedback-notify-sandbox  # sandbox
```

Generate with e.g. `openssl rand -hex 32`. Anyone with this value can trigger a feedback email to
the organizer on any BP Request Form item, so treat it like a password, not a config value.

Monday access is required: every send reads the item from the board, and the same access does the
optional status write-back (see "Optional: write Sent/Failed back to the item"). It comes from the
`monday-auth` broker, not a stored token: both deployments bind `MONDAY_AUTH` (`bindings.worker` in
`cloudflare.config.ts`) to its `SyncToken` entrypoint — the *SVBC Staff Sync* OAuth app — production to
`svbc-monday-auth`, sandbox to `svbc-monday-auth-sandbox`. This Worker carries no transport copy, so
`src/mondayApi.ts` has its own `tokenProviderFor`: it asks the broker per request and re-asks once
on a 401, as the shared `graphql.ts` does. The cutover is done: neither deployment has a
`MONDAY_API_TOKEN` secret (the last copies were deleted 2026-11-19), and none should be added. The
code still reads one only when the binding is missing; with neither, the Worker logs
`bp-feedback-misconfigured`, answers 500 and sends nothing. Local `cf dev` has no broker to
call, so put a `MONDAY_API_TOKEN` in `.dev.vars` for it. Design:
`docs/superpowers/specs/2026-10-30-monday-oauth-broker-design.md`.

Because monday's webhook action can only carry the secret in the URL (see Data flow above), it
appears in this Worker's Cloudflare access logs (Logpush, `cf observability tail`) on every request.
Restrict who can read those logs the same way you'd restrict who holds `WEBHOOK_SECRET` itself,
and rotate the secret if that access ever widens.

## Write switch

The `FLAGS` KV key `bp-feedback-notify:writes` (`on` | `hold` | `off`; missing or unrecognized means
`off`) gates the send. The challenge echo is always live. `off` logs a masked skip line and answers
200 without sending or writing status back. `hold`, or a KV read error, answers **503**: this Worker
has no queue, so Monday's own webhook retries are the only retry. Monday gives up after its retry
window, so a feedback request fired mid-migration may need re-triggering by hand once the key is
back to `on`. Set the key with `node scripts/flags.mjs`; `<worker>:log` = `debug` adds masked
payloads to skip lines.

## Sandbox environment

Same convention as `member-portal`: `cf deploy --mode sandbox` deploys
`svbc-bp-feedback-notify-sandbox`, whose `EMAIL` binding can only deliver to
`sandbox@bikesiliconvalley.org` (Cloudflare-enforced via the binding's `allowedDestinationAddresses`, plus a
code-layer rewrite in `src/email/sandboxBinding.ts` — see that file's comment). `config/sandbox.json`
holds the sandbox Organizer Feedback Form's real URL; `config/production.json`'s
`feedbackFormUrl` now points at the real, live Organizer Feedback Form
(`https://forms.monday.com/forms/4a5ce8f0e00550987dffbcf96280094e`, confirmed live 2026-09-20 —
its questions and welcome/success copy are already organizer-specific; only the browser-tab title
and some dead board columns are still cosmetically wrong, see `migration-plan.md`). That cosmetic
cleanup doesn't block this Worker functionally, and production went live on 2026-11-03 (see Open
questions below).

**Confirmed working end-to-end as of 2026-09-21.** Sends to `sandbox@bikesiliconvalley.org` had
initially failed with `destination address is not a verified address` — Cloudflare requires every
`send_email` destination to be added and verified once, per account, before any Worker can deliver
to it (Compute → Email Service → Email Routing → Destination Addresses in the dashboard, which
emails a verification link to the address itself). Added and verified; a real monday automation
run (not just a direct curl call) was then confirmed landing via `wrangler tail`. This was an
account-level prerequisite, not per-Worker config — it also unblocks `member-portal`'s own sandbox
email testing, which hadn't hit it yet.

**CI deploys the sandbox.** The `deploy-sandbox` job in `../.github/workflows/workers.yml` runs
`cf deploy --mode sandbox` on each merge to `main` that touches this directory. It never
applies D1 migrations, so apply a new one to the sandbox D1 before merging. Token and re-runs:
[manual chapter 6](../docs/manual/06-ci-and-deploy.md#the-sandbox-deploy-token).

## Commands

```sh
pnpm install
pnpm test
pnpm run typecheck
pnpm run dev           # cf dev — local Worker, no real email sends without a send-email
                       # domain configured locally; see the Workers docs for local email testing
pnpm run dev:sandbox
pnpm run deploy:sandbox
pnpm run deploy         # production: live, and goes straight to real organizers
```

## Open questions

- ~~`workers_dev: true` is a placeholder route~~ — resolved (2026-09-21): this is the established
  pattern for secret-authenticated, webhook-only Workers in this repo (`funraise-sync`,
  `quickbooks-sync`, `mailchimp-sync`, `donation-rollups`, `benevity-import` all take webhook
  traffic on their default `*.workers.dev` URL with no custom route — access control is the
  shared secret, not domain trust). No route to add here. *Superseded by #379 (done December 2026):* every public
  Worker answers on a `*.workers.bikesiliconvalley.org` Custom Domain, so the zone's WAF applies, and `workers.dev` is off.
- ~~Production `feedbackFormUrl` is a placeholder~~ — resolved (2026-09-20): points at the real
  live form now (see Sandbox environment section above for the URL and what's still cosmetically
  pending on the board itself).
- ~~To go live in production~~ — done (2026-11-03): the Worker is deployed with
  `bp-feedback-notify:writes` = `on`, the live board has the `Post-Event Feedback` column
  (`color_mm8rtt99`), and the webhook automation is on, its handshake answered 200. Still open: no
  real item has gone through it yet, so a production email is unconfirmed, and staff need telling
  about the 24-hour resend cooldown. Since 2026-11-14 (D1 resend guard deployed, `sendStatus` set)
  the Worker writes `Sent to Organizer` back itself; the column still needs a `Send Failed` label
  before a failed send can show. Changing the board's structure
  takes board ownership; the `+` column button is simply dead without it.
