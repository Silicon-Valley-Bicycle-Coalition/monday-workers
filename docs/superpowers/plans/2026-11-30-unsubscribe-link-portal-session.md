# Unsubscribe Link Opens Portal Email Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The stewardship emails' unsubscribe link opens the member portal in an email-settings-only session, on a page with Member emails and Newsletter switches.

**Architecture:** `mailchimp-sync` keeps the signing secret and the Member Emails Off writes, exposed to the portal through a new `MemberEmails` service entrypoint. `member-portal` exchanges the link's token for an `email`-scope session that every existing route treats as signed out, and adds one page and one POST that accept it.

**Tech Stack:** Cloudflare Workers, Hono, D1, Vitest (`@cloudflare/vitest-pool-workers`), TypeScript.

**Spec:** `docs/superpowers/specs/2026-11-30-unsubscribe-link-portal-session-design.md`

## Global Constraints

- Run every command from the Worker's own directory. Type-check with `npm run typecheck`, never bare `tsc`.
- A GET never unsubscribes and never creates a session.
- `GET`/`POST /stewardship/unsubscribe` and the `List-Unsubscribe` header URL keep today's behaviour byte for byte.
- An `email`-scope session reaches only `GET`/`POST /<locale>/portal/email-settings` and `POST /logout`.
- Logs carry item id, scope, stage and outcome only: never a token or an address (`node scripts/check-log-safety.mjs`).
- `src/flags.ts` and `src/monday/graphql.ts` are copies: do not edit them.
- Token format unchanged: `<item id>.<43-char base64url HMAC>`, signed with `STEWARDSHIP_UNSUBSCRIBE_SECRET`.
- Colours, type and spacing from `docs/design-system/tokens.json`; no Google Fonts.
- Every new i18n key gets a value in every locale file under `member-portal/src/i18n/locales/` (`locales.test.ts` enforces it).
- Commit after each task (conventional commits, `Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>`).

## Review Focus

1. A forwarded link opened in a browser already signed in as someone else: the full session is replaced by the limited one for the link's person, never merged. (Task 7)
2. An `email` session requesting any other portal route, including a POST: redirected to sign-in, no data rendered. (Task 6)
3. Monday down when the page loads: the page still renders and "Unsubscribe" still saves. (Task 8)
4. A POST naming a `donorItemId` the session doesn't cover: 400, no entrypoint call. (Task 8)
5. Off then on then off again from one link within a minute: each `turnOff` after a `turnOn` opens a new row; the timeline shows three entries in order. (Task 3)

---

## File map

`mailchimp-sync`
- Create `migrations/0013_stewardship_unsubscribe_source.sql` — `source` column.
- Modify `src/db/stewardshipUnsubscribes.ts` — `source`, `openUnsubscribesFor`, `hasUnappliedUnsubscribe`.
- Create `src/stewardship/memberEmails.ts` (+ test) — `turnOff`, `turnOn`, `state`; the one place opt-outs are saved.
- Modify `src/stewardship/unsubscribe.ts` — POST calls `turnOff`; add `emailSettingsUrl`.
- Modify `src/stewardship/run.ts` — entry wording by source, `setMemberEmailsOn`, `readMemberEmailsOff`, footer URL.
- Modify `src/stewardship/send.ts` — separate footer and header URLs.
- Modify `src/index.ts` — `MemberEmails` entrypoint.
- Modify `src/types.ts`, `src/config.ts`, `config/*.json`, `config/split.test.ts` — `preferencesBaseUrl`.

`member-portal`
- Create `migrations/0010_session_scope.sql`.
- Modify `src/db/sessions.ts`, `src/auth/session.ts` — scope, link stage.
- Create `src/emailSettings/memberEmails.ts` — the binding's interface.
- Create `src/emailSettings/views.ts` (+ test) — exchange page, settings page.
- Create `src/emailSettings/routes.ts` (+ test) — the four routes, mounted from `src/routes.ts`.
- Modify `src/routes.ts` — scope-aware session helpers, mount.
- Modify `src/changeRequests/changeRequestViews.ts`, `src/doors/info.ts` — Profile tab switch.
- Modify `src/assets/portalTabs.ts` — live save for the new form.
- Modify `src/types.ts`, `src/config.ts`, `config/*.json`, `wrangler.jsonc`, `src/index.ts`, `src/index.local.ts`, `src/i18n/locales/*`.

---

### Task 1: Record where an opt-out came from (mailchimp-sync)

**Files:**
- Create: `mailchimp-sync/migrations/0013_stewardship_unsubscribe_source.sql`
- Modify: `mailchimp-sync/src/db/stewardshipUnsubscribes.ts`
- Test: `mailchimp-sync/src/db/stewardshipUnsubscribes.test.ts` (create if absent; follow `src/db/*.test.ts`)

**Interfaces:**
- Produces:
  - `type UnsubscribeSource = 'link' | 'portal'`
  - `UnsubscribeRow.source: UnsubscribeSource` (a NULL column reads as `'link'`)
  - `recordUnsubscribe(db, itemId, stage, nowISO, source?: UnsubscribeSource): Promise<void>` (default `'link'`)
  - `openUnsubscribesFor(db, itemId): Promise<UnsubscribeRow[]>` — rows with `logged_at IS NULL`, oldest first
  - `hasUnappliedUnsubscribe(db, itemId): Promise<boolean>` — any row with `applied_at IS NULL`

- [ ] **Step 1: Write failing tests**

```ts
it('stores the source and reads NULL as link', async () => {
  await recordUnsubscribe(env.DB, '11', null, '2026-12-01T00:00:00Z', 'portal');
  await env.DB.prepare(`INSERT INTO stewardship_unsubscribes (item_id, requested_at) VALUES ('12', '2026-12-01T00:00:01Z')`).run();
  expect((await openUnsubscribesFor(env.DB, '11'))[0]!.source).toBe('portal');
  expect((await openUnsubscribesFor(env.DB, '12'))[0]!.source).toBe('link');
});
it('hasUnappliedUnsubscribe is true only before the tick', async () => {
  await recordUnsubscribe(env.DB, '21', null, '2026-12-01T00:00:00Z');
  expect(await hasUnappliedUnsubscribe(env.DB, '21')).toBe(true);
  await markUnsubscribeApplied(env.DB, '21', '2026-12-01T00:01:00Z');
  expect(await hasUnappliedUnsubscribe(env.DB, '21')).toBe(false);
  expect(await openUnsubscribesFor(env.DB, '21')).toHaveLength(1); // applied, not yet logged
});
```

- [ ] **Step 2:** `npm test -- src/db/stewardshipUnsubscribes.test.ts` → FAIL (no `source` column / functions).
- [ ] **Step 3:** Migration: `ALTER TABLE stewardship_unsubscribes ADD COLUMN source TEXT;` with a comment saying NULL means `link`. Implement the three signatures.
- [ ] **Step 4:** Tests PASS; `npm run typecheck` clean.
- [ ] **Step 5:** Commit `feat(mailchimp-sync): record the source of a member-emails opt-out`.

### Task 2: One `turnOff`, used by the unsubscribe page (mailchimp-sync)

**Files:**
- Create: `mailchimp-sync/src/stewardship/memberEmails.ts`, `memberEmails.test.ts`
- Modify: `mailchimp-sync/src/stewardship/unsubscribe.ts` (POST handler, `UnsubscribeDeps`), `src/index.ts:84-99`, `src/stewardship/run.ts:244` (`unsubscribeEntry`)

**Interfaces:**
- Consumes: Task 1.
- Produces:

```ts
export interface MemberEmailsDeps {
  db: D1Database;
  settings: StewardshipConfig;
  monday: Pick<StewardshipMonday, 'setMemberEmailsOff' | 'setMemberEmailsOn' | 'readMemberEmailsOff' | 'createTimelineItem'>;
  writeMode: () => Promise<WriteMode>;
  now: () => Date;
  log: (level: 'log' | 'warn' | 'error', outcome: string, extra?: Record<string, unknown>) => void;
}
// 'saved' once the D1 row exists, whatever Monday or the write switch does. Throws only if the row can't be saved.
export function turnOff(deps: MemberEmailsDeps, itemId: string, stage: StageKey | null, source: UnsubscribeSource): Promise<'saved'>;
```

  `setMemberEmailsOn` / `readMemberEmailsOff` are declared on the monday type here and implemented in Task 3.

- [ ] **Step 1: Write failing tests** in `memberEmails.test.ts`, with a fake `monday` and real D1:
  - `on`: row saved with the given source, `setMemberEmailsOff` called once, row `applied_at` set, returns `'saved'`.
  - `hold` and `unknown`: row saved, Monday not called, returns `'saved'`.
  - `off`: Monday called (an opt-out is never dropped because sending is off).
  - Monday throws: returns `'saved'`, row unapplied, `log('warn', 'saved-write-deferred', …)`.
  - D1 insert throws: rejects.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `turnOff` by moving the body of `unsubscribe.ts`'s POST (lines after token verification) into it. Replace `UnsubscribeDeps`'s `setMemberEmailsOff`/`recordUnsubscribe`/`markApplied`/`writeMode` with `turnOff(itemId: string, stage: StageKey | null): Promise<'saved'>`; the POST maps a rejection to the 503 "Not unsubscribed yet" page. `index.ts` builds `MemberEmailsDeps` (same 2-attempt, 10 s transport) and passes `(id, stage) => turnOff(deps, id, stage, 'link')`.
- [ ] **Step 4:** `unsubscribeEntry`: when `row.source === 'portal'` the summary reads `Turned member emails off in the member portal`; `link` keeps today's text. Add a `run.test.ts` case for each.
- [ ] **Step 5:** `npm test` → all PASS, including the untouched `unsubscribe.test.ts` cases after their deps are updated to the new shape (assertions on status, page copy and log outcomes unchanged). `npm run typecheck`.
- [ ] **Step 6:** Commit `refactor(mailchimp-sync): share the member-emails opt-out between page and entrypoint`.

### Task 3: `turnOn` and `state` (mailchimp-sync)

**Files:**
- Modify: `mailchimp-sync/src/stewardship/memberEmails.ts`, `memberEmails.test.ts`, `src/stewardship/run.ts` (`StewardshipMonday` interface near line 68 and `createStewardshipMonday` near line 712; export `unsubscribeEntry`)

**Interfaces:**
- Produces:

```ts
// StewardshipMonday additions
setMemberEmailsOn(settings: StewardshipConfig, itemId: string): Promise<void>;        // { checked: 'false' } is not valid: send null to clear a checkbox
readMemberEmailsOff(settings: StewardshipConfig, itemId: string): Promise<boolean>;   // column text !== ''
// memberEmails.ts
export function turnOn(deps: MemberEmailsDeps, itemId: string): Promise<'on' | 'held'>;
export function state(deps: MemberEmailsDeps, itemId: string): Promise<{ off: boolean }>;
```

- [ ] **Step 1: Write failing tests**
  - `turnOn` under `hold`, `unknown`, `off`: returns `'held'`, no Monday call, rows untouched.
  - `turnOn` under `on` with one unapplied and one applied-unlogged row: calls, in order, `setMemberEmailsOff` (for the unapplied row), `createTimelineItem` twice (the opt-out entries, without the "To undo" line), `setMemberEmailsOn`, `createTimelineItem` with title `Turned member emails back on in the member portal`; both rows end `logged_at` set; returns `'on'`.
  - `turnOn` when `setMemberEmailsOn` throws: returns `'held'`; a second call succeeds and writes no duplicate opt-out entries.
  - Review Focus 5: `turnOff` → `turnOn` → `turnOff` leaves exactly one open row and three `createTimelineItem` calls so far.
  - `state`: `{ off: true }` with an unapplied row and Monday never called; otherwise the value of `readMemberEmailsOff`; rejects when Monday throws.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. `unsubscribeEntry(settings, row, { undoHint: boolean })` gains the option; the daily run passes `true`. The "back on" entry uses the same `customActivityId` as the unsubscribe entry.
- [ ] **Step 4:** Tests PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(mailchimp-sync): turn member emails back on, and read the setting`.

### Task 4: `MemberEmails` entrypoint (mailchimp-sync)

**Files:**
- Modify: `mailchimp-sync/src/index.ts` (beside `PreferenceSync`, line ~333), `src/index.test.ts`, `README.md`

**Interfaces:**
- Produces (the portal binds this as `MEMBER_EMAILS`):

```ts
export class MemberEmails extends WorkerEntrypoint<Env> {
  verify(token: string): Promise<string | null>;                 // item id; null for a bad token, no secret, or stewardship: null
  state(itemId: string): Promise<{ off: boolean }>;
  turnOff(itemId: string, stageSlug: string | null, source: 'link' | 'portal'): Promise<'saved'>;
  turnOn(itemId: string): Promise<'on' | 'held'>;
}
```

  `itemId` must match `/^[0-9]{1,20}$/` in every method (throw otherwise). `stageSlug` goes through `stageFromSlug`.

- [ ] **Step 1: Failing tests** in `index.test.ts`: `verify` round-trips a token from `unsubscribeToken`, returns null for an altered one and when `config.stewardship` is null; `turnOff('abc', …)` rejects.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement, building `MemberEmailsDeps` with the function Task 2 added. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** README: add `MemberEmails` to the entrypoints section. Commit `feat(mailchimp-sync): MemberEmails entrypoint for the member portal`.

### Task 5: Footer link to the portal (mailchimp-sync)

**Files:**
- Modify: `src/types.ts:254`, `src/config.ts:282-286`, `config/svbc.json`, `config/sandbox.json`, `config/split.test.ts`, `src/stewardship/unsubscribe.ts`, `src/stewardship/run.ts:547`, `src/stewardship/send.ts`, tests beside each

**Interfaces:**
- Produces:
  - `StewardshipConfig.email.preferencesBaseUrl?: string | null`
  - `emailSettingsUrl(baseUrl: string, token: string, stage?: StageKey): string` → `${base}/email-settings?lang=en&t=<encoded token>` plus `&e=<slug>` when the stage is known
  - `sendStewardshipEmail` takes the footer URL and the `List-Unsubscribe` URL separately

- [ ] **Step 1: Failing tests**
  - `config.test.ts`: absent and `null` are accepted; `"http://x"` throws `must start with https://`.
  - `unsubscribe.test.ts`: `emailSettingsUrl('https://member.bikesiliconvalley.org/', '5.abc', 'renewalDayOf')` equals `https://member.bikesiliconvalley.org/email-settings?lang=en&t=5.abc&e=<that stage's slug>`.
  - `run.test.ts`: with `preferencesBaseUrl` set, the rendered HTML's footer href starts with it and the `List-Unsubscribe` header still starts with `unsubscribeBaseUrl + '/stewardship/unsubscribe?t='`; with it unset both are today's URL.
  - `split.test.ts`: if both configs set `preferencesBaseUrl`, the values differ.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. Leave `preferencesBaseUrl` **out of both config files** (rollout sets it last). **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit `feat(mailchimp-sync): optional portal email-settings link in stewardship emails`.

### Task 6: Scoped sessions (member-portal)

**Files:**
- Create: `member-portal/migrations/0010_session_scope.sql`
- Modify: `src/db/sessions.ts`, `src/auth/session.ts`, `src/routes.ts:128-145,153-160`, `src/types.ts`, `src/config.ts:112` (`REQUIRED_AUTH_KEYS`), `config/svbc.json`, `config/sandbox.json`, `config/local.json`
- Test: `src/db/sessions.test.ts` (create if absent), `src/routes.test.ts`, `src/config.test.ts`

**Interfaces:**
- Produces:

```ts
export type SessionScope = 'full' | 'email';
// NewSession and SessionInfo both gain:
scope: SessionScope;            // column default 'full'
linkStage: string | null;       // the email link's `e` slug; null for full sessions
// routes.ts
getSessionInfo(c, deps): Promise<SessionInfo | null>;   // null for scope 'email'
getEmailSession(c, deps): Promise<SessionInfo | null>;  // either scope
setSessionCookie(c, token, deps, ttlHours?: number): void; // default auth.sessionTtlHours
// config
auth.emailSessionTtlHours: number   // 1 in all three config files; required, > 0
```

- [ ] **Step 1: Failing tests**
  - Store: a session created with `scope: 'email', linkStage: 'x'` reads back the same; a row inserted without the columns reads `scope: 'full', linkStage: null`.
  - Routes (Review Focus 2), with an `email`-scope session cookie: `GET /en/portal`, `/en/portal/giving`, `/en/portal/info`, `/en/portal/letters/1/2025` each 302 to `/` or `/?next=…`; `POST /en/portal/change-request` and `/en/portal/change-request/preferences` each 302 to `/`; no response body contains the donor's name fixture.
  - `POST /logout` with an `email` session deletes it.
  - Config: missing `auth.emailSessionTtlHours` throws.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Migration: `ALTER TABLE sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'; ALTER TABLE sessions ADD COLUMN link_stage TEXT;`. `startSession` passes `scope: 'full', linkStage: null`. Make `getSessionInfo` the filter and move today's body to `getEmailSession`. Check `/logout` and any other direct `sessionStore.getSession` call in `routes.ts` reads through the right helper.
- [ ] **Step 4:** `npm test` PASS; `npm run typecheck`.
- [ ] **Step 5:** Commit `feat(member-portal): email-scope sessions that every existing route treats as signed out`.

### Task 7: Exchange the link for a session (member-portal)

**Files:**
- Create: `src/emailSettings/memberEmails.ts`, `src/emailSettings/views.ts`, `src/emailSettings/routes.ts`, `src/emailSettings/routes.test.ts`
- Modify: `src/routes.ts` (`AppDeps`, mount, CSP hash helper), `src/types.ts:478` (`Env`), `src/index.ts`, `src/index.local.ts`, `wrangler.jsonc:69,144`, `src/i18n/locales/*`

**Interfaces:**
- Consumes: Task 4's entrypoint; Task 6's `getEmailSession`, `getSessionInfo`, `setSessionCookie`, `SessionStore`.
- Produces:

```ts
// memberEmails.ts
export interface MemberEmailsBinding {
  verify(token: string): Promise<string | null>;
  state(itemId: string): Promise<{ off: boolean }>;
  turnOff(itemId: string, stageSlug: string | null, source: 'link' | 'portal'): Promise<'saved'>;
  turnOn(itemId: string): Promise<'on' | 'held'>;
}
// AppDeps
memberEmails?: MemberEmailsBinding;   // Env.MEMBER_EMAILS; absent → /email-settings answers 404
// views.ts
export const EMAIL_LINK_SCRIPT: string;  // document.forms[0].submit()
export function emailLinkView(token: string, stage: string | null, lang: Locale | null, locale: Locale): string;
// routes.ts
export function mountEmailSettings(app: Hono, deps: AppDeps, helpers: {...}): void;
```

  Wrangler: add `{ "binding": "MEMBER_EMAILS", "service": "svbc-mailchimp-sync", "entrypoint": "MemberEmails" }` (sandbox: `svbc-mailchimp-sync-sandbox`) to both `services` arrays, with a comment that it reaches only the Member Emails Off setting.

- [ ] **Step 1: Failing tests** (fake `memberEmails`)
  - `GET /email-settings?t=5.abc&e=welcome&lang=en`: 200, form has hidden `t`, `e`, `lang`; `Cache-Control` no-store; CSP `script-src` is the hash of `EMAIL_LINK_SCRIPT`; `verify` **not** called; no `Set-Cookie`; no session row.
  - `GET` with a malformed `t` (not matching the token regex): the hidden field is empty (never reflect arbitrary input).
  - `POST` valid token, no session: one `email`-scope session row with `donorItemIds: ['5']`, `emailHash: null`, `orgGrants: []`, `linkStage: 'welcome'`, expiry now + 1 h; cookie `Max-Age=3600`; 303 to `/en/portal/email-settings`.
  - `POST` valid token while signed in fully as `['5','6']`: no new session, cookie unchanged, 303 to `/en/portal/info#email-settings`.
  - Review Focus 1: `POST` valid token for `5` while signed in fully as `['9']`: cookie now points at an `email` session for `['5']` only.
  - `POST` invalid token: 400, "link not valid" copy, no cookie.
  - `POST` over the IP limit (`email-link:<ip>`): 429.
  - `POST` cross-site (no same-origin `Origin`): rejected by the existing CSRF check.
  - `verify` rejects (binding down): 503 with "try again" copy, no cookie.
  - `deps.memberEmails` undefined: both methods 404.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. i18n keys: `emailLink.heading`, `emailLink.body`, `emailLink.continue`, `emailLink.invalidHeading`, `emailLink.invalidBody`, `emailLink.failedBody`. Log `{ event: 'email-link', outcome, itemId, stage }`.
- [ ] **Step 4:** PASS; `npm run typecheck`; `node ../scripts/check-monday-auth-bindings.mjs` still passes.
- [ ] **Step 5:** Commit `feat(member-portal): exchange an email link for an email-settings session`.

### Task 8: The email settings page (member-portal)

**Files:**
- Modify: `src/emailSettings/views.ts`, `src/emailSettings/routes.ts`, `routes.test.ts`, `src/assets/portalTabs.ts`, `src/assets/portalStyles.ts`, `src/i18n/locales/*`
- Test: also `src/emailSettings/views.test.ts`

**Interfaces:**
- Consumes: Task 7; `submitPreferences` and `changeSinks` from `src/routes.ts` (pass them in through `helpers`); `deps.monday` reads for the newsletter state (the read `loadInfoDoor` uses for `emailOptOut`).
- Produces:

```ts
export interface EmailSettingsData {
  donorItemId: string;
  memberEmails: 'on' | 'off' | 'unknown';
  newsletter: 'on' | 'off' | 'unavailable';   // unavailable: read failed, emailOptOut not configured, or portal writes not 'on'
  limited: boolean;                            // email-scope session
}
export function emailSettingsView(data: EmailSettingsData, locale: Locale, saved?: { memberEmails?: 'off' | 'on' | 'held' }): string;
```

  Routes:
  - `GET /:locale/portal/email-settings` — `getEmailSession`; none → `signInRedirect`. A full session with more than one person → 302 `/<locale>/portal/info#email-settings`. `no-store`.
  - `POST /:locale/portal/email-settings` — body `donorItemId`, optional `memberEmails=yes|no`, optional `newsletter=yes|no`. Limiter keys `change:<ip>` and `change:s:<session hash>`. `memberEmails=no` → `turnOff(id, session.linkStage, session.scope === 'email' ? 'link' : 'portal')`; `yes` → `turnOn(id)`. `newsletter` → `submitPreferences` with `{ emailOptOut: value === 'no' }`, only when portal writes are `on`. `Accept: application/json` → `{ memberEmails?: 'off'|'on'|'held', newsletter?: <result kind> }`; otherwise the page re-rendered with a status line.

- [ ] **Step 1: Failing tests**
  - `GET` with an `email` session: 200; contains the two switches and the sign-in link; contains none of the fixture's name, address, phone or email strings.
  - Review Focus 3: `state` rejects → 200, page has a submit button named `memberEmails` value `no` labelled "Unsubscribe from member emails" and the "couldn't load" line; then `POST memberEmails=no` → `turnOff` called, answer says unsubscribed.
  - Portal writes `hold`: newsletter switch rendered `disabled`; `POST newsletter=no` changes nothing and answers `newsletter: 'unavailable'`; `POST memberEmails=no` still works.
  - Review Focus 4: `POST donorItemId=999` (not in session) → 400, `turnOff` not called.
  - `POST memberEmails=yes` when `turnOn` returns `'held'` → page says "try again later"; JSON `{ memberEmails: 'held' }`.
  - Source: `email` session → `turnOff(id, 'welcome', 'link')`; full single-person session → `turnOff(id, null, 'portal')`.
  - Full session with two people: `GET` redirects to `/en/portal/info#email-settings`.
  - No session: `GET` → `/?next=%2Fen%2Fportal%2Femail-settings`; `POST` → `/`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Reuse `page()` with `{ authenticated: !limited }` so the limited page shows no portal tabs. The live-save script in `portalTabs.ts` handles `form.email-settings-form` the same way as `form.prefs-form`. i18n keys under `emailSettings.*`: `title`, `heading`, `memberEmailsLabel` ("Member emails"), `memberEmailsHelp` ("Welcome notes and renewal reminders"), `newsletterLabel`, `newsletterHelp`, `signIn`, `unsubscribeButton`, `stateUnknown`, `newsletterUnavailable`, `savedOff`, `savedOn`, `savedHeld`.
- [ ] **Step 4:** PASS; `npm run typecheck`. Then `npm run dev:sandbox`-free check: render the page with the local entrypoint (`npm run dev`) and screenshot at mobile and desktop widths.
- [ ] **Step 5:** Commit `feat(member-portal): email settings page for the limited session`.

### Task 9: Member emails switch on the Profile tab (member-portal)

**Files:**
- Modify: `src/changeRequests/changeRequestViews.ts:61-85`, `src/doors/info.ts` (`loadInfoDoor`, `InfoDoorData`), tests beside each, `src/i18n/locales/*`

**Interfaces:**
- Consumes: `MemberEmailsBinding.state`, Task 8's POST route.
- Produces: `InfoDoorData.memberEmails: Record<string, 'on' | 'off' | 'unknown'> | null` (by donor id; null when `deps.memberEmails` is undefined). `preferencesSection` wraps its output in `<section id="email-settings">` and renders, per person, an `email-settings-form` posting to `/<locale>/portal/email-settings` with `donorItemId` and the `memberEmails` yes/no radios, above the existing preference rows.

- [ ] **Step 1: Failing tests**: section has `id="email-settings"`; one member-emails form per person with the right `donorItemId` and checked state; `'unknown'` renders neither radio checked plus the "couldn't load" line; binding absent → no member-emails form and the rest of the tab unchanged; `state` calls run in parallel with the existing info read and a rejection doesn't fail the tab.
- [ ] **Step 2:** FAIL. **Step 3:** Implement. **Step 4:** PASS + typecheck.
- [ ] **Step 5:** Commit `feat(member-portal): member emails switch on the Profile tab`.

### Task 10: Docs and rollout notes

**Files:**
- Modify: `member-portal/README.md`, `mailchimp-sync/README.md`, `docs/runbooks/stewardship-emails.md`, root `README.md` only if its status table mentions the unsubscribe page

- [ ] **Step 1:** Document: the email-scope session and what it reaches; the `MEMBER_EMAILS` binding; the `source` column; that opting back in can answer "try again later" under a hold.
- [ ] **Step 2:** Runbook, a "Turning on the portal link" section, in this order: deploy `mailchimp-sync`; apply `member-portal` migration `0010` and deploy `member-portal` (sandbox first: open `/email-settings?t=<token for a sandbox test person>` and flip both switches); set `stewardship.email.preferencesBaseUrl` in `config/sandbox.json`, then `config/svbc.json`, in a follow-up PR. Rollback is removing that key.
- [ ] **Step 3:** From the repo root: `node scripts/check-log-safety.mjs`, `node scripts/check-worker-flags.mjs --strict`, `node scripts/check-monday-auth-bindings.mjs`; `npm test && npm run typecheck` in both Workers. All pass.
- [ ] **Step 4:** Commit `docs: portal email settings link and rollout`.
