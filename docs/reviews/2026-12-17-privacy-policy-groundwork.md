# Privacy policy: groundwork for the open items

Issue [#2](https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers/issues/2). This
covers four of the issue's open items: the advertising and demographics check, the access and
removal process, the DPA items and the Monday AI check. It builds on the
[2026-12-01 draft](2026-12-01-privacy-policy-draft.md) and the
[2026-11-03 review](2026-11-03-privacy-policy-review.md). It isn't a legal opinion. Deanna
approves the policy text; nothing here changes the published policy or any system.

Not covered here: the Salesforce political-field purge (needs an operator terminal) and Deanna's
approval.

## Summary

| # | Finding | What it means for the draft |
|---|---|---|
| 1 | The site loads the same ad and analytics tags the draft names, and no others | Site Usage text stands |
| 2 | The site also embeds services the draft doesn't mention (Funraise, a monday.com contact form, reCAPTCHA, Google Translate and others) | Add one sentence and link the public tracker list |
| 3 | The "Your Privacy Choices" panel describes ad measurement only; the draft also describes retargeting | Make the two say the same thing |
| 4 | The website footer and the member portal both link the policy on **Box**, not Google Drive | The "update the Drive file in place" plan doesn't keep the links working |
| 5 | `monday-backup` keeps every snapshot **indefinitely** | The draft's "backups are deleted on their own schedule" isn't true |
| 6 | Seven vendors have no public DPA, or one that has to be signed or switched on | Admin and request steps, listed below |
| 7 | Monday's DPA gives **7 days** to object to a new sub-processor, and notices come only to subscribers | Name a staff recipient and subscribe |
| 8 | Monday AI doesn't train on customer data, but a **shared agent** can hand private-board data to members who can't open that board | Turn AI off as decided, or at least never share an agent that reaches Wealth Screening |

The access and removal process is drafted as a runbook:
[`docs/runbooks/privacy-requests.md`](../runbooks/privacy-requests.md).

## 1. Advertising and demographics check

**Sources:** the live `tracker-list` scan (`bikesiliconvalley.org/privacy/trackers.json`,
scanned 2026-12-14 23:37 UTC, 40 pages, no failed pages, nothing unreviewed), and the homepage
read in a browser on 2026-12-17.

**Tracking tags found, all already named in the draft's Site Usage text:**

| Vendor | Tag ID | In the draft |
|---|---|---|
| Google Analytics 4 | `G-2LL402KZR6` | Yes ("analytics services from Google") |
| Google Ads | `AW-643356592` | Yes |
| Meta Pixel | `1083265620371606` | Yes |
| Reddit Pixel | `a2_h5hpwzepst6n` | Yes |
| Mailchimp (Connected Sites) | none | Yes |
| Cloudflare Web Analytics | none | Yes |
| Squarespace analytics | none | Yes |

No TikTok, LinkedIn, X, Bing, Hotjar or Clarity tag was found. The footer's TikTok and LinkedIn
icons are plain links to SVBC's profiles, not tags.

**Services the site embeds that the draft doesn't mention.** Each one receives the visitor's IP
address and browser details, and the form ones receive what people type:

| Service | Where | What it gets |
|---|---|---|
| Funraise | Donation and membership forms | Everything a donor enters, payment included |
| monday.com forms | `/about/contact` | The contact form's fields go straight to monday |
| Google reCAPTCHA | Squarespace forms | Browser and behaviour signals |
| Google Translate, Programmable Search, Fonts | Site-wide | Page requests; translated page text |
| Events Calendar (eventscalendar.co) | `/events`, `/learn-ride/group-rides`, `/biketivism/take-action` | Page requests |
| Canva | `/events/btwd` | Page requests |
| Candid (GuideStar) | Footer seal | Page requests |

The public list at `bikesiliconvalley.org/privacy/trackers` already names all of these and is
rebuilt weekly. **Suggested addition to Site Usage**, so the policy doesn't need editing for each
new embed:

> Some parts of our website are provided by other companies, such as our donation forms
> (Funraise), our contact form (monday.com), spam protection (Google reCAPTCHA), translation and
> search (Google) and our events calendar. They receive your IP address and the information you
> enter in their forms. A current list of the services and tracking tools on our website is at
> bikesiliconvalley.org/privacy/trackers.

(The tracker list's own README still lists two go-live steps: the Squarespace shell page at
`/privacy/trackers-shell`, and the link from the policy. The JSON route works now.)

**The opt-out panel.** "Your Privacy Choices" is in the footer and opens a panel (checked
2026-12-17) that says: "We use Meta, Reddit and Google Ads to see how our outreach ads perform.
You can turn that off for this browser. Donations, the rest of the site and our basic visit counts
aren't affected." The draft policy also says the tags let SVBC "show our ads to people who have
visited our site". Either the panel should mention retargeting too, or, if SVBC doesn't run
retargeting audiences, the draft's clause should go (bracket 3 in the draft already allows for
this).

**Not verified:** that the ad tags actually stop loading after "Turn off ad tracking". The
browser used here can't see network requests. A one-time check in Chrome DevTools (Network tab,
filter `facebook|reddit|googleadservices|doubleclick`, before and after the button) would settle
it.

**Demographics.** The draft already cuts "analyze demographic information". The one remaining
place it could still be true is GA4: if **Google signals** is on (GA4 Admin › Data collection and
modification › Data collection), GA4 reports age, gender and interests from signed-in Google
users. Someone with GA4 admin access should check it. If it's on, either turn it off or add
"including general demographic and interest reports from Google" to the analytics sentence.

**Where the policy is linked.** The website footer links
`siliconvalleybicyclecoaliti.box.com/s/1diy…` and the member portal links the same Box share
(`member-portal/src/views.ts:16`, `ORG_PRIVACY_POLICY_URL`). The 12-01 draft says the policy
"stays a file in Deanna's Google Drive … update that file in place so the website and portal
links keep working". Both links point at Box, so updating a Drive file won't change what people
see. Whoever publishes needs to update the Box file in place (staff, not Claude: SVBC doesn't
allow Claude on Box), or change both links in the same step. Moving the portal's URL into
`member-portal/config/svbc.json` (review finding 8) would make the second option a config change.

## 2. Access and removal requests

Drafted as a staff runbook: [`docs/runbooks/privacy-requests.md`](../runbooks/privacy-requests.md).
It lists every place a person's data lives, what to do in each for "see", "correct", "stop
fundraising" and "remove", and how to log the request.

Two facts from writing it that change the draft policy:

- **Backups are kept indefinitely.** `monday-backup` writes an encrypted snapshot to Google Drive
  every night and keeps all of them (`monday-backup/README.md`, "Retention"). So "backups are
  deleted on their own schedule" in the draft's Your Choices section isn't true. Either set a
  retention period for snapshots (for example, keep dailies for 90 days and one per month for
  seven years), or reword:
  > We may keep some records, such as gift receipts, as long as the law requires. Removed
  > information may remain in encrypted backups, which we don't use for fundraising and don't
  > restore except to recover from a failure.
- **Deleting a person doesn't stop them coming back.** Funraise, Eventbrite, Benevity, Mailchimp
  and the member portal all create or update People items. A deleted person who gives again, or
  is in a Benevity file, reappears. The runbook keeps a short suppression record for each
  removal; Deanna should agree that, because it means keeping a name and email after a removal
  request.

Decisions for Deanna, also listed in the runbook: who answers requests, whether 30 days is right,
and whether to keep the suppression record.

## 3. Vendor data processing agreements

Read on each vendor's own site on 2026-12-17. "Where SVBC's copy is" is unknown for every row:
nobody has recorded which agreements SVBC accepted or signed. Suggested home: one Google Drive
folder, "Vendor DPAs", with a PDF of each agreement as accepted and the date.

| Vendor | Agreement | How it applies | Sub-processor notices and objection window | Action |
|---|---|---|---|---|
| monday.com | [DPA](https://monday.com/terms/dpa), updated 2023-12-20 | Part of the terms; DocuSign version offered | Only to subscribers of [the list](https://monday.com/terms/subprocessors); **7 days** to object; if unresolved in 30 days, the only remedy is to end the service | Subscribe a staff address; record each notice's deadline |
| Cloudflare | [DPA v6.4](https://www.cloudflare.com/cloudflare-customer-dpa/), effective 2026-04-03 | Part of the self-serve agreement | [List](https://www.cloudflare.com/gdpr/subprocessors/); 30 days' notice; 10 days to object | Subscribe for notices |
| Mailchimp (Intuit) | [DPA](https://mailchimp.com/legal/data-processing-addendum/), effective 2024-09-26 | Part of the terms; California terms in Annex C | [List](https://mailchimp.com/legal/subprocessors/); email notice only if opted in | Opt in to notices |
| Funraise | **No DPA found**; Terms point to Funraise's own [privacy policy](https://www.funraise.org/about/privacy-policy) | n/a | No list | Ask Funraise for a DPA |
| Eventbrite | "DPA for Organizers" exists, but its pages redirected and **couldn't be read** | Not confirmed | Not confirmed | Read it signed in as the organizer account |
| QuickBooks Online (Intuit) | [QBO DPA, US and Canada](https://www.intuit.com/legal/terms/en-us/quickbooks/qbo-data-processing/), effective 2025-01-13 | Part of the terms | No public list or window | None; note Intuit acts as its own controller for analytics and marketing |
| Benevity | Causes Portal Terms (Jan 2024) for charities; the client DPA is for companies | Click-accepted by the Causes profile owner | None | Note: the Causes Terms put confidentiality and breach-notice duties on SVBC |
| Google Workspace and Google Cloud | [Cloud Data Processing Addendum](https://cloud.google.com/terms/data-processing-terms) | **Opt-in:** Admin console › Account › Account settings › Legal and compliance › Security and Privacy Additional Terms › Review and accept | 30 days' notice; object by ending within 90 days | Check it's accepted in SVBC's Admin console |
| Google Maps Platform | No processor DPA: Maps is a controller service ([list](https://business.safety.google/services/)) | Controller terms | n/a | None; geocoding sends addresses to Google as a controller |
| Google Analytics and Google Ads | [Ads Data Processing Terms](https://business.safety.google/adsprocessorterms); conversion tracking and remarketing are under [controller terms](https://business.safety.google/adscontrollerterms) | Accepted in each product's admin settings | 30 days' notice | Check acceptance in GA4 and Google Ads; consider Restricted Data Processing |
| Meta Pixel | Business Tools Terms; Meta's legal pages **couldn't be read** | Accepted at pixel setup | Not found | Meta is a controller by default; Limited Data Use (`dataProcessingOptions`) makes it a processor for California visitors |
| Reddit Pixel | **No Reddit terms page found** | Not confirmed | Not found | Check in Reddit Ads settings |
| Squarespace | [DPA](https://www.squarespace.com/dpa), effective 2026-07-15 | Part of the terms | List only on request; no window | None |
| Zoom (Phone) | [US State Law Privacy Addendum](https://www.zoom.com/en/trust/us-privacy-addendum/); global DPA not read | Supplements the terms | [List](https://www.zoom.com/en/trust/subprocessors/); 15 business days to object | Subscribe for notices |
| Slack | [DPA](https://slack.com/terms-of-service/data-processing) | **Must be signed** (PDF form) | [List](https://slack.com/slack-subprocessors) | Low priority: Slack receives the Workers' sync alerts |
| Salesforce (retained org) | [DPA, April 2026](https://www.salesforce.com/wp-content/uploads/sites/4/documents/legal/Agreements/data-processing-addendum.pdf) | **Must be signed** and emailed to Salesforce | 30 days to object | Sign it, or let it go when the org is closed; the org holds Windfall and political fields |
| Double the Donation | No DPA; an [Information Protection and Security Standards](https://doublethedonation.com/ipss/) schedule, updated 2025-07-25 | Part of the contract | No list (hosted on Azure) | Ask for a DPA, if staff want one |
| Windfall | **No DPA found**; says data is "permanently purged" when a subscription ends | n/a | No list | Ask Windfall to confirm in writing that SVBC's uploaded records were deleted |
| Box | DPA available on request through [box.com/gdpr](https://www.box.com/gdpr) | Request to sign | [List](https://www.box.com/legal/subprocessors) | Staff step (Claude doesn't use Box) |
| US Census geocoder | No DPA; a public government service | n/a | n/a | None |

**Staff recipient for sub-processor notices.** The shortest windows are monday (7 days),
Cloudflare (10 days) and Zoom (15 business days). A notice that reaches only a volunteer, or
nobody, lapses in a week. Suggested: subscribe one staff role address (not a person's own inbox)
to monday, Cloudflare, Mailchimp and Zoom, and have it forward to the IT volunteer.

## 4. What monday AI does with donor data

From monday's public docs, read 2026-12-17. Page summaries came through a fetch tool, so check
the exact wording on the page before quoting it in the policy.

- **Which features send board data to a model:** AI Blocks (AI columns and automations),
  sidekick, Agents, AI in Workdocs, the formula builder, the CRM email assistant, the AI
  notetaker and the MCP server
  ([AI feature catalog](https://support.monday.com/hc/en-us/articles/24047211522194-AI-Feature-Catalog),
  updated 2026-12-11). The [AI sub-processor list](https://monday.com/l/uncategorized/ai-sub-processors-in-depth-information/)
  says the model providers process "Boards data".
- **Who processes it:** model providers AWS, Google Cloud, Microsoft (Azure OpenAI), OpenAI,
  Anthropic and Nebius, plus Snowflake (stores AI inputs and outputs, EU), LangChain
  (observability, EU), Tavily and Exa (web search), Recall.ai (call recording), Vapi and
  ElevenLabs (voice), Lakera (AI security), Cloudflare and TypeSafe AI. Region: monday says AI
  follows the account's data region, but most entries give no hosting location.
- **Training:** "monday.com does not use Customer Data and/or Content to train artificial
  intelligence models" ([AI Terms](https://monday.com/l/legal/ai/) §6, updated 2026-05-05).
- **Retention:** model providers are under zero-data-retention commitments, except that some
  models can keep inputs and outputs for 30 days for abuse monitoring "if enabled" in Admin
  settings ([AI FAQ](https://support.monday.com/hc/en-us/articles/23227256685842-AI-FAQs),
  updated 2026-12-08). monday itself may read AI usage and interaction data for up to 60 days;
  an admin can opt out by writing to monday's AI support.
- **Turning it off:** Administration › AI Governance › Settings › "Enable monday AI"
  ([AI Permissions](https://support.monday.com/hc/en-us/articles/30934592475410-AI-Permissions),
  updated 2026-12-11). An older page gives Administration › Customization › Features. Finer
  controls (by role, agent type or workspace) are Enterprise only; there's no per-board switch.
  External AI access over MCP is a separate switch: Administration › AI governance › AI
  permissions › AI Connectors. No page says whether AI is on by default.
- **Permissions:** sidekick and MCP act with the user's own access. **Shared agents don't:** an
  agent runs with its owner's access, and anyone it's shared with gets answers from everything
  the agent can read, private boards included. monday shows a "Review private content" step
  before sharing ([Run and manage your AI agents](https://support.monday.com/hc/en-us/articles/38411316441874-Run-and-manage-your-AI-agents),
  updated 2026-12-06). One of the three Wealth Screening staff could share an agent that lets any
  member read wealth estimates.
- **Terms:** SVBC is "solely responsible" for its use of monday AI, including any notices or
  consents. The AI Terms bar using it to infer sensitive attributes, or for automated profiling
  that "may significantly impact individual rights" without human oversight. Scoring donors on
  wealth-screening data with an AI column would come close.

**What this means.** The 2026-11-20 decision stands: check the switch, and if nobody relies on AI,
turn it off at the account level. That's an admin step in monday (dwk or another account admin).
If AI stays on:

- don't run AI Blocks or agents on the Wealth Screening board, and never share an agent that can
  read it;
- turn off the external AI Connectors switch unless an MCP client is in use (this repo's Workers
  use API tokens, not MCP);
- add monday's AI providers to the "service providers" wording only in general terms, as the draft
  already does; don't name them, since the list changes every few months.

## Suggested edits to the 2026-12-01 draft

For Deanna's review alongside the draft; the draft file itself is unchanged.

1. **Site Usage:** add the embedded-services paragraph in section 1, with the link to
   `/privacy/trackers`.
2. **Site Usage:** match the ad sentence to the "Your Privacy Choices" panel (retargeting in both,
   or in neither).
3. **Your Choices:** replace "backups are deleted on their own schedule" with the backup sentence
   in section 2, unless a snapshot retention period is set first.
4. **Publishing:** update the Box file in place, or change both the footer link and
   `member-portal`'s `ORG_PRIVACY_POLICY_URL` together.
