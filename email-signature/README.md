# email-signature

A staff page at <https://signature.bikesiliconvalley.org> where SVBC staff make their Gmail
signatures: fill in a short form, see the full signature (logo, contact lines, the current
campaign banner) and the text-only reply one, and copy each into Gmail with one click. Admins edit
what every signature shares (the campaign banner above all) at `/admin/`, without a deploy.

It is a Hono Worker named `svbc-email-signature` in front of its static assets
(`run_worker_first`, so every request passes the Access check). The published template, the draft
and the image records live in D1 (`DB`); uploaded banners and logos in R2 (`IMAGES`). It has no
secrets and no Monday or Google access. A person's details are kept only in their own browser's
`localStorage`; the server never sees them.

## Files

| File | What it is |
|------|------------|
| `src/index.ts` | The Hono app: Access check, rate limit, security headers, the `/admin/` asset mapping. |
| `src/access.ts`, `src/config.ts`, `src/environment.ts` | Access JWT check (`status-page`'s), config validation, and the `config/*.json` choice by `ENVIRONMENT`. |
| `src/routes/template.ts`, `src/store.ts`, `src/images.ts` | The template, draft, publish, restore and image-upload routes; their D1 queries; PNG/JPEG size reading. |
| `migrations/0001_template.sql` | D1 schema, seeded with version 1 and the two images already hosted. |
| `config/svbc.json`, `config/sandbox.json` | Per-environment: Access (`teamDomain`, `staffAud`, `adminAud`, `allowedEmailDomain`), `imageBaseUrl`, `serveImages`. `config/split.test.ts` fails if they share a sink. |
| `config/template.default.json` | The template that seeds version 1 and is the CLI's default. Replaces part 1's `public/campaign.json`. |
| `public/signature.mjs` | The renderer: `validateDetails`, `validateTemplate`, `renderSignatures`. `scripts/build-email-signature.mjs` imports it too, so the page and the CLI produce the same HTML. Plain ES module, no `node:` imports. |
| `public/page.mjs`, `app.mjs` | The staff page's logic (tested in Node) and its DOM wiring: previews, Copy, `localStorage`, the "template changed" notice. |
| `public/admin/` | The admin page: the form, live preview, draft, publish, history and restore. |
| `public/index.html`, `style.css` | The staff page, in the design system's colours and type (`docs/design-system/`). |
| `public/fonts/` | Nunito Sans and its licence, written by `scripts/build-font-modules.mjs`. Never Google Fonts. |
| `test/` | `node --test`: CLI parity, form logic, and that the page loads only its own files and the hosted images. |

The Content-Security-Policy is `default-src 'self'` with images from `images.bikesiliconvalley.org`
and `style-src 'self' 'unsafe-inline'`. The inline styles are needed because the signature
previews are the email HTML, which is all inline `style` attributes; `script-src` stays `'self'`.

## Develop

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm exec cf d1 migrations apply <database id> --local   # the DB binding's id in cloudflare.config.ts
printf 'ACCESS_DEV_BYPASS=1\n' > .dev.vars          # git-ignored; acts as an admin, localhost only
pnpm run dev                                         # cf dev -- --infer-origin-from-routes=false
```

`--infer-origin-from-routes=false` is needed because the config's domain is a custom domain;
without it `cf dev` tries to serve as that hostname. The same commands are in
`.claude/launch.json`. Admin writes still need an `Origin` header equal to the request's own, which
a browser sends; the dev bypass doesn't skip that check.

The Copy button needs clipboard access. Embedded browsers and some settings refuse it; the page
then copies the selected preview instead (or leaves it selected for ⌘C or Ctrl+C).

## Change the campaign

Open `/admin/` (admins only), edit the form, **Save draft**, check the preview, **Publish**. Staff
then see "The signature template changed" and re-copy their new-email signature. **Restore**
re-publishes an earlier version as a new one; banners from earlier versions keep loading, since
images are never overwritten or deleted. Runbook: `docs/runbooks/email-signature.md`.

## Deploy

Two Workers: `svbc-email-signature` (production) and `svbc-email-signature-sandbox` on
`signature.sandbox.bikesiliconvalley.org` (`--mode sandbox`, own D1 and R2 bucket). Merges that touch
this directory deploy the sandbox (`deploy-sandbox`), then production (`deploy-production`, held by
`scripts/ci-pending-migrations.mjs` while the D1 has unapplied migrations). By hand:
`pnpm run deploy` or `pnpm run deploy:sandbox`.

### Manual steps before merging

1. **Placeholder Workers**, so the deploy tokens can list them (the token's Workers list offers
   only Workers that exist; docs/manual/06-ci-and-deploy.md, "The production deploy token"): create
   `svbc-email-signature-sandbox` in the dashboard (Workers & Pages › Create › Hello World) and add
   it to the sandbox token; do the same for `svbc-email-signature` on the production token if part
   1's deploy still hasn't happened. The first deploy replaces each placeholder.
2. **Create the D1 databases** `svbc-email-signature` and `svbc-email-signature-sandbox`
   (`pnpm exec cf d1 create --name <name>`) and put their ids in `cloudflare.config.ts`, replacing the
   `00000000-…` placeholders.
3. **Create the R2 bucket** `svbc-email-images-sandbox` (not public). Production uses the existing
   shared `svbc-email-images`.
4. **Apply `migrations/0001_template.sql` to both D1s before merging**
   (`pnpm exec cf d1 migrations apply <database id>` with each mode's `DB` id from
   `cloudflare.config.ts`, adding `--mode sandbox` for the sandbox), or the production deploy is held.
5. **Create the two Access applications** (staff and admin, two in total, not per environment),
   each covering both hostnames' paths as in "Access" below, and put their `aud` tags (`staffAud`,
   `adminAud`) in `config/svbc.json` and `config/sandbox.json`. Until then every request is 403,
   because an empty `aud` matches nothing. The two must differ.
6. After the first deploys, move `signature.bikesiliconvalley.org` and
   `signature.sandbox.bikesiliconvalley.org` from `domains.pending` to `domains.customDomains` in
   `sync-watchdog/config/svbc.json`; `sync-watchdog` alerts on any Custom Domain it doesn't expect.
7. **Once, on the sandbox:** upload the same image twice with its row deleted from the sandbox D1
   `images` table in between, and check the R2 object is unchanged (same etag and upload time).
   That confirms R2 honours `onlyIf: { etagDoesNotMatch: '*' }`, the guard that keeps an image
   mail already points at from being replaced.

## Access

Cloudflare Access with the Zero Trust organization and Google Workspace identity provider SVBC's
other staff tools already use (see `svbc-bike-lanes/README.md`, "Access", to recreate them on a
fork). Two applications, each covering both hostnames:

| Application | Covers | Policy |
|-------------|--------|--------|
| **SVBC Email Signature** (staff) | The whole hostname | **Allow**, Emails ending in `@bikesiliconvalley.org` |
| **SVBC Email Signature Admin** | `/admin` and `/api/admin` | **Allow**, the named admins (or a Google group) |

Login: Google Workspace only, instant auth, 24-hour sessions. Access gives the more specific path
precedence, so admin requests carry the admin application's token. **The admins are that
application's policy**, changed in the Zero Trust dashboard with no deploy and no list in this
public repo. The Worker checks the token itself: admin paths require `adminAud`, every other path
`staffAud`, and the email domain applies to both (an admin is a staff account). The staff page never
requests an admin path and the admin page never a staff one; it reads the template through
`/api/admin/state` and loads the shared scripts from `/admin/`. The custom domains are the only
hostnames: `workers_dev` and `preview_urls` are off. Check in a private window that the page
redirects to the Google login, and that a non-admin gets 403 at `/admin/`.
