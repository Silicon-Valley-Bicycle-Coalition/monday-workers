# Runbook: Benevity Box drop-off

Staff save a Benevity report CSV into a Box folder; `benevity-import` attaches it on the Benevity
Uploads board, imports it, files `YYMMDD Benevity <net>.xlsx` beside it and deletes the CSV. This
runbook sets that up per environment and covers the odd cases. Design:
`docs/superpowers/specs/2026-12-10-benevity-box-dropoff-design.md`; how it works:
`benevity-import/README.md`, "Box drop-off".

| | Folder | Box app | Config |
|---|---|---|---|
| Production | **Membership-contributions reports**, id `73661757317` | one app, one service account | `config/svbc.json` `box.folderId` (set) |
| Sandbox | **IT private - David only › Benevity drop-off (sandbox)**, id `446096865191` | a second app | `config/sandbox.json` `box.folderId` (set) |

Two apps, not one: a service account sees only what it is invited to, so the sandbox app can never
touch the production folder. The two configs must not share a folder id (`config/split.test.ts`).

## Before you start

1. **Check the Box plan allows custom apps.** In the Admin Console, open **Platform Apps** (or
   Integrations › Platform Apps Manager). If it is missing, or Client Credentials Grant cannot be
   used, stop: the sign-in method changes (JWT or an OAuth app) and the Box client with it. The
   rest of the design stands.
2. Be an Admin Console admin, or have one authorise the apps in step 3.

## Create each Box app (once per environment)

1. Box Developer Console › **Create Platform App** › **Custom App** › authentication method
   **Server Authentication (Client Credentials Grant)**. Name it `SVBC Benevity import` (production)
   or `SVBC Benevity import (sandbox)`.
2. **Configuration** › App Access Level **App Access Only**. Application Scopes: **Read all files and
   folders stored in Box** and **Write all files and folders stored in Box**, plus **Manage webhooks**.
   Untick **Manage signature requests**, which a new app has on by default. Save. (Sandbox app
   `SVBC Benevity import (sandbox)`, app 2962821, was created this way on 2026-12-10.)
3. **Authorization** › **Review and Submit**; an Admin Console admin approves it (Admin Console ›
   Integrations › Platform Apps Manager, or Apps › Custom Apps). Re-submit and re-approve after any
   scope change.
4. Note the **Client ID**, the **Client Secret** (Configuration tab) and the **Enterprise ID**
   (General Settings tab).
5. Find the app's **service account** (Configuration › Service Account Info: an automation user, an
   address like `AutomationUser_…@boxdevedition.com`).

## Give the service account its one folder

Invite the service account as **Editor** on **only** its environment's folder: production
**Membership-contributions reports** (`73661757317`), or the sandbox folder. Editor lets it upload,
read and delete files there; do not use a higher role, and do not invite either account anywhere
else.

The sandbox folder exists (**IT private - David only › Benevity drop-off (sandbox)**, `446096865191`,
created 2026-12-10) and is set in `config/sandbox.json`. A fork, or a replacement folder, sets
`"box"` there the same way:

```json
"box": {
  "folderId": "<sandbox folder id>",
  "platformLabel": "Benevity",
  "apiUrl": "https://api.box.com/2.0",
  "uploadUrl": "https://upload.box.com/api/2.0",
  "tokenUrl": "https://api.box.com/oauth2/token"
}
```

Copy the other four values from `config/svbc.json`. Commit and deploy it through a normal PR.

## Set the secrets

From `benevity-import/`, once per environment (sandbox shown; production is the same with
`--worker svbc-benevity-import`). cf prompts for each value:

```sh
pnpm exec cf workers secrets update BOX_CLIENT_ID --worker svbc-benevity-import-sandbox
pnpm exec cf workers secrets update BOX_CLIENT_SECRET --worker svbc-benevity-import-sandbox
pnpm exec cf workers secrets update BOX_ENTERPRISE_ID --worker svbc-benevity-import-sandbox
pnpm exec cf workers secrets update BOX_WEBHOOK_PRIMARY_KEY --worker svbc-benevity-import-sandbox
pnpm exec cf workers secrets update BOX_WEBHOOK_SECONDARY_KEY --worker svbc-benevity-import-sandbox
```

The two webhook keys come from the app's **Webhooks** tab in the Developer Console (generate them
there; Box shows the primary and secondary signature keys). Also put the Box app's
`BOX_CLIENT_ID`, `BOX_CLIENT_SECRET` and `BOX_ENTERPRISE_ID` in the operator keychain under the
same environment (`node scripts/keychain-env.mjs edit --env sandbox`), since the registration script
reads them from the environment. Never paste any of these into a file in the repo.

## Register the webhook

Use the Worker's Custom Domain (#379):
`https://benevity.workers[.sandbox].bikesiliconvalley.org/webhooks/box/benevity-dropoff`.
From the repo root (the keychain asks for its password):

```sh
node scripts/keychain-env.mjs run --env sandbox -- \
  node benevity-import/scripts/register-box-webhook.mjs --env sandbox --address <url> --dry-run
node scripts/keychain-env.mjs run --env sandbox -- \
  node benevity-import/scripts/register-box-webhook.mjs --env sandbox --address <url>
node scripts/keychain-env.mjs run --env sandbox -- \
  node benevity-import/scripts/register-box-webhook.mjs --env sandbox --list
```

`--dry-run` prints the request (token redacted) and sends nothing; it refuses an environment whose
`box` is `null`. The create call makes a `FILE.UPLOADED` webhook on the folder and prints its id;
`--list` shows the app's webhooks, and `--delete <id>` removes one (for a replaced Worker address).
Register once: a second webhook on the same folder doubles every delivery (harmless, since each
Box file version is one drop-off, but wasteful).

Set the write switch before the first real drop-off: `node scripts/flags.mjs benevity-import writes on --env sandbox`.
Then run the sandbox UAT (`docs/uat/benevity-import.md`, "Try the Box drop-off"), which is also the
first check that Monday's `/file` endpoint accepts the Worker's upload.

## Rotating the signature keys

The route accepts a delivery signed by either key. To rotate without a gap:

1. In the Developer Console (Webhooks tab), generate a new **secondary** key. Set it:
   `cf workers secrets update BOX_WEBHOOK_SECONDARY_KEY --worker svbc-benevity-import` (`--worker svbc-benevity-import-sandbox` for sandbox).
2. Make it the primary in the Developer Console, so Box signs with it first, and set
   `BOX_WEBHOOK_PRIMARY_KEY` to the same value.
3. Generate a fresh secondary, and set `BOX_WEBHOOK_SECONDARY_KEY` to it. The old key now verifies
   nothing.

To rotate the app's client secret instead: reset it in the Developer Console, then
`cf workers secrets update BOX_CLIENT_SECRET --worker svbc-benevity-import` (or the `-sandbox` Worker) and update the keychain copy.

## Things to know

- **Before the secrets are set, a drop-off is lost.** Until all five secrets are set (and, in the
  sandbox, `box` is configured), the route answers 200 without enqueuing. Save the CSV again after
  setup. The same goes for anything saved while the webhook was missing.
- **A CSV moved out of the folder mid-processing** is still imported and filed, and is deleted from
  wherever it now is: the delete uses the file's id and the etag read at the start, so a newer
  version is never trashed. If the CSV is gone before its workbooks were filed, a Review item says
  so and lists the disbursements to file by hand.
- **After a "file by hand" Review item**, file the workbook, and do **not** save the same CSV again
  once the workbook is filed and moved (to a Processed folder, say): the Worker would see the name
  free again and may write a second workbook. If it must be re-saved first, the re-save is safe only
  while the hand-filed workbook is still in the folder.
- **The other Review item** ("imported and its workbooks filed, but the CSV could not be removed")
  needs only a hand delete.
- **A `kept` CSV** (header error in a block, or a newer version saved) stays in the folder with no
  Review item. Fix the report and save it again.
- **Write switch.** `on` is normal. `off` is a dry run: the drop-off is recorded stamped `dropped`,
  nothing is written to Monday or Box, the CSV stays; **save the CSV again after switching to `on`**.
  `hold` (or `unknown`): unlike the Monday routes, the Box route does not answer 503 (Box
  redelivers only for a limited window, so a long hold would lose the drop-off). It records the
  drop-off, enqueues it unstamped and answers 200; the consumer leaves it on the queue with backoff
  and processes it once writes are `on`, so there is nothing to re-save. A hold longer than the
  queue's retry budget (about four days) dead-letters it with no Review item (writes aren't `on`)
  and the row stays `received`: save those CSVs again after the flip. Details:
  `docs/runbooks/migration-hold.md`.
- Only a CSV directly in the watched folder is processed; the Worker's own workbooks come back
  through the webhook and are ignored after one read.
- Logs hold Box file ids only, never file names or report content.
- A Box outage retries on the queue's backoff (about four days) before the message dead-letters.
- Staff-facing wording (the protocols that tell Martha to save the CSV into the folder) lives in
  `monday-migration/protocols` and changes only after Martha signs off.
