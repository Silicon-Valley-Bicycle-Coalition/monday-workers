# Email signature admin editing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admins edit, preview, publish and restore the shared signature template (campaign, banner, org lines, logo) from `/admin/` on the `email-signature` Worker; staff pick it up with a change notice.

**Architecture:** `email-signature` becomes a Hono Worker in front of its static assets (`run_worker_first`), like `member-map`: Access JWT checked on every request (staff app vs admin app by path), D1 for template versions, the draft and image records, R2 (`svbc-email-images`) for uploads. `public/signature.mjs` stays the one renderer, now taking a template object; the CLI, staff page and admin preview all use it.

**Tech Stack:** Hono, jose, D1, R2, vitest (Node; D1 via a `node:sqlite` adapter, R2 via an in-memory fake), `node --test` for `public/` logic, plain ES modules in the browser.

**Spec:** `docs/superpowers/specs/2026-12-08-email-signature-admin-design.md` (part 1: `2026-12-08-email-signature-builder-design.md`)

## Global Constraints

- Worker names: `svbc-email-signature` (`signature.bikesiliconvalley.org`), `svbc-email-signature-sandbox` (`signature.sandbox.bikesiliconvalley.org`); `workers_dev: false`, `preview_urls: false` top level and in `env.sandbox`.
- R2: production `svbc-email-images` (shared: only ever `put` new `email/signature-banner-*` / `email/signature-logo-*` keys with `onlyIf: { etagDoesNotMatch: '*' }`; never `delete`); sandbox `svbc-email-images-sandbox`.
- D1: `svbc-email-signature`, `svbc-email-signature-sandbox`, `migrations_dir: "migrations"`. Database ids are placeholders (`"00000000-0000-0000-0000-000000000000"`) until the operator creates them; the split test allows that placeholder.
- Rate limiter namespace ids: production `2109`, sandbox `2110`; `{ limit: 120, period: 60 }`.
- Access config: `{ teamDomain, staffAud, adminAud, allowedEmailDomain }`; empty `aud` matches nothing. Admin paths: `/admin`, `/admin/*`, `/api/admin/*`.
- No email address in any `console.*` call (`check-log-safety.mjs`). Errors log `err.name` only.
- `public/` files stay plain ES modules with no `node:` imports.
- Upload: `image/png` or `image/jpeg`, ≤ 1,048,576 bytes, width > height; display = half the pixels, then scaled to ≤ 300 px wide, rounded.
- Detail length limits: name 60, pronouns 20, title 100, email 100, meetingUrl 300 (form `maxlength` matches).
- Copy text from the spec verbatim: notice "The signature template changed on <Month D, YYYY>. Copy your new-email signature again and paste it over the old one in Gmail."; draft conflict "Another admin saved the draft at <time>. Reload to see it."

## Review Focus

- A JWT for the staff app presented on an admin path (and vice versa) must be 403; test in Task 2.
- A campaign whose `endsOn` is today (Pacific) is still active; tomorrow it isn't, and `revision` gains `-ended`; test in Task 3.
- Uploading the same bytes twice returns the existing record and never calls `put` without `onlyIf`; a PNG whose header lies about its type (JPEG bytes with `image/png`) is 415; test in Task 4.
- A template pointing its banner at an https URL not in `images`, or at the right URL with a different display size, fails save and publish; test in Task 4.
- Two admins: the second save with a stale `revision` is 409 and the first save is kept; a publish whose `baseVersion` is stale is 409; test in Task 3.

---

### Task 1: The renderer takes a template

**Files:**
- Modify: `email-signature/public/signature.mjs`, `public/page.mjs`, `public/app.mjs` (interim: `fetch('template.json')` until Task 5 switches it to the API), `scripts/build-email-signature.mjs`, both test files, `docs/email-branding/signature/*.html` (regenerated, must be byte-identical)
- Create: `email-signature/config/template.default.json`, and an interim `public/template.json` (a test asserts it deep-equals the default; Task 5 deletes it); delete `public/campaign.json`

**Interfaces (produces):**
- `signature.mjs`: `validateDetails(d) -> {field,message}[]` (+ length limits: `"name" must be at most 60 characters`, etc.), `LIMITS = { name: 60, pronouns: 20, title: 100, email: 100, meetingUrl: 300 }`, `LONGEST_DETAILS` (each field at its limit, phone `408-287-7259`, ext `999999`, meetingUrl `https://` + padding), `validateTemplate(t) -> string[]` (messages `"template.<path>" ...` in the old style, e.g. `"template.campaign.bannerUrl" must be an https URL`, `"template.socials" allows at most 3 links`, `"template.logo.alt" is required`), `campaignActive(template, today: 'YYYY-MM-DD') -> boolean`, `pacificDate(date: Date) -> 'YYYY-MM-DD'` (Intl, `America/Los_Angeles`), `renderSignatures(details, template, { today }) -> { full, reply }` (throws on problems; also throws when either signature > 10,000), `fitsGmail(template, today) -> string[]` (renders `LONGEST_DETAILS`, returns the 10,000-character messages).
- Template shape exactly as the spec's "The template" block; `campaign.enabled` boolean, `endsOn` `'YYYY-MM-DD' | null`.
- CLI: `readTemplate(path = DEFAULT_TEMPLATE_PATH)`, `--template <file>`; `writeSignatures(details, outDir, template)`.

- [ ] **Step 1: Tests first.** In `scripts/build-email-signature.test.mjs`: replace `campaign`/`BANNER` with `template` (from `template.default.json`) and a fixed `TEMPLATE` fixture; keep every existing assertion (committed example byte-identical, tel link, alt on every image, reply has no image, escaping). Add: rendering with `TEMPLATE` whose `orgName` is `'Test Org'` puts `Test Org` in both signatures and no `Silicon Valley Bicycle Coalition`; `socials: []` renders the website link only; `campaignActive` true with `endsOn` = today, false with yesterday, false with `enabled: false`; `renderSignatures(minimal, TEMPLATE, { today: '2099-01-01' })` has no banner when `endsOn: '2026-12-31'`; `validateDetails({ ...minimal, title: 'x'.repeat(101) })` gives `{ field: 'title', message: '"title" must be at most 100 characters' }`; `fitsGmail(template, today)` is `[]`; a template with 4 socials, an `http:` logo url, and empty `logo.alt` lists those three messages; `--template` path parses (`readTemplate(tmpFile)`). In `email-signature/test/page.test.mjs`: parity now passes `template` through both; form `maxlength` values equal `LIMITS`.
- [ ] **Step 2:** `node --test scripts/build-email-signature.test.mjs` and `cd email-signature && node --test test/` — FAIL.
- [ ] **Step 3:** Implement; `FIELDS` gains `maxlength` from `LIMITS`.
- [ ] **Step 4:** `node scripts/build-email-signature.mjs docs/email-branding/signature/example.json`; `git diff --exit-code docs/email-branding/signature/` — no change. Both test runs PASS; `node --test "scripts/*.test.mjs" "scripts/lib/*.test.mjs"` PASS.
- [ ] **Step 5:** Commit `email-signature: the renderer takes a template object`.

### Task 2: Worker shell, config and the Access gate

**Files:**
- Create: `email-signature/src/{index.ts,access.ts,environment.ts,config.ts,rateLimit.ts}`, `src/access.test.ts`, `src/index.test.ts`, `config/{svbc.json,sandbox.json,split.test.ts}`, `vitest.config.ts`, `tsconfig.json`, `test/jsonc.ts` (copy `member-map/test/jsonc.ts`)
- Modify: `email-signature/wrangler.jsonc`, `package.json` (deps `hono`, `jose`; dev `vitest`, `@cloudflare/vitest-plugin`, `@cloudflare/workers-types`, `typescript` — versions as `member-map`; scripts `test: "vitest run && node --test test/"`, `typecheck`, `dev`, `dev:sandbox`, `deploy`, `deploy:sandbox`), `pnpm-lock.yaml`

**Interfaces:**
- Produces: `createApp(deps: AppDeps): Hono<{ Bindings: Env }>` and default export `{ fetch }`; `Env { DB: D1Database; IMAGES: R2Bucket; ASSETS: Fetcher; REQUEST_RATE_LIMITER: RateLimit; ENVIRONMENT?: string; ACCESS_DEV_BYPASS?: string }`; `AppDeps { keys?: JWTVerifyGetKey; accessOverride?: SignatureConfig['access']; now?: () => Date }`; `SignatureConfig { access: { teamDomain, staffAud, adminAud, allowedEmailDomain }, imageBaseUrl: string, serveImages: boolean }`; `isAdminPath(pathname) -> boolean`; context variable `identity: { email: string, admin: boolean }` set by the gate.
- `access.ts`: copy of `status-page/src/access.ts` with `verifyAccess(request, { teamDomain, aud, allowedEmailDomain }, keys)` unchanged in signature (called with `staffAud` or `adminAud`).
- Asset mapping: `GET /admin/<file>` where `<file>` is one of `signature.mjs`, `page.mjs`, `style.css`, `fonts/*` → `ASSETS.fetch` of `/<file>`; `/admin/` and `/admin/admin.mjs` etc. → `ASSETS` as is.
- Config: `imageBaseUrl` production `https://images.bikesiliconvalley.org/`, sandbox `https://signature.sandbox.bikesiliconvalley.org/images/`; `serveImages` false / true; auds `""` until the Access apps exist.

- [ ] **Step 1: Tests first** (`src/index.test.ts`, with a fake `ASSETS` returning the path it was asked for, keys from `generateKeyPair`): no token → 403 on `/`, `/admin/`, `/api/admin/state`, `POST /api/admin/images`; staff-aud token → 200 on `/` and `/signature.mjs`, 403 on all three admin paths; admin-aud token → 200 on `/admin/` and `/admin/signature.mjs` (ASSETS asked for `/signature.mjs`), 403 on `/` (admin token on a staff path); both auds `""` → 403 for any token; non-staff email with admin aud → 403; `POST /api/admin/draft` with admin token and no `Origin` or a foreign `Origin` → 403; rate limiter `success: false` → 429 before any Access work; dev bypass honoured only for `http://localhost` with `ACCESS_DEV_BYPASS: '1'` and acts as admin. `config/split.test.ts`: both configs validate; sandbox and production differ in D1 name, bucket, route pattern, `imageBaseUrl`, rate-limit namespace; neither env sets `workers_dev`/`preview_urls` true; `assets.run_worker_first` true in both. `src/access.test.ts`: copy `member-map`'s cases.
- [ ] **Step 2:** `pnpm install && pnpm test` — FAIL.
- [ ] **Step 3:** Implement. `wrangler.jsonc`: `main`, `assets: { directory: "./public", binding: "ASSETS", run_worker_first: true, not_found_handling: "none" }`, D1, R2, ratelimits, `observability`, `upload_source_maps`, and `env.sandbox` per Global Constraints. Security headers on every response: CSP `default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https://images.bikesiliconvalley.org; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`, `X-Content-Type-Options: nosniff`.
- [ ] **Step 4:** `pnpm test` and `pnpm run typecheck` — PASS; `node scripts/check-wrangler-configs.mjs`, `check-preview-urls.mjs`, `check-rate-limit-namespaces.mjs` — PASS.
- [ ] **Step 5:** Commit `email-signature: a Worker in front of the page, with the staff and admin Access gate`.

### Task 3: Template storage, publish and history

**Files:**
- Create: `email-signature/migrations/0001_template.sql`, `src/store.ts`, `src/store.test.ts`, `src/routes/template.ts`, `test/d1.ts` (a `D1Database`-shaped adapter over `node:sqlite` `DatabaseSync` that applies `migrations/*.sql`: `prepare().bind().first()/all()/run()`, `batch()`)
- Modify: `src/index.ts`, `src/index.test.ts`

**Interfaces:**
- Consumes: `validateTemplate`, `fitsGmail`, `campaignActive`, `pacificDate` (Task 1); gate and `identity` (Task 2).
- Produces (`store.ts`): `TemplateStore` with `current(): Promise<{ version, template, publishedAt } >`, `history(): Promise<{ version, publishedAt, publishedBy, restoredFrom }[]>` (newest first), `version(n)`, `draft(): Promise<{ template, baseVersion, revision, updatedAt } | null>`, `saveDraft(template, { baseVersion, revision, by, at }) -> { ok: true, revision } | { ok: false, conflict: { updatedAt } }`, `publish(template, { baseVersion, by, at, restoredFrom? }) -> { ok: true, version } | { ok: false, conflict: { version } }` (one `batch`: insert version, delete draft). `revisionOf(current, today) -> string`, `changedOn(current, today) -> 'YYYY-MM-DD'`.
- Routes per the spec's "Routes" list, JSON bodies; `GET /api/template` body `{ version, publishedAt, template, revision, changedOn }`.
- Migration seeds version 1 = `config/template.default.json` (`published_by 'seed'`, `published_at '2026-12-08T00:00:00Z'`) and the two `images` rows (logo 316×138 `image/png`, banner 812×533 `image/png`, `uploaded_by 'seed'`).

- [ ] **Step 1: Tests first.** `store.test.ts` over `test/d1.ts`: seed version 1's template deep-equals `template.default.json`; publish appends v2 and clears the draft; publish with stale `baseVersion` → conflict with the current version, nothing written; `saveDraft` with stale `revision` → conflict, first save kept; restore of v1 creates v3 with `restoredFrom: 1`; `revisionOf` is `'2'`, or `'2-ended'` when `today` > `endsOn`; `changedOn` is the day after `endsOn` once ended. `index.test.ts`: `GET /api/template` has no `publishedBy` key and `Cache-Control: no-store`; `PUT /api/admin/draft` returns problems for an invalid template but saves it; `POST /api/admin/publish` → 422 with problems (invalid, or a template whose campaign makes `fitsGmail` fail), 409 stale, 200 `{ version }`; `POST /api/admin/restore` → 200 and new version; `GET /api/admin/versions/99` → 404; `publishedBy` comes from the token email, never the body.
- [ ] **Step 2:** `pnpm test` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm test`, `pnpm run typecheck` — PASS; `pnpm exec wrangler d1 migrations apply svbc-email-signature --local` applies cleanly.
- [ ] **Step 5:** Commit `email-signature: template versions, draft, publish and restore in D1`.

### Task 4: Image uploads and the image allow-list

**Files:**
- Create: `email-signature/src/images.ts`, `src/images.test.ts`
- Modify: `src/store.ts` (images table: `images()`, `image(url)`, `addImage(row)`), `src/routes/template.ts` (allow-list in save and publish), `src/index.ts`, `src/index.test.ts`, `test/r2.ts` (in-memory `R2Bucket` fake honouring `onlyIf.etagDoesNotMatch: '*'`)

**Interfaces:**
- Produces: `imageSize(bytes: Uint8Array, contentType) -> { width, height } | null` (PNG: signature + IHDR at 16/20; JPEG: scan to SOF0/1/2 marker), `displaySize({ width, height }) -> { width, height }`, `imageKey(kind, sha256hex, contentType) -> 'email/signature-<kind>-<16 hex>.<png|jpg>'`, `templateImageProblems(template, lookup: (url) => ImageRow | null) -> string[]` (`"template.logo.url" must be an uploaded image`, `"template.logo" size must be 158 × 69, the image's display size`).
- Routes: `GET /api/admin/images` → rows newest first with `{ url, kind, width, height, display }`; `POST /api/admin/images?kind=banner|logo` → 201 new / 200 existing, 413, 415, 422 (`The image must be wider than tall.`), 400 bad `kind`; `GET /images/<key>` only when `serveImages` (sandbox), else 404.

- [ ] **Step 1: Tests first.** `images.test.ts`: `imageSize` on a real 2×1 PNG and a 2×1 baseline JPEG (bytes built in the test), `null` for garbage and for JPEG bytes declared `image/png`; `displaySize({812,533})` = `{300,197}`, `({316,138})` = `{158,69}`; `imageKey` shape. `index.test.ts`: upload → 201 with display size, R2 object has `cacheControl` `public, max-age=31536000, immutable` and `httpMetadata.contentType`; same bytes again → 200, same key, `put` not called a second time without `onlyIf`; 1,048,577 bytes → 413; `image/gif` → 415; taller than wide → 422; staff token → 403. Draft save and publish with `campaign.bannerUrl` = an unknown https URL → problem listed (save 200 with problems, publish 422); with the seeded banner URL but `bannerWidth: 201` → size problem. Sandbox `GET /images/email/...` streams the object; production returns 404.
- [ ] **Step 2:** `pnpm test` — FAIL.
- [ ] **Step 3:** Implement (SHA-256 via `crypto.subtle.digest`).
- [ ] **Step 4:** `pnpm test`, `pnpm run typecheck` — PASS.
- [ ] **Step 5:** Commit `email-signature: banner and logo uploads to R2, never overwriting`.

### Task 5: Staff page reads the live template and shows the change notice

**Files:**
- Modify: `email-signature/public/app.mjs`, `public/page.mjs`, `public/index.html`, `test/page.test.mjs`, `test/page-assets.test.mjs`

**Interfaces:**
- Produces (`page.mjs`): `COPIED_KEY = 'svbc-signature-copied'`, `changeNotice(storedRaw: string|null, current: { revision, changedOn }) -> string | null` (null for first visit, same revision, unreadable storage), `formatDate('YYYY-MM-DD') -> 'December 8, 2026'` (UTC-safe).
- `app.mjs` fetches `api/template` (relative), renders with `{ today: pacificDate(new Date()) }`, stores `{ revision }` after a successful Copy of `full`, shows the notice in a `role="status"` banner above the form.

- [ ] **Step 1: Tests first.** `changeNotice(null, …)` null; `changeNotice('{"revision":"1"}', { revision: '2', changedOn: '2026-12-08' })` equals the spec's sentence with "December 8, 2026"; same revision null; `'garbage'` null. `page-assets.test.mjs`: no file under `public/` references `campaign.json` or `template.json`, and `public/template.json` no longer exists; `index.html` has the notice element.
- [ ] **Step 2:** `node --test test/` — FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `pnpm test` — PASS. Browser (`wrangler dev` with `ACCESS_DEV_BYPASS=1` and a local D1 migrated): page renders from the API; after a copy, publishing a v2 via the API then reloading shows the notice.
- [ ] **Step 5:** Commit `email-signature: staff page reads the published template and says when it changed`.

### Task 6: The admin page

**Files:**
- Create: `email-signature/public/admin/index.html`, `public/admin/admin.mjs` (DOM), `public/admin/admin-logic.mjs` (pure), `public/admin/admin.css`, `test/admin.test.mjs`
- Modify: `test/page-assets.test.mjs` (cover `public/admin/`: loads only `/admin/…` paths, relative or absolute-under-admin, plus the image host)

**Interfaces:**
- Consumes: admin routes (Tasks 3–4), `renderSignatures`, `validateTemplate` via `/admin/signature.mjs`.
- Produces (`admin-logic.mjs`): `SAMPLE_DETAILS`, `templateFromForm(values, images) -> template` (banner/logo picked by URL; sizes from the image row's display size), `formFromTemplate(template) -> values`, `historyRows(history) -> { version, when, by, note }[]` (`note` "Restored from version N").

- [ ] **Step 1: Tests first** (`node --test`): `formFromTemplate(templateFromForm(v, images))` round-trips; picking the seeded banner sets `bannerWidth/Height` 300×197; empty social rows are dropped; `historyRows` note text; every module import in `public/admin/*.mjs` resolves under `/admin/`.
- [ ] **Step 2:** `node --test test/` — FAIL.
- [ ] **Step 3:** Implement the page: campaign section (enabled toggle, link, banner picker + upload, alt, call to action, end date), shared lines (org name, website label/url, up to 3 socials, logo picker + upload, logo alt), **Save draft** (shows the conflict message on 409), preview (sample details: full, reply, dark), problems list, **Publish** (disabled with problems), history with **View** / **Restore** / **Download JSON**.
- [ ] **Step 4:** `pnpm test` PASS. Browser (local, bypass on): upload a PNG banner, set link/alt/CTA, save, preview shows it, publish → v2; staff page shows the notice; restore v1 → v3, old banner still loads. No console errors.
- [ ] **Step 5:** Commit `email-signature: admin page to edit, preview, publish and restore the template`.

### Task 7: CI, watchdog and docs

**Files:**
- Modify: `.github/workers.json` (`email-signature` gains `"sandbox": {}`), `sync-watchdog/config/svbc.json` (`pending` gains `signature.sandbox.bikesiliconvalley.org` → `svbc-email-signature-sandbox`), `email-signature/README.md`, `docs/manual/workers/email-signature.md`, `docs/manual/06-ci-and-deploy.md` (deploy table row: sandbox automatic; sandbox token list), `docs/runbooks/email-signature.md` ("Change the campaign" → admin page; R2 command as fallback; admins = the Access app's policy), root `README.md` status row, `CLAUDE.md` script line, `.claude/launch.json` (dev entry uses `--env`-less dev with local D1)

- [ ] **Step 1:** Run `node --test "scripts/*.test.mjs" "scripts/lib/*.test.mjs"`, `node scripts/check-manual.mjs`, `check-wrangler-configs.mjs`, `check-preview-urls.mjs`, `check-rate-limit-namespaces.mjs`, `check-log-safety.mjs`; `cd sync-watchdog && pnpm test`; `cd email-signature && pnpm test && pnpm run typecheck && pnpm exec wrangler deploy --dry-run -c wrangler.jsonc && pnpm exec wrangler deploy --dry-run -c wrangler.jsonc --env sandbox` — all PASS.
- [ ] **Step 2:** Commit `email-signature: sandbox roster, watchdog domain and docs for admin editing`.
