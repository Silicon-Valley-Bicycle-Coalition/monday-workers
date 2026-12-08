# Email signature: admin editing (#317, part 2)

Part 1 (PR #319, merged 2026-12-08) shipped the staff page as a static-assets Worker with the
campaign in a committed `campaign.json`. Issue #317 was then extended with "Ask: admin editing";
this is that part. Part 1's design: `2026-12-08-email-signature-builder-design.md`.

## Intent

An admin changes what every signature shares — above all the campaign banner — from the same app,
without a code change or a deploy. Staff then see that the template changed and copy again.

**Done when** (from the issue):
- An admin uploads a new banner, fills in its link, alt text and call to action, previews it, and
  publishes it; staff then see the change notice and copy the new signature. A non-admin can't
  reach the admin routes or the upload endpoint (tested).
- An admin can restore the previous version, and banners from earlier versions still load.
- A staff member gets the same HTML from the page as `build-email-signature.mjs` produces for the
  same details and template (tested).

- **Goals:** admin edits content (campaign, banner, shared lines, logo), never layout; draft,
  preview, publish; full history with restore; admins checked by the Worker against Access.
- **Non-goals:** editing the HTML structure or styles; per-person templates; Zoom number lookup;
  deleting images; any Monday or Google API access.
- **Anti-goals:** an admin list in the public repo; a published template that breaks in Gmail
  (over 10,000 characters, missing alt text, non-https links); overwriting or deleting an image
  that mail already sent points at; sandbox uploads reaching `images.bikesiliconvalley.org`;
  email addresses in `console.*` calls.

## Approaches

- **Who is an admin — A. a second Access application on the admin paths (picked by David,
  2026-12-08).** Its policy names the admins or a Google group, changed in the Zero Trust dashboard
  with no deploy, and nothing lands in the public repo. The Worker requires that application's
  `aud` on every admin route, so a missing or misconfigured Access app serves nothing.
  B (a Worker secret listing addresses) needs a `wrangler secret put` per change; C (repo config,
  as the issue first suggested) publishes staff addresses.
- **Storage — D1 for versions, the draft and image records; R2 for image bytes** (the issue's
  suggestion). KV was the alternative for the draft, but one D1 keeps publish and draft in one
  transaction-friendly place and history is a plain query.
- **Where uploads go — the shared `svbc-email-images` bucket (picked by David, 2026-12-08)**, on
  the same `images.bikesiliconvalley.org` address as today. R2 bindings can't be limited to a
  prefix, and the bucket also holds the stewardship photos and the BIMI logo, so the code is the
  guard: it only writes new `email/signature-banner-*` and `email/signature-logo-*` keys, with
  `onlyIf: { etagDoesNotMatch: '*' }` so an existing object is never replaced (tested), and never
  deletes. A dedicated bucket on its own host was the alternative: isolation for a second public
  image host to run.
- **Hosting — the same Worker** (the issue: "in the same app"), now with a script in front of its
  assets, the shape `member-map` already has (`run_worker_first`, Access JWT checked in the Worker,
  D1, R2, a sandbox environment).

## Design

### Worker

`email-signature/` stays `svbc-email-signature` on `signature.bikesiliconvalley.org`; it gains
`main: src/index.ts` (Hono, `jose`), `assets` with `binding: ASSETS` and `run_worker_first: true`,
D1 `DB`, R2 `IMAGES` (production `svbc-email-images`), a `REQUEST_RATE_LIMITER`, and
`observability`. Package becomes `vitest` + `@cloudflare/vitest-plugin` + `typecheck`, as
`member-map`'s; the existing `node --test` page tests keep running beside vitest.

`env.sandbox`: `svbc-email-signature-sandbox` on `signature.sandbox.bikesiliconvalley.org`, its own
D1 `svbc-email-signature-sandbox`, R2 `svbc-email-images-sandbox` (new, not public), its own rate
limiter namespace, `vars.ENVIRONMENT = "sandbox"`. `config/svbc.json` and `config/sandbox.json`
chosen by `src/environment.ts` (copied from `member-map`), with a `config/split.test.ts` that fails
if the two share a D1, bucket, hostname or image base URL.

### Access

Two Access applications, each covering both hostnames (as `status-page`'s one app does):
- **SVBC Email Signature** (staff): the whole hostname, Allow emails ending in
  `@bikesiliconvalley.org`.
- **SVBC Email Signature Admin**: paths `/admin` and `/api/admin` on both hostnames, Allow the
  named admins (or a Google group). Access gives the more specific path precedence, so these
  requests carry the admin application's token.

Config `access`: `{ teamDomain, staffAud, adminAud, allowedEmailDomain }`. Every request is
verified (`verifyAccess`, copied from `status-page`: RS256, issuer, `exp` required, email domain).
Paths under `/admin` or `/api/admin` require `aud === adminAud`; every other path requires
`staffAud`. Anything else is 403 with no identity logged. An empty `aud` in config matches
nothing, so before the Access apps exist the Worker serves nothing. `ACCESS_DEV_BYPASS=1` in
`.dev.vars` on localhost only, as in `status-page`, acting as an admin.

**The admin page never requests a staff path, and the staff page never an admin one** (my call,
from the builder check). Both Access apps sit on one hostname, so a token for one app may not be
accepted on the other's paths, and a module import or `fetch` can't follow an Access redirect. So
the Worker serves the shared files under `/admin/` too (`/admin/signature.mjs` is the same asset
as `/signature.mjs`, mapped in the Worker, not copied), and the admin page reads the template
through `/api/admin/state`, never `/api/template`. Going from one page to the other is a
top-level navigation, which Access can redirect through if it needs to.

The email-domain check applies to admin routes too: an admin is a staff account (my call).

Writes (`PUT`, `POST`) also require an `Origin` header equal to the request's own origin and a
JSON or image `Content-Type`, so a cross-site form can't post with the admin's Access cookie. The
dev bypass doesn't skip it; tests send an `Origin` (my call).

### The template

The renderer takes a template object instead of constants, so the org lines become editable:

```
{
  orgName: string,                                   // "Silicon Valley Bicycle Coalition"
  website: { label: string, url: https },            // bikesiliconvalley.org
  socials: [{ label: string, url: https }] (0-3),    // "Instagram @bikesiliconvalley"
  logo: { url: https, width, height, alt },          // display size; alt required
  campaign: { enabled: boolean, url, bannerUrl, bannerWidth, bannerHeight, bannerAlt, cta,
              endsOn: "YYYY-MM-DD" | null }
}
```

- `signature.mjs`: `renderSignatures(details, template, { today })`; `validateTemplate(t)`
  (replaces `validateCampaign`, same message style); `campaignActive(template, today)` (enabled and
  not past `endsOn`, compared as Pacific dates). The full signature's layout and inline styles stay
  in code; the reply line uses `orgName` and `website`.
- `LONGEST_DETAILS`: the longest details the form accepts. `validateDetails` gains length limits
  (name 60, pronouns 20, title 100, email 100, meetingUrl 300; the form gets matching `maxlength`),
  so "fits Gmail at the longest details" is a real guarantee. This also fixes part 1's deferred
  minor where an over-long title left a stale preview.
- `email-signature/config/template.default.json` replaces `public/campaign.json`: today's values
  (org lines, logo 158×69, the year-end banner, `endsOn: null`). It seeds version 1 and is the
  CLI's default.

### Storage (D1, `migrations/0001_template.sql`)

- `template_versions(version INTEGER PRIMARY KEY, template TEXT, published_by TEXT,
  published_at TEXT, restored_from INTEGER NULL)` — append-only.
- `template_draft(id INTEGER PRIMARY KEY CHECK (id = 1), template TEXT, base_version INTEGER,
  updated_by TEXT, updated_at TEXT)` — one shared draft.
- `template_draft` also holds `revision INTEGER`, bumped on every save. `PUT /api/admin/draft`
  sends the revision it loaded; a mismatch is 409 "Another admin saved the draft at <time>.
  Reload to see it." (my call: no silent last-write-wins).
- `images(key TEXT PRIMARY KEY, url TEXT UNIQUE, kind TEXT CHECK (kind IN ('banner','logo')),
  content_type TEXT, width INTEGER, height INTEGER, bytes INTEGER, uploaded_by TEXT,
  uploaded_at TEXT)` — every image a template may use, with its pixel size for the pickers.

The migration seeds version 1 from `template.default.json` (`published_by = 'seed'`) and image rows
for the two images already hosted in `svbc-email-images`, under their existing names:
`email/signature-logo-28ad5fb8d8d72247.png` (316×138) and
`email/signature-donate-eoy-2026-4b569359358487ba.png` (812×533), with their
`images.bikesiliconvalley.org` URLs. The sandbox gets the same seed: it may *show* the public
production images, it just never uploads there.

**Images are an allow-list** (my call, from the builder check). Save and publish refuse a template
whose `logo.url` or `campaign.bannerUrl` isn't the `url` of an `images` row, or whose display
size differs from that row's. An upload's row gets `config.imageBaseUrl + key`, so a sandbox
template can only point at a sandbox upload or a seeded image. A test checks the seed equals
`template.default.json`. `published_by`/`uploaded_by` are the Access email: stored, never logged.

### Routes

Staff (`staffAud`):
- `GET /api/template` → `{ version, publishedAt, template, revision, changedOn }`, `no-store`.
  `revision` is `"<version>"`, or `"<version>-ended"` once the campaign's `endsOn` has passed;
  `changedOn` is `publishedAt`'s date or the day after `endsOn`. No `published_by`.
- `GET /images/<key>` — sandbox only (`config.serveImages`): streams the object from the sandbox
  bucket, `immutable`. Production images stay on `images.bikesiliconvalley.org`.
- Static assets: `/`, `/app.mjs`, `/page.mjs`, `/signature.mjs`, styles, fonts.

Admin (`adminAud`):
- `GET /admin/` — the admin page (assets under `public/admin/`).
- `GET /api/admin/state` → draft (or the published template if none), its `baseVersion`, the
  current version, and history rows (version, published at, published by, restored from).
- `GET /api/admin/versions/:n` → that version's template.
- `PUT /api/admin/draft` `{ template, baseVersion }` → saves; returns `validateTemplate` problems
  (a draft may be invalid).
- `POST /api/admin/publish` `{ baseVersion }` → 409 if another version was published since
  `baseVersion`; 422 with the problems if the draft fails `validateTemplate` or the 10,000-character
  check at `LONGEST_DETAILS`; else inserts version n+1 and deletes the draft.
- `POST /api/admin/restore` `{ version, baseVersion }` → publishes a copy of that version as n+1
  with `restored_from`, same checks.
- `GET /api/admin/images` → image rows (newest first) with URLs and display sizes.
- `POST /api/admin/images?kind=banner|logo` (raw body, `Content-Type: image/png` or
  `image/jpeg`) → 413 over 1 MB; 415 for another type or bytes that aren't a PNG/JPEG; reads the
  pixel size from the PNG IHDR or JPEG SOF header (no library); 422 unless wider than tall;
  key `email/signature-<kind>-<first 16 hex of SHA-256>.<png|jpg>`; if the key exists, returns
  the existing record (never overwrites; R2 `put` with `onlyIf: { etagDoesNotMatch: '*' }`);
  `cacheControl: public, max-age=31536000, immutable`. Display size: half the pixel size, scaled
  down to at most 300 px wide, rounded.

### Pages

- **Staff page:** fetches `/api/template` instead of `campaign.json`. On a successful **Copy** of
  the new-email signature it stores `{ revision }` in `localStorage`
  (`svbc-signature-copied`). On load, if a stored revision differs from the current one: "The
  signature template changed on <changedOn, e.g. December 8, 2026>. Copy your new-email signature
  again and paste it over the old one in Gmail." First-time visitors see no notice.
- **Admin page** (`/admin/`): a form for the template's content (campaign on/off, link, banner
  picker plus upload, alt text, call to action, end date; org name, website, up to three social
  links; logo picker plus upload, logo alt text); **Save draft**; a live preview of the draft with
  sample details (both signatures and the dark-background check) through `signature.mjs`; the
  problems list; **Publish** (disabled while there are problems); the history table with **View**
  and **Restore**. Same design system as the staff page.

### CLI

`build-email-signature.mjs` reads `email-signature/config/template.default.json` by default and
takes `--template <file>` (the admin page's **Download JSON** of any version). It can't fetch the
live template: that would need an Access service token. Parity tests: the staff page logic and the
CLI render identically for the same details and template, and the committed example still matches.

### Sandbox and CI

- `.github/workers.json` entry gains `"sandbox": {}`; `sync-watchdog/config/svbc.json` gets
  `signature.sandbox.bikesiliconvalley.org` in `pending`.
- `scripts/check-rate-limit-namespaces.mjs` needs two new unique ids (next free: 2109, 2110).
- `deploy-production` holds the deploy while the production D1 has unapplied migrations
  (`ci-pending-migrations.mjs`), so the migration must be applied before merging.

### Rollout state (2026-12-08)

Part 1 is merged but not live: its first production deploy failed because the deploy token
didn't list the Worker. Whether or not that's fixed before this merges, this PR's deploy replaces
the static Worker with the scripted one on the same name and hostname.

### Manual steps (PR opener and README)

Before merging: a placeholder Worker `svbc-email-signature-sandbox` added to the sandbox deploy
token (and `svbc-email-signature` on the production token, if part 1 isn't live yet); create both
D1 databases and put their ids in `wrangler.jsonc`; create the `svbc-email-images-sandbox` bucket;
apply the migration to both D1s; create the two Access applications and put their `aud` values in
both configs. After the first deploys: move both hostnames from `pending` to `customDomains`.

### Docs

Runbook ("Change the campaign" becomes the admin page; the R2 upload command stays as the
fallback), Worker README and manual chapter (now with D1, R2, Access apps, routes, failure modes),
manual chapter 6 (sandbox roster), status table, CLAUDE.md line.

## Left to the builder

Admin page layout and copy within the design system; the sample details for the admin preview;
error copy for upload rejections; how the history table paginates (it won't need to for years).
