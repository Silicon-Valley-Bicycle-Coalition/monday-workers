# Email signature builder for staff (#317)

## Intent

Any staff member makes their own Gmail signatures from a web page: fill in a form, see both
signatures, click **Copy**, paste into Gmail. Today it takes either the Box Google Doc (whose
pasted images break when a copy of the Doc goes away) or `scripts/build-email-signature.mjs`,
which only the IT volunteer runs.

**Done when** a staff member who has never used the CLI can open the page, fill it in, copy both
signatures into Gmail, and get the HTML the CLI produces for the same details. A test checks that.

- **Goals:** a form with the CLI's checks; a live preview of the full and reply signatures plus the
  dark-background logo check; a Copy button per signature that puts `text/html` on the clipboard;
  the campaign comes from one config file; short Gmail steps on the page.
- **Non-goals:** Zoom number lookup (later, `zoom-phone-sync`); signatures for shared addresses
  beyond what a person types; changing the signature's look.
- **Anti-goals:** storing anyone's details anywhere but their own browser; any Monday or Google
  access; a second renderer that can drift from the CLI's; Google Fonts.

## Approaches

- **A. New static-assets Worker, staff-only behind Cloudflare Access (picked).** No server code,
  out of `mailchimp-sync`'s deploy path, same Access setup as `svbc-bike-lanes` and `member-map`.
  Costs a hostname, an Access application and a line on the production deploy token.
- B. A route on `mailchimp-sync` (`email.bikesiliconvalley.org/signature`): no new Worker, but each
  signature change is a deploy of a live sync Worker, and staff-only needs a path-scoped Access rule.
- C. Like A but public: simplest, but anyone could make an SVBC-branded signature.

David picked A on 2026-12-08.

## Design

**New directory `email-signature/`**, a static-assets-only Worker named `svbc-email-signature` (directory `email-signature/`) at
`signature.bikesiliconvalley.org` (custom domain), `workers_dev: false`, `preview_urls: false`,
`not_found_handling: "none"`, modelled on `svbc-bike-lanes/wrangler.jsonc`. No build step: the
assets directory `public/` is committed and served as is, so the standard deploy job (which
installs with `--ignore-scripts` and runs only `wrangler deploy`) works unchanged.

```
email-signature/
  wrangler.jsonc, package.json (wrangler only), pnpm-lock.yaml, pnpm-workspace.yaml, README.md
  public/
    index.html        form, previews, Copy buttons, Gmail steps
    signature.mjs     THE renderer: validateDetails, renderSignatures, escapeHtml, constants
    campaign.json     { "campaign": { url, bannerUrl, bannerWidth, bannerHeight, bannerAlt, cta } | null }
    page.mjs          form ⇄ details, preview, clipboard, localStorage
    style.css, fonts/ (Nunito Sans woff2 + OFL)
  test/*.test.mjs     node --test
```

**One renderer.** `email-signature/public/signature.mjs` holds the browser-safe code now in
`scripts/build-email-signature.mjs` (no `node:` imports). The CLI imports it from there and keeps
`renderPreview`, `writeSignatures` and argument handling. One file, served as is and imported by
Node, so there is no copy to keep byte-identical. `scripts/build-email-signature.test.mjs` keeps
covering it.

**Campaign from config.** `public/campaign.json` is the single place a campaign changes; the page
fetches it, the CLI reads it. `null` means no banner. A person's details no longer carry
`campaign`: the CLI refuses one, with a message pointing at `campaign.json`, so a stale per-person
banner can't linger. `example.json` drops its `campaign`; the committed example HTML still shows
the current banner because it comes from `campaign.json`. Campaign checks (https, banner size)
move to their own `validateCampaign()`, run by the CLI and by a test on the committed file.

**Validation.** `validateDetails()` returns `{ field, message }` objects; the CLI prints `message`
exactly as today, the page shows each one under its field, in words for a person filling a form
(a small map from field to label in `page.mjs`). Copy buttons stay disabled while anything is wrong.

**Page.** Fields: name, pronouns, title, email, phone, ext, meeting link. Live preview of the full
signature, the reply one, and the full one on a dark panel. **Copy** writes a `ClipboardItem` with
`text/html` (the signature) and `text/plain` (a text version), then says "Copied"; if the
Clipboard API is missing, it says to use Chrome or Safari. Then the runbook's Gmail steps, short:
create both, set the defaults per sending address, Save Changes, send a test. Details are saved in
`localStorage` so the next visit (a campaign change) is one click per signature; a **Forget my
details** button clears them. Design system colours and type (`docs/design-system/tokens.json`),
Nunito Sans self-hosted: `scripts/build-font-modules.mjs` gains a target that writes plain woff2
files (latin subset) into `public/fonts/` instead of a TypeScript module.

**Tests (`node --test`).** Parity: for `example.json` and a minimal person, `page.mjs`'s
form-to-details function fed form values, rendered with `campaign.json`, equals the CLI's
`renderSignatures()` output, and the committed `docs/email-branding/signature/*.html` match.
Also `campaign.json` passes `validateCampaign()`, and the page references only same-origin assets
plus `images.bikesiliconvalley.org`.

**CI and deploy.** `.github/workers.json` gets `{ "dir": "email-signature", "extraPaths":
["scripts/build-email-signature.mjs", "scripts/build-email-signature.test.mjs"], "production": {} }`,
so the test matrix runs it and `main` deploys it; no sandbox environment (it has no outbound data
and nothing to isolate, like `svbc-bike-lanes`). `.github/CODEOWNERS` already covers Wrangler and
package files.

**Manual steps for David (in the PR opener and the Worker README):**
1. Add `email-signature` to the `github-production-deploy` token's Individual Workers Editor list
   (`docs/manual/06-ci-and-deploy.md`), or the first production deploy fails.
2. Before or right after the first deploy: an Access application **SVBC Email Signature** on
   `signature.bikesiliconvalley.org`, same settings as SVBC Bike Lanes (Google Workspace, instant
   auth, Allow emails ending in `@bikesiliconvalley.org`). Until it exists the page is public.

**Docs.** Runbook becomes page-first (CLI as the fallback); "Change the campaign" becomes: upload
the banner, edit `campaign.json`, merge, tell staff to re-copy the full signature. Root README
status table, CLAUDE.md script list, manual 07 table and design-system signature line updated.

## Left to the builder

Exact copy on the page, layout details within the design system, and the text/plain fallback's
wording.
