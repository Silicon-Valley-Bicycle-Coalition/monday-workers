# Member email copy

The words of SVBC's six member emails, one file each. The `mailchimp-sync` Worker sends them; who
gets which email and when is on the staff page, `https://email.bikesiliconvalley.org/stewardship/emails`,
along with a preview of each.

| File | Email |
|---|---|
| `welcome-day-after.md` | Welcome: day after |
| `welcome-3-weeks.md` | Welcome: 3 weeks |
| `renewal-3-weeks.md` | Renewal: 3 weeks before |
| `renewal-1-week.md` | Renewal: 1 week before |
| `renewal-day-of.md` | Renewal: day of |
| `lapsed.md` | Lapsed: 1 week after (shares welcome 1's group-ride photo; David, 2026-12-01) |
| `signature.md` | The sign-off at the end of every email |

The greeting ("Dear Jordan," or "Dear Friend,"), the logo, photo frame, quote and footer with the
unsubscribe link are the same in every email and live in the code (`../emails.ts`).

## Changing an email

1. Open the file on GitHub and select the pencil icon ("Edit this file").
2. Change the words. Keep the layout marks below as they are.
3. Select **Commit changes…**, then **Create a new branch** and **Propose changes**. That opens a pull
   request for the developer to review.
4. Once it merges, the next morning's emails use the new words. Each email's **copy version** (on
   the staff page, and on every timeline entry in Monday) changes with it, so you can tell which
   version a person received.

The developer runs `node scripts/build-stewardship-emails.mjs` on the pull request to refresh the
previews in `docs/email-branding/stewardship/`; the checks fail until they match.

## The format

Each email file starts with its settings between two `---` lines:

```text
---
subject: Today, Your Support Moves Us Forward
preheader: Renew today for safer streets and better bike lanes.
campaign: membership-renewal-dayof
photo: bike-lane-riders-9f6661495819b00b.jpg
alt: People on bikes riding together through a green-painted bike lane.
headline: Want better bike lanes? Support SVBC!
subhead: (optional) a smaller line under the headline
---
```

- **subject**: the subject line. Plain text.
- **preheader**: the grey preview line inboxes show after the subject. Plain text, but it may name
  a value like `{{memberUntil}}` (the lapsed email does); no other formatting.
- **campaign**: the `utm_campaign` added to every link, so Google Analytics can tell the emails
  apart. Change it only with the person who reads those reports.
- **photo** and **alt**: the photo's file name in the email images bucket (the developer uploads a
  new one) and its description for people using screen readers.
- **headline** and **subhead**: the text in the gold band under the photo.

Then the body, in paragraphs separated by a blank line:

| Write | To get |
|---|---|
| `**words**` | **bold** |
| `[link text](https://bikesiliconvalley.org/page)` | a link (an `https://` address without `?`; tracking is added) |
| `{{lastGiftAmount}}` | the person's last gift, like $50.00 (welcome emails and the lapsed email) |
| `{{memberUntil}}` | the date their support runs through, like Jan 15, 2027 (renewal emails), or ended (the lapsed email) |
| `{{firstName}}` | their first name (blank if Monday has none, so prefer the greeting) |
| a line ending in `\` | a line break inside a paragraph |
| `::: panel Title` … `:::` | a sand-coloured box with a heading |
| `::: button [Renew Your Gift Today](https://…)` | the gold button |
| `::: postscript` … `:::` | small links after the quote |

Anything else is shown as typed. If a mark is wrong (an unknown `{{name}}`, a box not closed with
`:::`, a link with `?` in it), the checks on the pull request fail and name the file and the problem.
