# email-signature

[Appendix A](../reference/email-signature.md) lists this Worker's routes, crons, queues, storage and bindings.

Deployed as `svbc-email-signature` on the custom domain `signature.bikesiliconvalley.org`, behind
Cloudflare Access (staff only). It is a static page with no Worker script, no secrets and no
Monday or Google access, and it isn't part of the CRM migration. There is no sandbox copy.

## What it does

Staff fill in their name, pronouns, title, email, phone, extension and meeting link, see their two
Gmail signatures (a full one with the logo and the current campaign banner for new emails, and a
text-only one for replies and forwards), and copy each into Gmail with one click. If it's down,
staff can't make or refresh a signature; nothing else depends on it, and
`scripts/build-email-signature.mjs` builds the same signatures from the command line.

## Trigger and data flow

Everything runs in the staff member's browser.

1. The browser loads `public/index.html`, `app.mjs`, `page.mjs`, `signature.mjs`, the stylesheet
   and fonts, and fetches `campaign.json` (the current banner, or `null`).
2. As they type, `page.mjs` checks the form and `signature.mjs` renders both signatures, with
   images from `images.bikesiliconvalley.org`.
3. **Copy** puts the signature on the clipboard as `text/html` and `text/plain`. If the browser
   refuses clipboard access, the page copies the selected preview instead, or leaves it selected
   for ⌘C or Ctrl+C.
4. The details are saved in the browser's `localStorage` (`svbc-signature-details`) for the next
   visit; **Forget my details** removes them. Nothing is sent anywhere.

## Monday boards and columns

None. The page doesn't read or write Monday.

## Secrets

None. The `deploy-production` job deploys it with the `production` environment's
`CLOUDFLARE_API_TOKEN`, whose Workers policy must list `svbc-email-signature`
([chapter 6](../06-ci-and-deploy.md#the-production-deploy-token)).

## Write switch

None. The page writes nothing outside the staff member's own browser.

## Failure modes

- **Access misconfigured:** the page is public. It holds no data, but anyone could make an
  SVBC-branded signature. Access must cover `signature.bikesiliconvalley.org`; `workers_dev` and
  `preview_urls` are off so the custom domain is the only hostname.
- **`campaign.json` invalid or unreachable:** the page shows "Couldn't load the current campaign
  banner" and keeps Copy off. The Worker's tests and the CLI's check the committed file, so this
  needs a bad file to reach `main` past CI.
- **A banner image deleted from R2:** signatures already in Gmail show a broken image. Never
  delete an old banner (the [runbook](../../runbooks/email-signature.md) explains why).
- **The production token doesn't list the Worker:** its `deploy-production` job fails with "No
  access to the specified service"; add it to the token and re-run.

## Operator scripts

`scripts/build-email-signature.mjs <details.json>` builds the same signatures from a JSON file, and
`scripts/build-font-modules.mjs` regenerates `public/fonts/`. Deploy by hand from
`email-signature/` with `pnpm run deploy`.

## Changing it

- **A new campaign:** upload the banner and edit `public/campaign.json`
  ([runbook](../../runbooks/email-signature.md#change-the-campaign)). Merging deploys it.
- **The signature's look:** edit `public/signature.mjs`, then rebuild the committed example with
  `node scripts/build-email-signature.mjs docs/email-branding/signature/example.json`. The CLI's
  tests and the page's parity test both cover it.
- **The page:** `public/index.html`, `style.css`, `app.mjs` (DOM) and `page.mjs` (logic, tested in
  Node). Run `pnpm test` in `email-signature/`.

## Further reading

- [`email-signature/README.md`](../../../email-signature/README.md): files, Access setup, local
  development.
- [Runbook: staff Gmail signatures](../../runbooks/email-signature.md).
- Design: [`docs/superpowers/specs/2026-12-08-email-signature-builder-design.md`](../../superpowers/specs/2026-12-08-email-signature-builder-design.md).
