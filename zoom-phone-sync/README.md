# zoom-phone-sync

**Status: built, not live.** Ingest (#52), the nightly phone index with rematch and expiry
(#53), and the queue consumer that writes timeline entries and Last Phone Contact (#54) are in.
The sandbox has its D1, its queues, its Zoom app and a Worker deployed by hand on 2026-11-21, but
the Worker has no `ZOOM_WEBHOOK_SECRET` yet and the Zoom app doesn't send to it (see
[Sandbox Zoom app](#sandbox-zoom-app)). Not yet: real payload fixtures (#50, waiting on a staff
line), `zoom.smsUrl`, the sandbox `zoom.includeUsers`, the sandbox end-to-end run (#55), and
everything in production (#56).

Logs Zoom Phone calls and texts between staff and supporters on each supporter's Monday People
item: one Emails & Activities timeline entry per call or text, plus a 🔒 Last Phone Contact date.

Design: [`docs/superpowers/specs/2026-11-19-zoom-phone-sync-design.md`](../docs/superpowers/specs/2026-11-19-zoom-phone-sync-design.md).

Shape, in brief:

* Zoom Phone webhooks (`phone.caller_call_element_completed`, `phone.callee_call_element_completed`,
  `phone.sms_sent`, `phone.sms_received`) → signature check → D1 dedupe → queue → consumer writes
  Monday. Recordings, voicemail and transcripts are never subscribed.
* Matching by phone number through a nightly D1 index of People's Phone column, normalized to
  E.164. Unmatched numbers are retried for 14 days, then deleted. It never creates a person.
* Write switch `zoom-phone-sync:writes`, `sandbox` environment with its own Zoom app limited to a
  test line, Monday access through `monday-auth`'s `SyncToken`.

Decided 2026-11-19: texts are logged without their content, with a link to Zoom; a shared number
logs on each person; every staff line is included; staff are told through the communication-logging
protocol, updated the day production writes go on. Phone coverage, counted 2026-11-19: 59% of
People, 70% of current members.

## What's built (#52)

* `POST /webhooks/zoom` (`src/webhook/route.ts`): verifies `x-zm-signature` with
  `crypto.subtle.verify` (constant time) and rejects timestamps more than 5 minutes off, both with
  401, before anything else, the `endpoint.url_validation` answer included (an unsigned one would
  be an HMAC oracle for forging signatures). A signed delivery skips the per-IP rate limiter.
  Bodies over 256 KB get 413 (Content-Length checked, and the read itself capped), and a request
  that can't verify on its headers alone is rate limited before its body is read
  (`src/rateLimit.ts`).
* Ingest filter (`src/webhook/parse.ts`): drops internal calls, staff lines outside
  `zoom.includeUsers` or in `zoom.excludeUsers` (matched by Zoom user id, email or extension),
  events with no external E.164 number, and other Zoom accounts when `zoom.accountId` is set.
  Each event is rebuilt from named fields, so the SMS `message`, `recording_id` and `voicemail_id`
  never reach D1, the queue or a log.
* D1 migration `0001`: `phone_events` (plus `call_id`, `received_at` and `enqueued_at` beyond the
  design: `call_id` lets the consumer group a call's elements, `enqueued_at` lets a redelivery
  re-enqueue a row whose first send failed), `phone_event_items`, `phone_index`.
* Queue messages carry only `{ eventId }` and the write-switch stamp. Logs are counts and event
  names only; `src/webhook/route.test.ts` checks no number, name or text reaches one.
* Test fixtures in `test/fixtures/` are **synthetic** until #50 captures real deliveries; the
  parser accepts both flat (`caller_did_number`) and nested (`caller.did_number`) call fields
  meanwhile.

## Sandbox Zoom app

There is one Zoom account, so the sandbox has its own Server-to-Server OAuth app (design,
"Sandbox"). dwk created it on 2026-11-20 (#50):

* **App:** `SVBC zoom-phone-sync sandbox` in the Zoom App Marketplace, on SVBC's account
  (`zoom.accountId` in `config/sandbox.json`).
* **Scopes:** read-only, added by Zoom for the four events: `phone:read:call:admin`,
  `phone:read:call_log:admin`, `phone:read:sms_message:admin`. The Worker makes no Zoom API calls,
  so the client id and client secret are unused and are not stored anywhere.
* **Events:** the four in the shape above and no others. Never recording, voicemail, transcript or
  AI summary events.
* **Secret Token:** one for each app, on the app's Feature page (under Token). Every event
  subscription of the app signs with it. It goes in `ZOOM_WEBHOOK_SECRET`, never in the repo.
* **Event subscriptions:**
  * `capture`: points at the temporary capture Worker `svbc-zoom-capture-sandbox` (not in this
    repo), which stores raw deliveries for the #50 fixtures. Remove it with that Worker after
    the fixtures land.
  * `sandbox-worker`: points at this Worker's sandbox Custom Domain (#379),
    `https://zoom-phone.workers.sandbox.bikesiliconvalley.org/webhooks/zoom`. Not added yet.
    Never point it at the `workers.dev` host, which #379 turns off later.

Both subscriptions send for every user on the account. The sandbox Worker drops every staff line
outside `zoom.includeUsers` before D1, so production staff calls never reach the sandbox People
board. With `includeUsers: []` (today) it drops all of them, and URL validation still works.

### Connecting the sandbox Worker

Run from `zoom-phone-sync/`. The order matters: Zoom's Validate button needs the secret already on
the Worker, because the Worker answers `endpoint.url_validation` only when the request's signature
checks out.

1. Deploy the sandbox from `main` (the live copy is from the #87 branch):
   `pnpm install --frozen-lockfile && pnpm run deploy:sandbox`. This deploy also attaches the
   sandbox Custom Domain, because CI does not deploy this Worker's sandbox yet.
2. In the Cloudflare dashboard, `bikesiliconvalley.org` zone → Security → WAF → Custom rules,
   make sure the "Skip SBFM" rule (rule 1) matches `/webhooks/zoom` on
   `zoom-phone.workers.sandbox.bikesiliconvalley.org`. Without it, Super Bot Fight Mode challenges
   Zoom's POSTs and Validate fails ([chapter 3](../docs/manual/03-accounts-and-access.md#cloudflare)).
3. In the Zoom App Marketplace, open Manage → Created Apps → `SVBC zoom-phone-sync sandbox` →
   Feature, and copy the Secret Token under Token.
4. `pnpm exec cf workers secrets update ZOOM_WEBHOOK_SECRET --worker svbc-zoom-phone-sync-sandbox`, and paste it at the prompt.
5. Back on Feature, under Event Subscriptions, press Add Event Subscription and name it
   `sandbox-worker`: method Webhook, the Custom Domain endpoint above, Validate (it must show Validated),
   then Add Events → Zoom Phone (not Phone, which lists only WhatsApp events) → the same four
   events → Done → Save.
6. Check: `pnpm exec cf observability tail --worker svbc-zoom-phone-sync-sandbox` shows no `rejected delivery` lines when Zoom
   sends. Until step 7 each delivery is counted as skipped (`excluded`, or `internal` for a
   staff-to-staff call), and nothing reaches D1.
7. When a staff member lends a test line (as #50 needs too), put its Zoom user id, email or
   extension in `zoom.includeUsers` in `config/sandbox.json`, merge, deploy the sandbox again,
   and run #55 with `zoom-phone-sync:writes` turned `on` in `sandbox-FLAGS`.

To deploy the sandbox from CI instead of by hand, add `"sandbox": {}` to this Worker's entry in
`.github/workers.json`, but only after `svbc-zoom-phone-sync-sandbox` is on the
`github-sandbox-deploy` token's Workers list. A sandbox deploy the token can't make fails, and a
failed sandbox deploy holds every production deploy (`docs/manual/06-ci-and-deploy.md`).

## Before the production deploy (#56)

`cf d1 create --name svbc-zoom-phone-sync`, put its id in `cloudflare.config.ts`, apply the migrations
(`cf d1 migrations apply <database id>`), `cf queues create --queue-name zoom-phone-sync-writes` (and its `-dlq`), a production Zoom app built like
the sandbox one, `ZOOM_WEBHOOK_SECRET` on the production Worker, and `zoom.smsUrl`. The sandbox
D1, queues and Zoom app are done (#87, #50).

```sh
pnpm test
pnpm run typecheck
```
