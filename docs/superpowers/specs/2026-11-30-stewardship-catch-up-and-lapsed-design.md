# Stewardship catch-up and the lapsed email

Status: design approved 2026-11-30 (David). Builds on
`docs/superpowers/specs/2026-11-29-stewardship-email-from-worker-design.md` (the Worker sender) and
changes `mailchimp-sync/src/stewardship/`. Runbook: `docs/runbooks/stewardship-emails.md`.

## Why

Two gaps would let members go unthanked or unasked:

1. **Launch.** The stewardship emails start sending on 2026-12-01, a month after the Salesforce
   migration (~2026-11-01). The plan only picks people inside a 2-day window (`catchUpDays`), so
   everyone who joined or lapsed in that month gets nothing.
2. **Pauses.** When sending is paused for maintenance (`stewardship.send: false` or
   `mailchimp-sync:writes hold`), anyone whose email fell due during the pause, beyond 2 days, is
   never emailed.

And one gap in the sequence itself: nobody hears from SVBC when their membership actually ends. The
last reminder goes a month before Member Until (`renewalMonthsEarly: 1`), and Membership Status
flips to Lapsed the day after Member Until with no grace period.

Success: no one misses their stewardship email because of when we launched or paused, nobody gets a
pile of stale emails at once, and someone who lets their membership lapse gets one clear,
well-timed ask to renew.

## Goals

- **A sixth email, "Lapsed"**, part of the regular sequence: sent **7 days after Member Until**
  (David, 2026-11-30) to people whose membership lapsed and who haven't renewed.
- **Catch-up after any gap** (launch, `send: false`, `hold`, failed runs): each person gets **only the
  latest email they're due** (David, 2026-11-30), never the missed sequence.
- No list kept by hand: the Worker knows where it left off (approach A, David, 2026-11-30).
- The never-twice guarantee is unchanged: the `stewardship_sends` ledger and its primary key.

## Non-goals

- No change to the five existing emails' timing or copy.
- No email to someone lapsed longer than the cap (60 days after Member Until) at catch-up.
- No change to who is skipped: Member Emails Off, Do Not Solicit, no Personal Email, no gift on
  record, an active recurring gift, Lifetime.
- No resend of an email someone already got.

Nothing else emails lapsed members automatically (checked in Mailchimp, 2026-11-30): the only
flow is the paused sandbox test "TEST journey send log (sandbox)", the only Classic Automation is
an archived "Single welcome email", and no scheduled campaign targets the `lapsed-member` tag. Staff
campaigns to All subscribers (Giving Tuesday, the newsletter) still reach lapsed members, as they
always have.

## Anti-goals

- A member getting two or three asks in one morning after a pause.
- A "your support stays active through {date}" line with a date in the past.
- A lapsed email to someone whose renewal check is in the mail (the reason for 7 days, not 1).
- A dry run (`writes off`) silently swallowing the launch backlog.

## Constraints

- `off` on the write switch means "drop it" in every Worker (CLAUDE.md, cursor invariant
  exception). It keeps that meaning here: a run under `off` advances the cursor. Maintenance pauses
  use `send: false` or `hold`, which catch up. The runbook must say so.
- The cursor only advances after the work for a day is settled (the repo's cron invariant).
- The new label goes on the 🔒 Stewardship Email status column on **both** People boards with the
  same label id, or `people-reclassification` refuses every move
  (`node scripts/match-people-columns.mjs --config config/svbc.json --apply` from
  `people-reclassification/`).
- `maxSendsPerRun` (100) still bounds a run; a large backlog spreads over days.
- Copy needs Felicia's approval before it sends in production.
- Every `stewardship` config key is required, and old keys are refused (`src/config.ts`), so new keys
  go into `config/svbc.json`, `config/sandbox.json` and the runbook block together.

## Approaches

- **A. A "last good day" cursor in D1 (chosen).** The run remembers the last day it finished with
  sending on, and plans over the gap since then instead of a fixed 2 days. A pause leaves the cursor
  where it was, so the next good run catches up on its own. Eligibility is checked against People at
  send time, so anyone who renewed or opted out during the pause is skipped.
- **B. Record an "owed" list during the pause, send it on resume.** Rejected: the list goes stale
  (renewals, opt-outs) and has to be re-checked anyway, and `hold` today skips reading Monday at all.
- **C. An operator script, `backfill --since <date>`.** Rejected: it only works if someone remembers
  after every launch and pause, the failure this is meant to prevent.

## Design

### Stages and due dates

`M` = Member Until, `R` = `M` less `renewalMonthsEarly` (the reminder date), `S` = Member Since.

| Stage (label) | Due | Latest it may still go | Who |
|---|---|---|---|
| `renewal3Weeks` (Renewal: 3 weeks before) | R − 21 | the next stage's due date (R − 7) | Status Active |
| `renewal1Week` (Renewal: 1 week before) | R − 7 | R | Status Active |
| `renewalDayOf` (Renewal: day of) | R | M (the copy's "stays active through M" is still true) | Status Active |
| **`lapsed` (Lapsed: 1 week after)** | **M + 7** | **M + 60** | **Status Lapsed** |
| `welcomeDayAfter` (Welcome: day after) | S + 1 | S + 60 | Member Type New |
| `welcome3Weeks` (Welcome: 3 weeks) | S + 21 | S + 21 + `catchUpDays` (as today) | label is Welcome: day after, sent on time |

"Latest it may still go" bounds lateness per stage. A stage whose window has closed is never sent;
the person moves on to whatever is due next.

### What a run picks for a person

1. **Window.** `from` = the day after the cursor, or `today − catchUpDays` if that is earlier (so a
   normal day behaves as today). With no cursor row, `from` = `plan.catchUpFrom` (config).
2. Among the renewal stages and `lapsed`, take the **latest** stage whose due date is in
   `[from, today]`, whose lateness limit is not past, that comes after the person's current label,
   and whose status condition holds. That one, or none. The same for welcomes.
3. Renewal before welcome, as today (`planRenewal(p) ?? planWelcome(p)`).
4. **Clears** are unchanged: once Member Until moves out past the first reminder (renewed), a renewal
   or lapsed label is blanked so next year starts fresh.
5. Skips are unchanged and apply to `lapsed` too. A lapsed person still on a recurring gift is
   skipped (they'll likely renew automatically).

Examples, launch day 2026-12-01 with `catchUpFrom` 2026-11-01, `renewalMonthsEarly` 1:

- M 2026-11-10, Lapsed since 11-11 → lapsed due 11-17, in window, within 60 days → **Lapsed**.
- M 2026-12-20, R 11-20 → day-of due 11-20, ≤ M → **Renewal: day of** (3-week and 1-week skipped).
- M 2026-12-28, R 11-28 → 1-week due 11-21, day-of due 11-28 → **Renewal: day of** (latest due).
- M 2027-01-05, R 12-05 → 3-week due 11-14 (window closed 11-28), 1-week due 11-28 → **Renewal: 1 week before**.
- S 2026-11-12, New → **Welcome: day after** (late); welcome 2 never follows a late welcome 1.
- S 2026-11-29, New → **Welcome: day after**; welcome 2 on 12-20 as normal.

**No two reminders a day or two apart** (David, 2026-11-30): when the latest due renewal reminder is
late and the next reminder is due within `renewalMinGapDays` (3) days, nothing is sent that run; the
next reminder goes on its own date instead. On-time reminders are at least 7 days apart, so a normal
day is unaffected. Day-of is never held (the next email, lapsed, is more than a month away).

**Welcome 2 after a late welcome 1** (my call): a welcome 1 sent later than `catchUpDays` ends that
person's welcomes. Welcome 2 is a follow-up and, sent days after the first, it would be two emails
close together, against the anti-goal. The label alone can't tell late from on time, so the run
reads the ledger's `welcomeDayAfter` rows and passes the plan the item ids whose welcome 1 was
claimed more than `1 + catchUpDays` days after Member Since; the plan stays pure. No production
person carries a Welcome label without a ledger row (the Sequences were never turned on), so there
is no legacy case.

**The lapsed stage ignores the cursor** (my call): it is due whenever today is in
[M + `lapsedDaysAfter`, M + `lapsedMaxDaysAfter`] and the label isn't already `lapsed`. It is sent
once per term (ledger and label), so it needs no window to stay once-only, and this means it can ship
after the catch-up without losing the November lapses: whatever its ship date, everyone lapsed in the
last 60 days is picked up. It does respect `catchUpFrom` as a floor on Member Until (David,
2026-11-30), so the launch reaches only people who lapsed since the migration.

### The cursor

- New D1 table (migration `0012`; first written as `0011`, renumbered when main took `0011`): `stewardship_state (key TEXT PRIMARY KEY, value TEXT NOT NULL,
  updated_at TEXT NOT NULL)`, one row `last_good_day` = `YYYY-MM-DD` (SVBC time zone, as `todayIn`).
- **Advances to today** at the end of a run that was not a dry run and left nothing for later: no
  `deferred` (budget or outage) and no send **in this run** that failed and can still be retried
  (attempts < 3). Otherwise it stays, and tomorrow's window still covers today. Older `failed` rows
  the plan no longer picks (window closed, renewed, opted out) don't hold it (my call: a global
  query would pin the cursor forever on one stale row).
- **Under `off`** (dry run) it advances, keeping `off` = drop.
- **Under `hold`/`unknown` and `send: false`**, the run returns before planning; the cursor stays.
- **Read failure** of People: stays.
- A cursor that can't advance because one person keeps failing only widens the window; the
  per-stage lateness caps bound what that can send, and the ledger keeps everything else once-only.
- Log `windowFrom` and a `late` count (sends whose due date was before `today − catchUpDays`) on
  `stewardship-run`.

### Config

`stewardship.plan` gains, all required:

```json
"lapsedStatusValue": "Lapsed",
"lapsedDaysAfter": 7,
"lapsedMaxDaysAfter": 60,
"welcomeMaxDaysLate": 60,
"catchUpFrom": "2026-11-01"
```

and `plan.labels` gains `"lapsed": "Lapsed: 1 week after"`. `catchUpFrom` is used only while
there is no cursor row; production is the migration date, sandbox the day the sandbox block went on.
`catchUpDays` stays (the normal-day minimum window and the welcome 2 rule).

### The lapsed email

New `StageKey` `lapsed`, slug `lapsed`, campaign `membership-lapsed` (`utm_source=membership`,
`utm_medium=email`), same layout, button and footer as the renewals. `cycleKey` is Member Until, as
for renewals, so it goes once per membership term. The timeline entry and label write work as for
the other stages. `build-stewardship-emails.mjs` renders its preview with the rest.

**Draft copy for Felicia** (in her voice, reusing the renewals' shared paragraphs where they fit):

- **Subject:** We Miss You on the Road—Renew Your Support of SVBC
- **Preheader:** Your SVBC membership ended on {Member Until}. Renew today to keep safer streets moving forward.
- **Band:** "Safer streets don’t build themselves." / "Renew your support of SVBC"
- **Photo:** one of Felicia's 2026-11-30 originals not used by the renewals (her pick), cut to
  1120 px and hosted like the others.
- **Body:**

  > Thank you for standing with the Silicon Valley Bicycle Coalition. Your annual support of SVBC
  > ended on **{Member Until}**, and we’d love to keep you with us.
  >
  > Your last gift of **{Last Gift Amount}** helped advocate for protected bike lanes and safer
  > crossings, teach kids and adults to ride with confidence, and bring neighbors together on rides
  > across San Mateo and Santa Clara Counties.
  >
  > That work doesn’t pause. Cities across our region are deciding on budgets and street designs
  > right now, and a strong community of supporters is what lets SVBC show up for every one of
  > those decisions.
  >
  > **Your support today makes this work possible.** Renewing takes just a minute.
  >
  > [ Renew Your Gift Today ]
  >
  > *(panel)* **The Impact of Giving:** Explore Why Your Gift Matters … / Discover Donor Perks and Discounts …
  >
  > Already renewed? Thank you! Gifts by mail can take a few days to reach us, so please disregard
  > this note.
  >
  > Thank you for being part of the SVBC community and for helping create a Silicon Valley that
  > values, includes, and encourages bicycling for all purposes and all people. We’re grateful to
  > have you alongside us.

### Launch order

Two PRs (my call), so Felicia's approval of the lapsed copy doesn't hold up the catch-up:

1. **Catch-up**: the cursor, the new windows and welcome rule, `catchUpFrom`, the preview script.
2. **Lapsed email**: the stage, copy, label on both People boards and its config keys; merged once
   Felicia approves the copy, and by 2026-12-24 so the earliest November lapses (M + 60) still go.
   Because the lapsed stage ignores the cursor, nothing is lost by shipping it second.

The production launch on 2026-12-01 can go ahead unchanged: until this ships there is no cursor, and
once it ships with `catchUpFrom` 2026-11-01 the first run picks up everyone it missed, the ledger
keeping anyone from getting an email twice. The lapsed cap (60 days) means it should ship by
**2026-12-31**, or members who lapsed in early November age out. The renewal reminders missed in
November catch up only if their windows are still open when it ships.

Before the first production run with catch-up, count the backlog without sending:
`scripts/stewardship-preview.mjs --config config/svbc.json` (new, read-only: reads People, runs the
plan with the cursor or `catchUpFrom`, prints counts per stage and the number of runs at
`maxSendsPerRun`; no addresses, per `check-log-safety`). Not a `writes off` run, which would advance
the cursor and drop the backlog.

## Left to the builder

- Restructuring `planRenewal`/`planWelcome` around the table above; the stage order array gains
  `lapsed` after `renewalDayOf`.
- Reading `failed` rows with attempts < 3 for the cursor rule (a small query in
  `src/db/stewardshipSends.ts`).
- The preview script's shape, and its test.
- Tests: every example above as a plan test; cursor advance/hold for each run outcome; config
  validation for the new keys; split test unaffected (no new sink).
- Runbook updates: the sixth email and its label (both People boards), the catch-up rule, "pause
  with `send: false` or `hold`, never `off`", the preview step, and replacing "How it behaves at
  launch".
