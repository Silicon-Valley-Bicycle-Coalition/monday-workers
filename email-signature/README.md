# email-signature

A staff page at <https://signature.bikesiliconvalley.org> where SVBC staff make their Gmail
signatures: fill in a short form, see the full signature (logo, contact lines, the current
campaign banner) and the text-only reply one, and copy each into Gmail with one click.

It is a [static-assets-only Worker](https://developers.cloudflare.com/workers/static-assets/)
named `svbc-email-signature`: no script, no secrets, no build step. Cloudflare serves `public/`
as committed. Nothing leaves the browser except requests for the page's own files and the
signature images; a person's details are kept only in their own browser's `localStorage`.

## Files

| File | What it is |
|------|------------|
| `public/signature.mjs` | The renderer: `validateDetails`, `validateCampaign`, `renderSignatures`. `scripts/build-email-signature.mjs` imports it too, so the page and the CLI produce the same HTML. Plain ES module, no `node:` imports. |
| `public/campaign.json` | The current campaign: `{ "campaign": { url, bannerUrl, bannerWidth, bannerHeight, bannerAlt, cta } }`, or `{ "campaign": null }` for no banner. The one place a campaign changes. |
| `public/page.mjs` | The page's logic, tested in Node: the form's fields, form values to details, a message per field, the plain-text copy, reading saved details. |
| `public/app.mjs` | Wires `page.mjs` to the DOM: previews, Copy, `localStorage`. |
| `public/index.html`, `style.css` | The page, in the design system's colours and type (`docs/design-system/`). |
| `public/fonts/` | Nunito Sans (latin and latin-ext, variable) and its licence, written by `scripts/build-font-modules.mjs`. Never Google Fonts. |
| `test/` | `node --test`: CLI parity, form logic, and that the page loads only its own files and the hosted images. |

## Develop

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run dev        # wrangler dev, serves public/ at http://localhost:8787
```

The Copy button needs clipboard access. Embedded browsers and some settings refuse it; the page
then copies the selected preview instead (or leaves it selected for ⌘C or Ctrl+C).

## Change the campaign

Upload the banner (runbook: `docs/runbooks/email-signature.md`, "Change the campaign"), edit
`public/campaign.json`, rebuild the committed example with
`node scripts/build-email-signature.mjs docs/email-branding/signature/example.json`, and open a
PR. Merging deploys it; staff then re-copy their full signature.

## Deploy

`deploy-production` in `.github/workflows/workers.yml` deploys it on merges that touch it (its
`production` entry in `.github/workers.json`). The `production` environment's token must list
`svbc-email-signature` (docs/manual/06-ci-and-deploy.md, "The production deploy token"). The
token's Workers list only offers Workers that exist, so before the first merge a placeholder of
that name was created in the dashboard (Workers & Pages › Create › Hello World) and added to the
token; the first deploy replaced it. By hand:
`pnpm run deploy`. There is no sandbox environment: the page sends nothing anywhere, so there is
nothing to isolate.

`sync-watchdog` alerts on any Custom Domain it doesn't expect. `signature.bikesiliconvalley.org`
is in its `domains.pending` until the first deploy; then move it to `domains.customDomains` in
`sync-watchdog/config/svbc.json`.

## Access (staff-only)

The page sits behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/policies/access/),
with the Zero Trust organization and Google Workspace identity provider SVBC's other staff tools
already use (see `svbc-bike-lanes/README.md`, "Access", to recreate them on a fork).

| Piece | Setting |
|-------|---------|
| Access application | **SVBC Email Signature** (self-hosted) |
| Hostnames covered | `signature.bikesiliconvalley.org` |
| Login methods | Google Workspace only, instant auth |
| Session duration | 24 hours |
| Policy | **Allow**, Include: Emails ending in `@bikesiliconvalley.org` |

The custom domain is the only hostname: `workers_dev` and `preview_urls` are off. Create the
application before or right after the first deploy; until it exists the page is public. Check in a
private window that the page redirects to the Google login.
