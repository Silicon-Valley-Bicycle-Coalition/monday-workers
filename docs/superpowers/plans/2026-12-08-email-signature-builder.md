# Email signature builder Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A staff-only static page at `signature.bikesiliconvalley.org` where staff build and copy their Gmail signatures, rendered by the same module as `scripts/build-email-signature.mjs`.

**Architecture:** A static-assets-only Worker `email-signature/` serving a committed `public/`. `public/signature.mjs` is the one renderer (browser-safe ES module); the CLI imports it. `public/campaign.json` is the one campaign source. `public/page.mjs` holds pure form/preview helpers (tested in Node); `public/app.mjs` wires them to the DOM.

**Tech Stack:** Plain ES modules, HTML, CSS; `node --test`; Wrangler (assets only); pnpm.

**Spec:** `docs/superpowers/specs/2026-12-08-email-signature-builder-design.md`

## Global Constraints

- Worker name `email-signature`, custom domain `signature.bikesiliconvalley.org`, `workers_dev: false`, `preview_urls: false`, `assets.not_found_handling: "none"`, `account_id` `f323cb191edeb5d30acc4d289427a010`.
- No build step: `public/` is served as committed. No `node:` imports in anything under `public/`.
- Every file under `public/` that the page loads is same-origin, except images from `https://images.bikesiliconvalley.org/`. Never Google Fonts.
- Nothing stored except `localStorage` key `svbc-signature-details`; no network calls except `campaign.json` and images.
- The CLI prints the same validation message text as today for every existing check.
- Colours from `docs/design-system/tokens.json` (`svbc-ink` #303030, `svbc-gold` #FFC20E, `svbc-sand`, `svbc-grey-text` #7a7d82); font stack `'Nunito Sans', Avenir, system-ui, sans-serif`.
- pnpm only (`pnpm install --frozen-lockfile`); `packageManager` and `wrangler` pinned to the same versions as `svbc-bike-lanes/package.json` (`pnpm@12.25.1`, `wrangler 4.171.0`).

## Review Focus

- Details saved in `localStorage` from an older page version (missing keys, extra `campaign` key) must load without throwing and without the stale campaign; test in Task 2 (`loadSaved` ignores unknown keys).
- Pronouns, names and titles with `<`, `&`, quotes or non-Latin letters (e.g. "Nguyễn", "O'Brien") must render escaped and copy intact; test in Task 2 parity cases.
- `campaign.json` set to `{ "campaign": null }` must render with no banner on both page and CLI; test in Task 1.
- An ext typed with spaces or a leading "x"/"ext." should be refused with a clear message, not silently dropped; Task 2 test of `detailsFromForm` + messages.
- Empty optional fields (pronouns, ext, meeting link) must be omitted, not sent as `""` (which would fail `ext` digits and `meetingUrl` https); Task 2 test.

---

### Task 1: One renderer and one campaign file

**Files:**
- Create: `email-signature/public/signature.mjs`, `email-signature/public/campaign.json`
- Modify: `scripts/build-email-signature.mjs`, `scripts/build-email-signature.test.mjs`, `docs/email-branding/signature/example.json` (drop `campaign`), regenerate `docs/email-branding/signature/{full,reply,preview}.html`

**Interfaces:**
- Produces (from `signature.mjs`): `ORG_NAME`, `ORG_URL`, `INSTAGRAM_URL`, `LOGO_URL`, `GMAIL_SIGNATURE_LIMIT`, `escapeHtml(s)`, `validateDetails(d) -> Array<{ field: string, message: string }>` (field is one of `name|pronouns|title|email|phone|ext|meetingUrl|campaign`), `validateCampaign(c) -> string[]` (`c` may be `null`, returning `[]`), `renderSignatures(details, campaign|null) -> { full, reply }` (throws `Error` on any problem, same message format as today).
- `campaign.json` shape: `{ "campaign": { url, bannerUrl, bannerWidth, bannerHeight, bannerAlt, cta } | null }`, values copied from today's `example.json` campaign.
- CLI keeps `renderPreview`, `writeSignatures(details, outDir, campaign)` and re-exports the `signature.mjs` names; it reads `email-signature/public/campaign.json` by path relative to the script.

- [ ] **Step 1: Write failing tests** in `scripts/build-email-signature.test.mjs`:
  - `validateDetails` returns `{ field: 'ext', message: '"ext" must be digits' }` for `ext: 'x200'`; messages for every other check equal today's strings.
  - `validateDetails({ ...minimal, campaign: {} })` includes `{ field: 'campaign', message: '"campaign" now comes from email-signature/public/campaign.json; remove it from the details file' }`.
  - `validateCampaign(null)` is `[]`; the committed `campaign.json`'s campaign passes `validateCampaign`; a campaign with `bannerUrl: 'http://x'` fails with `'"campaign.bannerUrl" must be an https URL'`.
  - `renderSignatures(minimal, null).full` has no `<img` other than the logo.
  - The existing committed-example test now renders `renderSignatures(example, campaign)`.
  - `signature.mjs` source contains no `node:` import (read file, `assert.doesNotMatch(src, /from 'node:/)`).
- [ ] **Step 2:** `node --test scripts/build-email-signature.test.mjs` — expect FAIL (module missing).
- [ ] **Step 3:** Move the browser-safe code into `signature.mjs` with the signatures above; CLI imports it and loads `campaign.json`.
- [ ] **Step 4:** Regenerate: `node scripts/build-email-signature.mjs docs/email-branding/signature/example.json`; `git diff docs/email-branding/signature/*.html` shows no change (same campaign, same output).
- [ ] **Step 5:** `node --test scripts/` and `node scripts/check-log-safety.mjs` — PASS.
- [ ] **Step 6:** Commit `email-signature: move the signature renderer to a browser-safe module and the campaign to one file`.

### Task 2: Page logic (pure, Node-tested)

**Files:**
- Create: `email-signature/public/page.mjs`, `email-signature/test/page.test.mjs`, `email-signature/package.json` (`"test": "node --test"`, wrangler devDependency, `packageManager`), `pnpm-workspace.yaml` (copy `svbc-bike-lanes`'s), `pnpm-lock.yaml` (`pnpm install`)

**Interfaces:**
- Consumes: `validateDetails`, `renderSignatures` from Task 1.
- Produces (from `page.mjs`):
  - `FIELDS`: ordered `[{ name, label, required, type, autocomplete }]` for name, pronouns, title, email, phone, ext, meetingUrl.
  - `detailsFromForm(values: Record<string,string>) -> details` — trims; omits empty optional fields.
  - `formMessages(details) -> Record<field, string>` — one friendly message per field (e.g. ext: "Digits only, like 200"; phone: "A 10-digit US number, like 408-287-7259").
  - `plainText(html) -> string` — the `text/plain` clipboard version (tags stripped, `<br>` to newline, entities decoded).
  - `loadSaved(raw: string|null) -> Record<string,string>` — parses, keeps only `FIELDS` names with string values, never throws.

- [ ] **Step 1: Write failing tests** in `email-signature/test/page.test.mjs`:
  - **Parity:** for `example.json` (and a person with `name: 'Nguyễn <O\'Brien> & Co'`, `pronouns: 'she/her'`), `renderSignatures(detailsFromForm(stringValues), campaign)` deep-equals the CLI's `renderSignatures(details, campaign)` imported from `scripts/build-email-signature.mjs`; and for example.json, `.full`/`.reply` equal the committed `docs/email-branding/signature/full.html`/`reply.html` minus the trailing newline.
  - `detailsFromForm({ name:'A', title:'B', email:'a@b.org', phone:'4085550100', pronouns:'', ext:' ', meetingUrl:'' })` has no `pronouns`, `ext`, `meetingUrl` keys.
  - `formMessages(detailsFromForm({ ...valid, ext: 'ext. 200' })).ext` is defined; `formMessages(validDetails)` is `{}`.
  - `loadSaved('{"name":"A","campaign":{},"x":1}')` equals `{ name: 'A' }`; `loadSaved('not json')` and `loadSaved(null)` equal `{}`.
  - `plainText('<b>A</b> &amp; B<br>C')` equals `'A & B\nC'`.
- [ ] **Step 2:** `cd email-signature && pnpm test` — FAIL.
- [ ] **Step 3:** Implement `page.mjs`.
- [ ] **Step 4:** `pnpm test` — PASS.
- [ ] **Step 5:** Commit `email-signature: page logic with CLI parity tests`.

### Task 3: The page

**Files:**
- Create: `email-signature/public/index.html`, `public/app.mjs`, `public/style.css`, `public/fonts/` (woff2 + `OFL-nunito-sans.txt`), `email-signature/test/page-assets.test.mjs`
- Modify: `scripts/build-font-modules.mjs` (a target kind that writes `.woff2` files and a `fonts.css` instead of a TS module: `{ out: 'email-signature/public/fonts/', kind: 'files', faces: { 'Nunito Sans': { styles: ['normal'], subsets: ['latin', 'latin-ext'] } } }`), its test if one exists

**Interfaces:**
- Consumes: `FIELDS`, `detailsFromForm`, `formMessages`, `plainText`, `loadSaved` (Task 2); `renderSignatures` (Task 1); `fetch('campaign.json')`.

Page order: heading "Your SVBC email signature"; the form (labels from `FIELDS`, message under each field, `aria-describedby`); "New emails" preview + **Copy**; "Replies and forwards" preview + **Copy**; dark panel (logo check, labelled as such); "Add them to Gmail" steps from the runbook (Settings › See all settings › General › Signature: Create new, paste, name; same for reply; Signature defaults per sending address; Save Changes; send yourself a test); **Forget my details** button. Copy buttons disabled while `formMessages` is non-empty; on click `navigator.clipboard.write([new ClipboardItem({ 'text/html': Blob, 'text/plain': Blob })])`, button text "Copied" for 2 s; if `ClipboardItem` is undefined or write rejects, show "Copy didn't work in this browser. Use Chrome or Safari." Save to `localStorage['svbc-signature-details']` on input; Forget removes it and clears the form.

- [ ] **Step 1: Write failing test** `page-assets.test.mjs`: every `src`/`href` in `index.html` and every `url(` / `import` in `public/*.css|*.mjs` is relative or `https://images.bikesiliconvalley.org/`; no `fonts.googleapis`; `index.html` has `<html lang="en">` and one `<h1>`.
- [ ] **Step 2:** `pnpm test` — FAIL.
- [ ] **Step 3:** Add the font target, run `node scripts/build-font-modules.mjs`, confirm other targets' files unchanged in `git diff`. Write `index.html`, `style.css`, `app.mjs`.
- [ ] **Step 4:** `pnpm test` — PASS. Serve with `pnpm exec wrangler dev` (assets only) via `.claude/launch.json`; in the browser: fill example.json's details, previews match `docs/email-branding/signature/preview.html`, invalid ext shows its message and disables Copy, Copy reports "Copied", reload restores details, Forget clears them, no console errors.
- [ ] **Step 5:** Commit `email-signature: the signature builder page`.

### Task 4: Worker config, CI and docs

**Files:**
- Create: `email-signature/wrangler.jsonc` (Global Constraints values; comment pointing at README "Access"), `email-signature/README.md` (what, Access table like `svbc-bike-lanes`'s with application **SVBC Email Signature**, change-the-campaign steps, deploy-token step)
- Modify: `.github/workers.json` (`{ "dir": "email-signature", "extraPaths": ["scripts/build-email-signature.mjs", "scripts/build-email-signature.test.mjs", "docs/email-branding/signature/**"], "production": {} }`, before `svbc-calendars`), `docs/runbooks/email-signature.md` (page first, CLI as fallback; campaign = edit `campaign.json`), `docs/manual/06-ci-and-deploy.md` (add to the production token's Worker list), `docs/manual/07-operations.md`, root `README.md` status table, `CLAUDE.md` script line, `docs/design-system/README.md` signature line, `docs/email-branding/README.md`

- [ ] **Step 1:** Run `node scripts/check-wrangler-configs.mjs`, `node scripts/ci-changed-workers.mjs` (with its usual args, or its tests), and every `scripts/*.test.mjs` — PASS.
- [ ] **Step 2:** `cd email-signature && pnpm exec wrangler deploy --dry-run -c wrangler.jsonc` — uploads assets only, no errors.
- [ ] **Step 3:** Commit `email-signature: Worker config, CI roster and docs`.
