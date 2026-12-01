# Unsubscribe link opens the portal's email settings

2026-11-30. Workers: `mailchimp-sync`, `member-portal`.

## Intent

The "Unsubscribe from member emails" link in a stewardship email opens the member portal, already
signed in, on a page where the person manages their SVBC email: member emails and the newsletter.
Today the link opens a one-purpose confirm page on `email.bikesiliconvalley.org`, and the portal
has no member-emails setting at all.

## Goals

- One click from the email to a page that shows and changes the person's email settings, with no
  sign-in step.
- A forwarded or scanned link can do no more than today's link: change email settings for one
  person. It shows no giving, letters, addresses, phone or name.
- Mail apps' one-click unsubscribe (RFC 8058) and links in emails already delivered keep working.
- An opt-out is never lost because the write switch is on `hold` or Monday is down (the guarantee
  `stewardship/unsubscribe.ts` gives today).

## Non-goals

- Mailchimp's own unsubscribe links in newsletters. Mailchimp builds those.
- SMS and postal-mail preferences on the limited page. They stay on the Profile tab.
- Changing who gets stewardship emails or their copy, beyond the footer link's address.

## Anti-goals

- The email link must never open a full portal session. The token is in every email and never
  expires.
- A GET must never unsubscribe anyone or create a session (mail scanners fetch links).

## Approaches

1. **Limited session (chosen, David 2026-11-30).** The link starts a session scoped to email
   settings only. Same exposure as today's link, no extra step.
2. Full sign-in from the link. Rejected: a forwarded email would expose donor data, with no expiry.
3. Link to the portal sign-in, then land on email settings. Rejected: an email round trip before
   someone can unsubscribe.

## Design

### The link

- Footer link: `<portalBaseUrl>/email-settings?lang=en&e=<stage slug>&t=<token>`. The token is the
  existing one (`<item id>.<HMAC>`, `STEWARDSHIP_UNSUBSCRIBE_SECRET`), unchanged, in the query
  string as today's link has it. Not the fragment: the page must work without scripts, as today's
  does, and the server never sees a fragment. GL#61 moved the sign-in token to the fragment because
  it opens a full session; this one opens email settings only, and is already in request URLs on
  `mailchimp-sync` (the `List-Unsubscribe` header puts it there regardless).
- `mailchimp-sync` config gains optional `stewardship.email.preferencesBaseUrl` (the portal origin:
  production `https://member.bikesiliconvalley.org`, sandbox
  `https://member.sandbox.bikesiliconvalley.org`). Absent or null, the footer keeps today's link.
  When set it must start with `https://`, and `config/split.test.ts` covers it.
- The `List-Unsubscribe` header keeps today's URL on `unsubscribeBaseUrl`, and
  `GET`/`POST /stewardship/unsubscribe` stay exactly as they are, for one-click and for old emails.

### Exchange (member-portal)

- `GET /email-settings`: a small page holding a form with the token in a hidden field. Its one
  script (CSP by hash) submits the form; without scripts the person presses "Continue". No
  session, no write, and the token is not checked here. `no-store`, `noindex`,
  `Referrer-Policy: same-origin`.
- `POST /email-settings`: covered by the app-wide CSRF check and the IP rate limiter. It asks
  `mailchimp-sync` to verify the token (below).
  - Invalid: the "link not valid" page, 400.
  - Valid, and the browser's current session is a full one that covers that person: keep it,
    303 to `/<locale>/portal/info#email-settings`.
  - Otherwise: create an `email`-scope session for that one item id (no `emailHash`, no org
    grants), set the session cookie, 303 to `/<locale>/portal/email-settings`. This replaces any
    other session in the browser.

### Limited session

- Migration `0010`: `sessions.scope TEXT NOT NULL DEFAULT 'full'`; values `full` and `email`.
  `SessionInfo` carries it.
- `getSessionInfo` and `getSessionDonorIds` return null for an `email` session, so every existing
  route treats it as signed out and redirects to sign-in (with `next`). This is the fail-closed
  default: a route added later is safe without knowing about scopes. A new helper,
  `getEmailSession`, accepts either scope and is used only by the routes below.
- Lifetime: 1 hour (`auth.emailSessionTtlHours`, in all three configs). The cookie's `maxAge`
  matches.
- `POST /logout` works for it.

### The page

- `GET /<locale>/portal/email-settings` (email or full session): heading, two switches, and for an
  email session a "Sign in to see your whole account" link. Nothing personal: no name, no address.
  A full session covering several people is redirected to `/portal/info#email-settings` instead.

  ```
  Email settings
  [x] Member emails      Welcome notes and renewal reminders
  [x] Newsletter         SVBC news and events
  Sign in to see your whole account
  ```

- The Profile tab (`/portal/info`) gains the same Member emails switch beside the existing
  newsletter one, in a section with `id="email-settings"`, per person as the other preferences are.
- State that can't be read: if `state()` fails, the page shows a plain "Unsubscribe from member
  emails" button in place of the switch (turning off still works when Monday is down) and a line
  saying the current setting couldn't be loaded. If the newsletter state fails to load, or the
  portal's write switch isn't `on`, the newsletter switch is shown disabled with "can't be changed
  right now". The JSON answer is `{ memberEmails?: 'off' | 'on' | 'held', newsletter?: <the
  existing result kind> }`.
- `POST /<locale>/portal/email-settings`: body `donorItemId`, `memberEmails=yes|no`,
  `newsletter=yes|no` (either may be absent). The item id must be one the session covers. Same
  rate limiter keys as the preferences POST. JSON answer for the live-save script, a page otherwise.
  - Newsletter: the existing `submitPreferences` path with `emailOptOut` only (writer queue, then
    Mailchimp). It needs the portal's write switch `on`, as now.
  - Member emails: the `mailchimp-sync` binding below.

### mailchimp-sync entrypoint

A `MemberEmails` `WorkerEntrypoint`, bound on the portal's reader Worker as `MEMBER_EMAILS`
(production and sandbox, added to `wrangler.jsonc`). The secret stays in `mailchimp-sync`.

- `verify(token): Promise<string | null>` — the item id.
- `state(itemId): Promise<{ off: boolean }>` — true if an opt-out row is still open in D1, else
  the People checkbox.
- `turnOff(itemId, stage | null, source): Promise<'saved'>` — the unsubscribe page's own POST
  logic, moved into a shared function: D1 row first, then Monday unless `hold`/`unknown`. `source`
  is `link` (old page, one-click, or a portal email session; the exchange carries the link's `e`
  stage in the session row so the entry still names the email) or `portal` (a signed-in member on
  the Profile tab). It is a new nullable column on `stewardship_unsubscribes` (migration; null
  reads as `link`), and the timeline entry for `portal` says "turned member emails off in the
  member portal" instead of "used an unsubscribe link".
- `turnOn(itemId): Promise<'on' | 'held'>` — under `hold`/`unknown`/`off` it changes nothing and
  returns `held`, and the page says "try again later"; opting back in is the one direction allowed
  to fail. Under `on` it first finishes any open opt-out rows for the item (ticks if unapplied,
  writes their timeline entry, marks them logged, without the "to undo" line), then unticks the
  checkbox and adds a timeline entry "Turned member emails back on in the member portal". So staff
  see both actions in order, and the daily run finds nothing stale. If a Monday write fails
  midway it returns `held`; every step is a set, so a retry is safe.
- `state()` reads "open" as `applied_at IS NULL` (an opt-out Monday doesn't show yet).
- Repeated off/on from one link is bounded by the POST's rate limiter.

`mailchimp-sync`'s write switch governs these, as it does the unsubscribe page; the portal's does
not gate Member emails.

### Logging

Item id, scope and outcome only. Never the token or an address (`check-log-safety.mjs`).

## My calls (not discussed)

- Arriving does not unsubscribe; the person flips the switch. One action, as today's confirm button.
- A service binding to verify and write, instead of a second copy of the secret in the portal.
- A dedicated page for the limited session, not the Profile tab with parts hidden.
- The limited session may also turn the newsletter off.
- 1-hour limited session; old `/stewardship/unsubscribe` page kept, not redirected.
- The token stays in the query string (not the fragment), so the link works without scripts.
- Opting back in gets its own timeline entry; an opt-out records whether it came from a link or
  the signed-in portal.
- When the setting can't be read, the page still offers a working Unsubscribe button.

## Changed while building (2026-11-30)

- **A limited session can only opt out.** As first written, it could turn member emails and the
  newsletter back on. The security review of the build pointed out that a forwarded email could
  then undo someone's opt-out, which today's link cannot do, against the goal above. So a switch
  that is off shows On disabled with "To turn emails back on, sign in.", and a POST that would turn
  one on from an email session answers 403. A signed-in member can turn either back on.
- `GET /email-settings` answers the invalid-link page for anything not token-shaped.
- The page's form fields are `memberEmails=on|off` and `newsletter=on|off` (the text above says
  `yes|no`), and each switch is its own form, so a change posts that switch alone.
- After the branch review: an opt-out is sent to `mailchimp-sync` at once, with no read of the
  current setting first (only turning on reads first); `state()` makes one short Monday attempt;
  a JSON answer is a 2xx only when everything asked for was saved (503 newsletter unavailable or
  opt-in held, 403 sign-in needed), so the live-save script never shows "Saved" for something
  that wasn't; and a newsletter failure no longer hides a member-emails opt-out that saved.
- Deploy order matters: see `docs/runbooks/stewardship-emails.md`, "Turning on the portal link".

## Left to the builder

- Copy and translations (i18n keys for every supported locale), with the design-system tokens.
- Whether the exchange page shares code with `confirmLoginView`.
- Test layout; README and `docs/runbooks/stewardship-emails.md` updates.

## Rollout

Deploy `mailchimp-sync` (entrypoint) first, then `member-portal` (migration `0010`, binding), then
set `preferencesBaseUrl` so new emails carry the new link. Until that last step emails keep the
old link.
