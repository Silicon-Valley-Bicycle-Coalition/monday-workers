# email-signature

[Appendix A](../reference/email-signature.md) lists this Worker's routes, crons, queues, storage and bindings.

**Not deployed yet**: its first deploys failed on the token (steps in
[its README](../../../email-signature/README.md), "Deploy"). It is configured as `svbc-email-signature` on
the custom domain `signature.bikesiliconvalley.org`, with a
sandbox copy `svbc-email-signature-sandbox` on `signature.sandbox.bikesiliconvalley.org`, behind
Cloudflare Access (staff only; admins for `/admin`). It is a Hono Worker in front of static assets
with a D1 database and an R2 bucket, and no secrets and no Monday or Google access. It isn't part of
the CRM migration.

## What it does

Staff fill in their name, pronouns, title, email, phone, extension and meeting link, see their two
Gmail signatures (a full one with the logo and the current campaign banner for new emails, and a
text-only one for replies and forwards), and copy each into Gmail with one click. Admins edit what
every signature shares (campaign banner, link and text, the organization and social lines, the
logo) at `/admin/`: save a draft, preview it, publish, and restore any earlier version. When a new
version is published, staff see a notice telling them to copy again. If it's down, staff can't make
or refresh a signature; nothing else depends on it, and `scripts/build-email-signature.mjs` builds
the same signatures from the command line.

## Trigger and data flow

The signature is made in the staff member's browser.

1. The browser loads `public/index.html`, `app.mjs`, `page.mjs`, `signature.mjs`, the stylesheet
   and fonts, and fetches `/api/template` (the published template, its revision and the date it
   changed).
2. As they type, `page.mjs` checks the form and `signature.mjs` renders both signatures, with
   images from `images.bikesiliconvalley.org` (the sandbox serves its own at `/images/`).
3. **Copy** puts the signature on the clipboard as `text/html` and `text/plain`, and remembers the
   template revision copied. If the browser refuses clipboard access, the page copies the selected
   preview instead, or leaves it selected for ⌘C or Ctrl+C.
4. The details are saved in the browser's `localStorage` (`svbc-signature-details`) for the next
   visit; **Forget my details** removes them. They are never sent to the Worker.

An admin's page (`/admin/`) talks to `/api/admin/*`: it reads the draft, saves it, uploads images
(PNG or JPEG, under 1 MB, wider than tall) to R2 under a hashed name, publishes, and restores. Each
version, the one draft and every uploaded image's record are rows in D1.

## Monday boards and columns

None. The Worker doesn't read or write Monday.

## Secrets

None. The `deploy-sandbox` and `deploy-production` jobs deploy it with each environment's
`CLOUDFLARE_API_TOKEN`, whose Workers policy must list `svbc-email-signature-sandbox` and
`svbc-email-signature` ([chapter 6](../06-ci-and-deploy.md#the-production-deploy-token)). The two
Access application tags (`aud`) are in `config/svbc.json` and `config/sandbox.json`; they aren't
secret.

## Write switch

None. It writes only its own D1 and R2, and only when an admin saves, publishes or uploads.

## Failure modes

- **Access misconfigured or its `aud` missing:** with an empty `aud` the Worker answers 403 to
  everything. With Access not covering the hostname, the Worker still checks the token, so the page
  isn't public. If the admin application's policy lists too many people, they can publish.
- **`/api/template` fails:** the page shows "Couldn't load the signature template" and
  keeps Copy off. The published template is validated at publish, so this means D1 or the Worker is
  down.
- **A banner image deleted from R2:** signatures already in Gmail show a broken image. The Worker
  never deletes one; don't delete an old banner by hand (the
  [runbook](../../runbooks/email-signature.md) explains why).
- **Two admins edit at once:** a save or publish from a stale view is refused with a 409 (a
  publish names the draft revision the admin previewed, so a draft saved since is never published
  unseen); the second admin reloads to see the first's change. Restore is the exception: it
  publishes an old version and discards whatever draft there is, as its confirm dialog says.
- **A migration not applied to D1:** `deploy-production` holds the deploy until it is
  (`scripts/ci-pending-migrations.mjs`); the Worker's routes fail until then.
- **The deploy token doesn't list a Worker:** its job fails with "No access to the specified
  service"; add the Worker to the token and re-run.

## Operator scripts

`scripts/build-email-signature.mjs <details.json> [--template <file>]` builds the same signatures
from a JSON file (the template defaults to `email-signature/config/template.default.json`; the admin
page's **Download JSON** gives any version), and `scripts/build-font-modules.mjs` regenerates
`public/fonts/`. Deploy by hand from `email-signature/` with `pnpm run deploy` or
`pnpm run deploy:sandbox`.

## Changing it

- **A new campaign:** use the admin page
  ([runbook](../../runbooks/email-signature.md#change-the-campaign)). No deploy.
- **Who is an admin:** edit the **SVBC Email Signature Admin** Access application's policy.
- **The signature's layout:** edit `public/signature.mjs`, then rebuild the committed example with
  `node scripts/build-email-signature.mjs docs/email-branding/signature/example.json`. The CLI's
  tests and the page's parity test both cover it. Admins change content, never layout.
- **The pages:** `public/index.html`, `style.css`, `app.mjs` (DOM) and `page.mjs` (logic, tested in
  Node); the admin page under `public/admin/`. Run `pnpm test` in `email-signature/`.

## Further reading

- [`email-signature/README.md`](../../../email-signature/README.md): files, the manual deploy
  steps, Access setup, local development.
- [Runbook: staff Gmail signatures](../../runbooks/email-signature.md).
- Design: [`docs/superpowers/specs/2026-12-08-email-signature-builder-design.md`](../../superpowers/specs/2026-12-08-email-signature-builder-design.md).
- Admin editing: [`docs/superpowers/specs/2026-12-08-email-signature-admin-design.md`](../../superpowers/specs/2026-12-08-email-signature-admin-design.md).
