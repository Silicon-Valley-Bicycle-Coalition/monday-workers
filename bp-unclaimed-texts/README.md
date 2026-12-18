# bp-unclaimed-texts

**Dry run only.** This Worker has no texting provider. It finds the guests who should get a text
and logs that a text *would* go out; it sends nothing. Plan and open questions:
[GitHub #410](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/410).

## What it does

At the end of a Bike Valet event, staff set the event's **Unclaimed Texts** status on **BP Request
Form** to **Send Now**. A Monday automation calls this Worker, which:

1. Reads the event item (never the webhook body) and checks that the column still says **Send Now**.
2. Finds every **BP Check-ins** item whose hidden **Event Key** is that event's item id.
3. Picks the guests to text: **Bike** is not `Picked Up`, `Texted` or `Left Overnight`, **OK to
   Text** is checked, and **Mobile Phone** is a valid US number.
4. Claims each guest in D1, so no guest is ever texted twice, then "sends" one text each through
   the dry-run sender (a log line with the check-in id and message length, never the number or the
   words).
5. Marks each texted guest **Texted** with **Texted At**, then sets the event to **Sent**, or to
   **Send Failed** if anything failed.

The text (one SMS segment, `src/message.ts`):

> SVBC Bike Valet: your bike (tag 101) is still at the valet for Sunday Streets. We are closing
> now. Please come to the corral or reply. Reply STOP to opt out.

## Monday boards and columns

Ids are in `config/sandbox.json`. `config/production.json` has no boards: the live BP Check-ins
board and the live **Unclaimed Texts** column don't exist yet, so a production deploy answers 500
and texts no one.

| Board | Column | Use |
|---|---|---|
| BP Request Form (sandbox) `18441421707` | Event Name | Read, for the text |
| BP Request Form (sandbox) | Unclaimed Texts (status: Not Yet, Send Now, Sent, Send Failed) | Trigger; written back |
| BP Check-ins (sandbox) `18444723548` | Name (tag number) | Read, for the text |
| BP Check-ins (sandbox) | Event Key (hidden, filled from the QR link `?event=<item id>`) | Read, to find the event's guests |
| BP Check-ins (sandbox) | Bike (status: Checked In, Picked Up, Texted, Left Overnight) | Read; written `Texted` |
| BP Check-ins (sandbox) | Mobile Phone, OK to Text | Read |
| BP Check-ins (sandbox) | Texted At (date) | Written |

Guests check in on the BP Check-ins WorkForm. Each event gets its own QR code that links to the form
with `?event=<the event's item id>`, which fills the hidden Event Key. The form's public link is the
whole credential for it, so it is never committed here.

## Setup (sandbox)

None of this is done yet. Each step changes Cloudflare or Monday, so it is the IT volunteer's to run.

```sh
cd bp-unclaimed-texts
pnpm exec wrangler d1 create svbc-bp-unclaimed-texts-sandbox     # paste the id into env.sandbox
pnpm exec wrangler d1 migrations apply svbc-bp-unclaimed-texts-sandbox --remote --env sandbox
pnpm exec wrangler secret put WEBHOOK_SECRET --env sandbox       # openssl rand -hex 32
node ../scripts/flags.mjs bp-unclaimed-texts writes on --env sandbox
pnpm run deploy:sandbox
```

Then on **BP Request Form (sandbox)**: add the automation "When **Unclaimed Texts** changes to
**Send Now**, send a webhook" to
`https://bp-unclaimed.workers.sandbox.bikesiliconvalley.org/webhook/bp-unclaimed-texts?secret=<WEBHOOK_SECRET>`.
Monday's handshake needs the Worker deployed first.

To test: set **Sandbox test event** to **Send Now**. With the four test check-ins, only tag 101
qualifies (102 is picked up, 103 said no to texts, 104 has no number). Expect one
`bp-unclaimed-dry-run` log line, tag 101 set to **Texted**, and the event set to **Sent**. To run it
again for the same guest, delete its D1 row and set **Bike** back to **Checked In**:

```sh
pnpm exec wrangler d1 execute svbc-bp-unclaimed-texts-sandbox --remote --env sandbox \
  --command "DELETE FROM texts WHERE checkin_id = <check-in item id>"
```

## Write switch

Key `bp-unclaimed-texts:writes`. `hold`/`unknown`: 503, Monday retries. `off`: a masked skip line,
200, nothing read or written. The challenge echo always works.

## Limits

- `maxTextsPerEvent` (150): more eligible guests than this and the run texts no one and reads
  **Send Failed**, so a wrong Event Key can't text every check-in on the board.
- The run happens in `waitUntil` after a 202, which Cloudflare allows about 30 seconds. That is
  plenty for a dry run. A real provider at hundreds of bikes should move the sends to a Queue.

## Sending real texts

A later change, after SVBC decides (see #410):

- Pick a provider: Twilio (about $0.0083 a segment plus carrier fees, $1.15 a month for a number),
  or Zoom Phone SMS if its API can send from SVBC's existing number.
- Register the sending number for US business texting (10DLC brand and campaign) before any real
  send; carriers block unregistered traffic.
- Add a sender class next to `DryRunSender` in `src/textSender.ts`, a secret for its key, a new
  `sender` value in config, and a sandbox rule that can only reach one test phone.
- Handle STOP replies (Twilio does this on its side by default).
- Decide how long check-in phone numbers stay on the board.

## Changing it

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run typecheck
```

Key files: `src/index.ts` (route and run), `src/boards.ts` (reads), `src/statusWrites.ts` (writes),
`src/textGuard.ts` with `migrations/` (send guard), `src/textSender.ts` (dry run), `src/message.ts`.
`src/flags.ts` is a byte-identical copy of `member-portal/src/flags.ts`.
