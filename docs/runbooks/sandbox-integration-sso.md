# Runbook: move the sandbox to an integration user that signs in with SSO

**Why.** The sandbox integration user, **Sandbox Integration** (monday user `117112617`), was
made on a plus-alias of an operator's inbox. SVBC's monday account now requires SSO, and a
plus-alias is not a Google Workspace user, so nobody can sign in as it. The three `(sandbox)`
OAuth apps are under that login too, so nobody can read their Client Secrets or Signing Secrets.

What that breaks today:

- `dtd-sync`'s sandbox webhook is signed with the sandbox Staff Sync app's Signing Secret (the
  app whose Client ID starts `a71fe5aaa`). Nobody can read that secret, so `dtd-sync` refuses
  every delivery (`JWT bad-signature`), and monday then turns the webhook off.
- No one can re-run consent, rotate a secret, or change an app's scopes or redirect URLs for the
  sandbox.

What still works until the old user goes: the sandbox broker's stored tokens, and the sandbox
webhooks of `donation-rollups`, `people-reclassification`, `mailchimp-sync` and
`benevity-import` (their Workers already hold the old app's Signing Secret).

**Do not delete or deactivate Sandbox Integration until step 9.** The sandbox broker hands out
that user's tokens to every sandbox Worker, and the sandbox webhooks belong to it. Deleting it
first stops all of them at once.

This follows the same pattern as the production move from a group to a user (`integration@`,
2026-12-16). Sandbox only; production is not touched.

## 1. New user in Google Workspace (Google Admin, an admin)

- [ ] Make a **user** (not a group, not an alias), for example
      `sandbox-integration@bikesiliconvalley.org`, first name **Sandbox**, last name **Integration**.
- [ ] Set its password, store it in the IT keychain, and turn on 2-step verification for it.
- [ ] If people need its mail, add a routing rule that copies it to a group (as for
      `integration@`).

## 2. New user in monday (a monday account admin)

- [ ] Admin → Users → invite the new address, with the same seats as SVBC Integration (CRM and
      Work Management). Role: **member**, not admin.
- [ ] Sign in once as the new user with SSO. Turn off its email notifications (profile →
      Notifications), because each board subscription sends mail.
- [ ] Write down its **user id** (open its profile; the number in the URL). It is not secret.

## 3. Three new sandbox apps (as an admin who signs in with SSO)

Make the apps under a login that will stay, so this does not happen again. Follow
[`monday-auth/SETUP.md`](../../monday-auth/SETUP.md) step 2 for the sandbox row of the table,
with these names, so they are not confused with the apps you cannot open:

| New app | Key | Scopes |
|---|---|---|
| `SVBC Portal (sandbox SSO)` | `portal` | as in SETUP.md |
| `SVBC Staff Sync (sandbox SSO)` | `sync` | as in SETUP.md, `webhooks:read` and `webhooks:write` included |
| `SVBC Read-only (sandbox SSO)` | `readonly` | as in SETUP.md |

- [ ] Redirect URL: `https://auth.workers.sandbox.bikesiliconvalley.org/oauth/callback` only.
- [ ] New OAuth Flow on (draft version → toggle → promote to live), then **Install**.
- [ ] Do not paste any Client ID, Client Secret or Signing Secret in chat, an issue, or a file.

## 4. Remove the old sandbox webhooks (while the old tokens still work)

monday lets only a webhook's creator delete it. The old webhooks were made by the old app, so
delete them through the broker **before** step 5 changes its app. Sandbox deliveries stop from
here until step 7; that is expected.

- [ ] From `monday-auth/`: set the sandbox mode's `WEBHOOKS_ENABLED` to `bindings.text("true")` in an
      uncommitted edit to `cloudflare.config.ts`, run `pnpm run deploy:sandbox`, then
      `git checkout cloudflare.config.ts` (`cf deploy` has no `--var`).
- [ ] From the repo root, list them (dry run; it also saves the list to
      `delete-app-webhooks.sandbox.json`, which step 7 uses to check that the same set comes back):

      MONDAY_AUTH_URL=https://auth.workers.sandbox.bikesiliconvalley.org \
        node scripts/keychain-env.mjs run --env sandbox -- \
        node scripts/delete-app-webhooks.mjs --env sandbox

      (The broker's Custom Domain. The zone's "Skip SBFM" rule lets scripts reach `/oauth/webhooks/`
      there; its workers.dev host is being turned off, issue #379.)

- [ ] Read the list, then run the same command with `--apply` at the end. It reports how many it
      deleted. A webhook made by another user or app is left, and listed as left. This step
      matters: the setup scripts skip an event a board already has, and once the broker holds the
      new app's token it can no longer delete these.
- [ ] Leave `WEBHOOKS_ENABLED` on for step 7, or run `pnpm run deploy:sandbox` with a clean `cloudflare.config.ts` to close it now.

## 5. Point the sandbox broker at the new apps and user

- [ ] PR: in `monday-auth/cloudflare.config.ts`, the sandbox mode's `EXPECTED_USER_ID` = the new user
      id from step 2. In `scripts/lib/windfall-board.mjs`, add the new id to `FORBIDDEN_USERS`
      (keep the old one until step 9). Update the ids in `monday-auth/README.md` and
      `docs/manual/03-accounts-and-access.md`. Merge it.
- [ ] From `monday-auth/`, set the six sandbox secrets from the step 3 apps (each prompts; nothing
      is echoed):

      pnpm exec cf workers secrets update PORTAL_CLIENT_ID --worker svbc-monday-auth-sandbox
      pnpm exec cf workers secrets update PORTAL_CLIENT_SECRET --worker svbc-monday-auth-sandbox
      pnpm exec cf workers secrets update SYNC_CLIENT_ID --worker svbc-monday-auth-sandbox
      pnpm exec cf workers secrets update SYNC_CLIENT_SECRET --worker svbc-monday-auth-sandbox
      pnpm exec cf workers secrets update READONLY_CLIENT_ID --worker svbc-monday-auth-sandbox
      pnpm exec cf workers secrets update READONLY_CLIENT_SECRET --worker svbc-monday-auth-sandbox

- [ ] `pnpm run deploy:sandbox` from `main` after the PR merges.
- [ ] In a private window, signed in to monday **as the new user**, run consent for `portal`,
      `sync` and `readonly` (SETUP.md step 3, the `/oauth/start/<app>` pages, with `START_KEY`).
      The old stored tokens are replaced; a "wrong user" page means the wrong login.
- [ ] Check `https://auth.workers.sandbox.bikesiliconvalley.org/health`: all three apps `ok`.
- [ ] Check what the new token reaches:
      `node scripts/check-monday-token-scope.mjs --workspace 18210301` (CRM Sandbox v4) for each app.

## 6. Give the new user its private sandbox boards

The new user reaches every Main board without a subscription. Private boards need one.

- [ ] Subscribe it to every **private** board in CRM Sandbox v4 (`18210301`) that the old user
      was on and a sandbox Worker uses (DTD Sync included). Never subscribe it to a production
      board, and never to a Wealth Screening board.
- [ ] Re-run `check-monday-token-scope.mjs` and compare with step 5.

## 7. New Signing Secret on the sandbox Workers, then new webhooks

The webhook Workers check the Staff sync app's Signing Secret. Copy it from the **new** app
(`SVBC Staff Sync (sandbox SSO)` → Basic Information → Signing Secret). It is not the Client
Secret.

- [ ] In each of `donation-rollups/`, `people-reclassification/`, `mailchimp-sync/`,
      `benevity-import/` and `dtd-sync/` (`quickbooks-sync` has no sandbox webhook yet):
      `pnpm exec cf workers secrets update MONDAY_SIGNING_SECRET --worker <that Worker's sandbox name>`
      (for example `svbc-donation-rollups-sandbox`).
- [ ] Before making `dtd-sync`'s webhook, compare its secret's fingerprint with the new app's,
      as in [`dtd-sync/README.md`](../../dtd-sync/README.md) "Checking the signing secret".
- [ ] Make the webhooks again through the broker, from the repo root, with `WEBHOOKS_ENABLED` on
      as in step 4. `scripts/create-app-webhooks.mjs` makes the same set that step 4 saved in
      `delete-app-webhooks.sandbox.json`, each at its Worker's address. It reads each Worker's
      webhook secret from the keychain (`DONATION_ROLLUPS_MONDAY_WEBHOOK_SECRET`,
      `PROMOTE_WEBHOOK_SECRET`, `MAILCHIMP_SYNC_MONDAY_WEBHOOK_SECRET`, `BENEVITY_WEBHOOK_SECRET`;
      `dtd-sync` takes none), so each must hold the secret that Worker has deployed. Dry run first:

      MONDAY_AUTH_URL=https://auth.workers.sandbox.bikesiliconvalley.org \
        node scripts/keychain-env.mjs run --env sandbox -- \
        node scripts/create-app-webhooks.mjs --env sandbox

      It stops before making anything if a saved webhook matches no Worker, or more than one, or
      a secret is missing. Read the list, then run it again with `--apply`. It skips a webhook the
      board already has, so a second run is safe. (Each Worker's own setup script, as in its
      README, still works for one Worker at a time.)
- [ ] Close the route: `pnpm run deploy:sandbox` from `monday-auth/` with a clean `cloudflare.config.ts`, then
      check that `POST /oauth/webhooks/sync` answers 404.

## 8. Test

- [ ] With `pnpm exec cf observability tail --worker <sandbox name>` open on each Worker, make one change that fires its
      webhook (for `dtd-sync`: drop the DTD CSV on a new empty item on the sandbox DTD Sync
      board). Each must log no `JWT` refusal.
- [ ] `sync-watchdog` and the sandbox Slack channel show no "needs consent" alert.

## 9. Retire the old user and apps

Only after step 8 passes.

- [ ] In monday, deactivate Sandbox Integration (`117112617`). Deactivation can be undone; delete
      it later if you want it gone for good.
- [ ] The three old `(sandbox)` apps stay under the old login. Ask monday support to remove them
      if they still show as installed.
- [ ] PR: drop `117112617` from `FORBIDDEN_USERS` and from the docs.
