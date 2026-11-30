# Stewardship emails sent by mailchimp-sync

Status: design approved 2026-11-29 (David). Replaces the monday CRM Sequences in
`docs/runbooks/stewardship-sequences.md` as the sender. Issue #21.

## Why

The five stewardship emails (two welcome, three renewal) were built as monday CRM Sequences sending
through the `membership@` Gmail connection. Monday writes a bare `From: membership@bikesiliconvalley.org`
with no display name, so members see an address, not "Silicon Valley Bicycle Coalition". Setting the
name in Gmail (Send mail as) did not change it (tested 2026-11-25), and the monday community and
support say Sequences can't set one. A Worker sending through Cloudflare Email Service sets
`from: { email, name }` itself, as `member-portal` and `report-digests` already do.

Success: members get the same five emails, on the same days, from
**Silicon Valley Bicycle Coalition &lt;membership@bikesiliconvalley.org&gt;**, replies reach
`membership@`, staff can still see on a person's Monday timeline what was sent, and one link stops
these emails without touching the newsletter.

## Goals

- Send the five emails from `mailchimp-sync`, with the sender name, from `membership@bikesiliconvalley.org`
  (David's choice, 2026-11-29), reply-to `membership@bikesiliconvalley.org`.
- Same audience and timing as today: `src/stewardship/plan.ts` stays the decision (renewals 21, 7 and 0
  days before Member Until less `renewalMonthsEarly`; welcomes 1 and 21 days after Member Since; no
  gift on record = no email, PR 140). The Mailchimp check before each send goes (see Opt-outs).
- Same content and look: the HTML in `docs/email-branding/stewardship/` (design system EmailLayout),
  with real merge values instead of Monday's `{pulse.…}` fields, plus a plain-text part. A blank
  First Name reads "Hi there," (David, 2026-11-29).
- Never send the same email twice to a person in one cycle, across retries, overlapping runs or a
  lost Monday write.
- Each send appears on the person's People timeline.
- An unsubscribe that stops **member emails only** (David, 2026-11-29): footer link "Unsubscribe from
  member emails" plus one-click `List-Unsubscribe`. The newsletter is not affected.

## Non-goals

- No change to who is emailed or when, beyond what the plan already decides.
- No open or click tracking. Links keep their UTM tags for Google Analytics.
- No resubscribe page. Staff untick the new checkbox (below) if someone asks back in.
- Not moving receipts or any other email here.

## Anti-goals

- Breaking SVBC's existing mail. `bikesiliconvalley.org` is Google Workspace with DMARC
  `p=reject; adkim=s; aspf=s`. Onboarding the domain for Cloudflare sending must not change the
  apex MX, SPF or DMARC record (see Setup).
- An unsubscribe that silently stops the newsletter or other fundraising (so **not** Do Not Solicit,
  which mailchimp-sync mirrors to the Mailchimp `do-not-solicit` tag).
- Sending while the copy is unapproved: Felicia's approval stays a launch gate.
- Logging an email address (`scripts/check-log-safety.mjs`).

## Approaches considered

1. **mailchimp-sync sends them itself** (chosen). It already reads People, runs the plan and checks
   Mailchimp each morning. One Worker, one log, one switch.
2. A separate Worker triggered when mailchimp-sync sets the label. Cleaner separation, but a second
   deploy, config and a handoff that can fail between the two.
3. Keep Monday's label automation, pointed at a Worker webhook. Most moving parts, and depends on
   Monday webhook delivery.

## Design

### Sending

- Cloudflare Email Service `send_email` binding `EMAIL` on mailchimp-sync (production unrestricted;
  sandbox `allowed_destination_addresses` locked to staff addresses, per the sandbox convention and
  `config/split.test.ts`).
- `from: { email: 'membership@bikesiliconvalley.org', name: 'Silicon Valley Bicycle Coalition' }`,
  `replyTo: 'membership@bikesiliconvalley.org'`, from config (`stewardship.email.from`, `.fromName`,
  `.replyTo`), not source.
- Headers: `List-Unsubscribe: <https://…/stewardship/unsubscribe?t=…>` and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click` (both on Email Service's header allowlist).
- Subjects, as built in the Sequences (move them into the single copy source):
  `Welcome: day after` "You’re Making a Difference—Welcome to SVBC!"; `Welcome: 3 weeks`
  "Together, We’re Building a Community"; `Renewal: 3 weeks before` "Your Continued Support Makes Safer
  Streets Possible"; `Renewal: 1 week before` "Renew Your Support. Move Our Mission Forward.";
  `Renewal: day of` "Today, Your Support Moves Us Forward". Body: the five emails' HTML and text rendered
  from a TypeScript module that replaces the `{pulse.…}` fields with First Name, Last Gift Amount
  (formatted `$50.00`) and Member Until (formatted per the design system, "Aug 12, 2026" — a change
  from Monday's "August 12th 2026"; builder's call to match `member-portal`'s formatter).
  `scripts/build-stewardship-emails.mjs` stays the single source of the copy: either the Worker
  imports its output, or the script moves into the Worker and the docs files are generated from it.
  Builder's call; one source, no hand-kept copy.
- Footer link replaces Monday's anchor: "Unsubscribe from member emails" → the same URL as the header.

### Opt-outs

Member mail has its own opt-out, separate from Mailchimp newsletters and from solicitations (David,
2026-11-29). So:

- **Member Emails Off** (new checkbox) stops these five emails, and nothing else reads it.
- Mailchimp status no longer gates them: the `checkMember` call in `src/stewardship/run.ts`
  (subscribed, `renewalOptOutTag`, `renewalInterest`, `welcomeInterest`) is removed, along with those
  config keys. Someone unsubscribed from the newsletter, or not in Mailchimp at all, still gets member
  mail; clicking this unsubscribe link doesn't touch Mailchimp.
- **Do Not Solicit** keeps stopping them, as the plan does today, since the renewals ask for a gift
  (my call; it is the solicitation opt-out, not a member-mail one).
- **Member portal** (David, 2026-11-29): the portal will offer two separate opt-outs, membership
  emails and Mailchimp newsletters. Its membership-emails switch reads and writes this same Member
  Emails Off column, so the column name and meaning are a contract between the two Workers. Building
  the portal side is a separate change.
- **Launch seeding** (my call): people who opted out of renewal reminders in Salesforce carry the
  Mailchimp `renewal-opt-out` tag (about 137 on 2026-11-24; `renewal-opt-out.mjs` also unticked their
  Renewal Reminders box). That was a member-mail opt-out, so a one-time script ticks Member Emails Off
  for them before the first send. It seeds from the tag only: Mailchimp returns Renewal Reminders on
  every member, unticked for nearly everyone who isn't active, so the interest would over-select
  (final review, 2026-11-29). It writes Monday only and reports a count; dry run first.

### Data read

`readPeople` adds: First Name, Last Gift Amount (already read since PR 140), and the new
**Member Emails Off** checkbox. A person with Member Emails Off ticked is skipped like Do Not Solicit,
logged as `member-emails-off`.

### Never twice (D1)

New table, migration in `mailchimp-sync/migrations/`:

`stewardship_sends(item_id, stage, cycle_key, state, attempts, created_at, sent_at)`, primary key
`(item_id, stage, cycle_key)`.

- `stage`: the label (`Welcome: day after`, …).
- `cycle_key`: Member Since for welcomes, Member Until for renewals, so next year's renewal is a new
  row and a renewed member is emailed again.

Order, copied from dtd-sync's prompt guard: insert the row `pending` (an existing row = skip) → send
→ mark `sent` → write the 🔒 Stewardship Email label and the timeline entry. The send loop is driven
only by today's plan (my call): a `failed` row is retried on a later day only while the plan still
picks that stage (inside `catchUpDays`); after that it is logged as missed, never sent late. An unclear result (timeout after the send call)
leaves it `pending`: logged every run, never retried, staff check the sending log. A Monday write
that fails after a send is repaired next run from the D1 row. The label stays as the visible record
and the plan's state; D1 is the guard.

### Timeline

One timeline entry per send on the People item, through the custom activity mailchimp-sync already
uses for Journey emails ("Mailchimp email", `8a429b81-1416-4211-b8fc-d23e0ce87752`), or a new
"Member email" activity — builder's call. Title: the subject; summary: the stage. No body, no address.

### Unsubscribe

- Route on mailchimp-sync: `GET /stewardship/unsubscribe?t=<token>` shows a one-button confirm page
  (design system, no auto-action on GET, since link scanners fetch it); `POST` with the same token,
  from the page or one-click, ticks **Member Emails Off** on the item and shows "You won't get member
  emails from SVBC. You'll still get the newsletter if you're subscribed."
- Token: HMAC-SHA256 over `item_id` with a new secret (`STEWARDSHIP_UNSUBSCRIBE_SECRET`), no expiry,
  no address in the URL.
- Public hostname: mailchimp-sync has no custom domain today. It needs one on
  `bikesiliconvalley.org` (for example `email.bikesiliconvalley.org`), with an explicit `routes`
  entry and an SBFM skip rule so mail providers' one-click POSTs aren't challenged.
- New People column **Member Emails Off** (checkbox, staff-editable, not 🔒), also on People
  (Historical) (`match-people-columns.mjs`), and hidden from nowhere since staff may set it.

### Write switch and limits

`mailchimp-sync:writes`: `off` plans and logs `would-send`, writes no D1 row and sends nothing;
`hold`/`unknown` skip the day; `on` sends. At most `stewardship.maxSendsPerRun` (1 to 100) per run,
repairs of earlier sends included (they go first); label clears don't count. A sender, quota or
account error stops the run without costing anyone an attempt.

`stewardship.send` (required boolean, added in the final review): `false` makes the daily run log
`stewardship-sending-off` and do nothing else, while the unsubscribe page stays mounted. That is how
the emails are turned off once any have gone out; nulling the block would 404 every delivered link.

### Production today, and the switch-over

`config/svbc.json` has carried a production `stewardship` block since PR 107 (merged 2026-11-26), but
production mailchimp-sync was last deployed 2026-11-23, so no label has been set (checked 2026-11-29:
no People item has a Stewardship Email label). The next production deploy would start setting labels
with nothing listening, and the plan would treat each as sent. So the first change of this work sets
`stewardship` back to `null` in `config/svbc.json` (my call), and the block returns, with the new
email settings, only at launch. No label cleanup or D1 seeding is needed while no label exists.

### Retiring the Sequences

Once the Worker is live and tested: deactivate (already inactive) and later delete the five Sequences
and the test Sequence; the five label automations are never built. Record in the runbook.

## Setup (staff, before first send)

1. Back up the `bikesiliconvalley.org` DNS zone.
2. Onboard `bikesiliconvalley.org` in Cloudflare Email Sending. Its records go on `cf-bounce` and a
   DKIM selector; confirm it does **not** replace the existing `_dmarc` record, apex SPF or Google MX.
   Then send a test and check SPF/DKIM/DMARC pass at Gmail and iCloud (DKIM `d=bikesiliconvalley.org`).
3. Add the custom domain and SBFM skip rule; set the secret.
   Production sending is blocked until this is done: today only `mail.bikesiliconvalley.org` is
   onboarded (`member-portal`, `report-digests`), not the apex.
4. Add Member Emails Off to People and People (Historical).
5. Felicia approves the copy.

## Left to the builder

The unsubscribe hostname, timeline activity choice, date format helper, where the email module
lives, test addresses for the sandbox lock, and the exact log line names, as long as they follow the
repo's conventions (config not source, write switch, log safety, sandbox split test).
