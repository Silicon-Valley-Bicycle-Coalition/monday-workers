#!/usr/bin/env node
// Prefixes read-only column titles so staff know not to edit them:
//   🔒  a Worker writes or recomputes this column; a hand edit is overwritten (or breaks a lookup)
//   📜  history loaded once from Salesforce; nothing updates it, keep it as the audit record
//
// Code never sees the marker: every title lookup goes through scripts/lib/column-titles.mjs
// (bareTitle), so Workers, configs and the idempotent setup scripts keep naming the bare title.
// Renaming keeps the column id and its values (change_column_title), so nothing else moves.
//
// It also gives each marked column a description (COLUMN_DESCRIPTIONS below; GitHub #297): what
// writes a 🔒 column, from what and when, and where to edit instead. A description is set only when
// it is empty or holds text this repo's tooling wrote (EARLIER_DESCRIPTIONS); text a person wrote is
// left alone and printed as "description differs" for someone to reconcile by hand.
//
//   # dry run (default): print the renames and descriptions, listed columns a board lacks, and stray markers
//   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 123
//   # a sandbox workspace whose boards are named "People (Sandbox)" etc.
//   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 456 --suffix " (Sandbox)"
//   # apply, then re-read and confirm
//   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 123 --apply
//   # undo: strip every marker from the listed boards (descriptions are left as they are)
//   MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace 123 --remove --apply
//
// Rename both People boards in the same run (the list below marks them identically): Monday's
// move_item_to_board maps connect columns by title, and people-reclassification compares titles
// across the two boards (it ignores markers, Monday does not). A "not on board" line for only one of
// them means moves are stopped: run people-reclassification/scripts/match-people-columns.mjs.
//
// --apply retries each rename and description on a transient Monday failure (a 5xx, throttling, or
// the HTTP-200 DOWNSTREAM_SERVICE_ERROR that stopped the first production run on 2026-11-02, after
// 109 of 160), logs each as it lands, and if one still fails stops with how many landed. Re-running
// is always safe: the plan is re-read, so only still-unmarked columns are renamed and only empty or
// earlier descriptions are set.
//
// Exit 0: nothing left to rename or describe. Exit 1: --apply left a column unrenamed or
// undescribed. Exit 2: usage or API error, including a write that failed after retries. Dry run
// writes nothing; --apply writes only change_column_title and change_column_metadata (description).

import { fileURLToPath } from 'node:url';
import { MONDAY_API_VERSION } from '../monday-backup/src/monday/graphql.ts';
import { LOCKED, HISTORY, bareTitle, markedTitle } from './lib/column-titles.mjs';
import { WINDFALL_TITLES } from './lib/windfall-board.mjs';

const API_URL = 'https://api.monday.com/v2';
const PAGE_SIZE = 100;
const MAX_PAGES = 20;

// Board name (without environment suffix) → bare titles. Only columns where a staff edit is
// clearly wrong are listed; columns staff also fill by hand (Donations Amount/Date/Status, emails,
// Payment Method) stay unmarked even where a Worker writes them on its own items.
const OWNER_ROLLUPS = [
  'Gift Ledger (JSON)', 'Lifetime Giving', 'Gift Count', 'First Gift', 'This Year Amount',
  'This Year Count', 'Last Year Amount', 'Last Year Count', 'Largest Gift', 'Smallest Gift',
  'Average Gift', 'Last Gift Date', 'Last Gift Amount', 'Donor Level',
];
const MEMBERSHIP = [
  'Membership Status', 'Membership Tier', 'Member Since', 'Member Until', 'Current Term Start',
  'Member Type', 'Lapse Count', 'Last Lapsed',
];
const SALESFORCE = ['Salesforce ID', 'Salesforce Debug'];
const PEOPLE = {
  locked: [...OWNER_ROLLUPS, ...MEMBERSHIP, 'Organizational Giving', 'Has Active Recurring Gift', 'Funraise Profile', 'Promoted On',
    'DTD Company ID', 'DTD Company', 'DTD match link',
    // mailchimp-sync's consent sync (2026-11-16) sets these from Mailchimp.
    'Personal Email Consent', 'Household Email Consent',
    // mailchimp-sync's Journey send log and Mailchimp Profile link (2026-11-18).
    'Last Journey Email', 'Mailchimp Profile',
    // Its Email Preferences link, which the stewardship Sequences link to (2026-11-20).
    'Email Preferences',
    // mailchimp-sync's daily stewardship labels, which start the Monday Sequences (2026-11-19).
    'Stewardship Email',
    // zoom-phone-sync's date of the last answered call or text (GitHub #51).
    'Last Phone Contact'],
  history: [...SALESFORCE, 'Salesforce Owner'],
};

export const MARKED_COLUMNS = {
  'People': PEOPLE,
  'People (Historical)': PEOPLE,
  // Wealth screening moved off People on 2026-11-06 (docs/runbooks/windfall-private-board.md).
  // Loaded once from Windfall, whose subscription has ended, so all 11 are history.
  'Wealth Screening': { locked: [], history: [...WINDFALL_TITLES] },
  'Organizations': { locked: OWNER_ROLLUPS, history: [...SALESFORCE, 'Salesforce Owner'] },
  'Donations': {
    locked: ['Funding Stream', 'Gift Size', 'Fiscal Quarter', 'Gift Fiscal Year', 'Matched By Company', 'Funraise ID',
      'Eventbrite Order ID', 'Benevity Transaction ID', 'Match Status', 'DTD Status (raw)', 'Match Company',
      'Sent to DTD', 'Match Prompt Sent', 'Contacts'],
    history: [...SALESFORCE, 'Salesforce Owner', 'Finance Class', 'Revenue Code', 'Sponsorship Cycle',
      'Fee Covered', 'In-Kind Value', 'In-Kind Category', 'Soft Credit',
      // The typed Payment Method before the Status column (2026-12-18). Archived gifts can't be
      // written, so their method stays only here.
      'Payment Method (old text)'],
  },
  // Contacts is written by contact-roles from the Affiliations board; a hand edit is overwritten.
  // Only boards whose names are in the workspace are touched, so an environment that lacks one
  // (the sandbox has no BP Request Form, say) just skips it.
  'Sponsorships': { locked: ['Contacts'], history: [] },
  '2027 PROSPECTING - Sponsorships': { locked: ['Contacts'], history: [] },
  'Grants & Contracts': { locked: ['Contacts'], history: [] },
  'BP Request Form': { locked: ['Contacts'], history: [] },
  'Bike Education Lifecycle Tracker': { locked: ['Contacts'], history: [] },
  'Leads': { locked: ['Contacts'], history: [] },
  'Matching Gift Program': {
    locked: ['Fiscal Year', 'Screened', 'Employer identified', 'Eligible', 'Submitted', 'Matches paid',
      'Match dollars', 'Matched gift dollars', 'New matching companies', 'First-time matched donors', 'As of',
      'DTD data from'],
    history: [],
  },
  // mailchimp-sync's daily results board (docs/runbooks/member-email-results.md). Bounce rate and
  // Unsubscribe rate are Monday formulas, so nothing writes them and they carry no marker.
  'Member Email Results': {
    locked: ['Email', 'Month', 'Sent', 'Bounced', 'Reported as spam', 'Unsubscribed', 'Renewed', 'Gave a gift',
      'Attended an event', 'Gift total', 'Google Analytics', 'Updated'],
    history: [],
  },
  'Recurring Gifts': {
    locked: ['Funraise ID', 'Installment Amount', 'Annualized Value', 'Frequency', 'Status',
      'Next Payment', 'Designation', 'Company Match', 'Match Employer'],
    history: [...SALESFORCE, 'Pledge Amount', 'Received Amount'],
  },
  'Affiliations': {
    // Proposed status is written by impact-attribution on each Draft it proposes.
    locked: ['Attributed Giving', 'Attributed Gift Count', 'Last Attributed Gift', 'Proposed status', 'Work Email Consent'],
    history: SALESFORCE,
  },
  'Annual Giving Summary': {
    locked: ['Fiscal Year Ending', 'Total Received', 'Gift Count', 'By Gift Type', 'Restated'],
    history: [],
  },
  'Pledge to Ride': {
    locked: ['Eventbrite Attendee ID', 'Year', 'Status', 'Pledge Date', 'Email', 'Details', 'Zip', 'County', 'Days Pledged',
      'Rider Type', 'Heard About It', 'Who Asked', 'Contact Consent', 'Other Answers'],
    history: [],
  },
  'Events': { locked: ['Eventbrite ID', 'Send event email', 'Registrants', 'Grant'], history: [...SALESFORCE, 'Funraise Event ID', 'Tickets Sold'] },
  'Event Registrations': {
    locked: ['Eventbrite Attendee ID', 'Attendee Phone', 'First Name', 'Class Date', 'Class Day', 'Class Location', 'Registrants link', 'Home Zip', 'Home County', 'Heard About It'],
    history: [...SALESFORCE, 'Ticket Type', 'Ticket Amount', 'Deductible Amount', 'Payment'],
  },
  // Type, Start and End stay editable: whoever runs an appeal fills them in on its new item (GL#82).
  'Campaigns': { locked: [], history: [...SALESFORCE, 'Salesforce Owner', 'Active'] },
  // Hours is unmarked (#182): eventbrite-sync fills it once on Completed sign-ups, and staff corrections stay.
  'Volunteers': { locked: ['Eventbrite Listing', 'Eventbrite Attendee ID', 'Attendee Name', 'Attendee Email', 'Shift', 'Phone Number', 'Shift Time'], history: [...SALESFORCE, 'Job', 'Date', 'Status', 'Historical', 'Volunteer'] },
  'Activities': { locked: [], history: [...SALESFORCE, 'Owner'] },
  // Written only by sponsor-outreach's Build list button. Companies and Recipients stay editable:
  // Martha trims them by hand, and Build list warns before it overwrites her edits.
  'Sponsor Outreach': { locked: ['No Contact', 'Excluded', 'Built'], history: [] },
};

// Column descriptions (GitHub #297). The 🔒 alone didn't stop a staff member typing into Contacts on
// 2026-12-02, and Monday's column permissions don't bind board owners, so every 🔒 column also gets a
// description (staff see it on hovering the title): what writes it, from what, when, and what happens
// to a hand edit, with where to make the change instead when staff have somewhere. Facts come from
// each Worker's README and code; keep them true when a Worker changes. Board name → bare title →
// text. A test holds every `locked` entry above to having one here.
const ROLLUP = 'Computed automatically from Donations by the donation-rollups integration. Edits are overwritten.';
const OWNER_ROLLUP_DESCRIPTIONS = {
  ...Object.fromEntries(OWNER_ROLLUPS.map((t) => [t, ROLLUP])),
  'Donor Level': `Leadership ($5,000+ lifetime), Major ($500+ lifetime or a single gift of $200+), or Donor. ${ROLLUP}`,
};
const FROM_MEMBERSHIP = 'Set by the donation-rollups integration from qualifying gifts and volunteer hours.';
const MEMBERSHIP_DESCRIPTIONS = {
  'Membership Status': 'Active or Lapsed; blank for people who have never been members. Flips to Lapsed ' +
    `automatically when Member Until passes. ${FROM_MEMBERSHIP} Edits are overwritten.`,
  'Membership Tier': 'Member, or Lifetime for lifetime members (a single qualifying gift of $1,000 or more). Set by ' +
    'the donation-rollups integration. It never downgrades, so a Lifetime set by hand is kept.',
  'Member Since': `When this person first became a member. ${FROM_MEMBERSHIP} It only moves earlier, so an earlier ` +
    'date set by hand is kept.',
  'Member Until': 'When the current membership ends: 13 months after the latest qualifying gift or volunteer ' +
    'activity; blank for Lifetime. Set by the donation-rollups integration. It only moves later, so a later date ' +
    'set by hand (a comp) is kept.',
  'Current Term Start': `When the current unbroken membership began. ${FROM_MEMBERSHIP} Edits are overwritten.`,
  'Member Type': 'New, Continuing or Lapsed renewal, worked out from Current Term Start and earlier lapses. Set by ' +
    'the donation-rollups integration on each gift and nightly. Edits are overwritten.',
  'Lapse Count': `How many earlier memberships lapsed before the current one. ${FROM_MEMBERSHIP} Edits are overwritten.`,
  'Last Lapsed': `When the last earlier membership ended; blank when Lapse Count is 0. ${FROM_MEMBERSHIP} ` +
    'Edits are overwritten.',
};
const mailchimpConsent = (often) => `Set ${often} by the mailchimp-sync integration from Mailchimp. Change the subscription ` +
  'in Mailchimp, not here. Edits are overwritten.';
const MAILCHIMP_CONSENT = mailchimpConsent('every 6 hours');
const IMPORT_CONSENT = 'Mailchimp subscription state for that address, loaded from Mailchimp (the consent system of ' +
  'record), not Salesforce. Consent belongs to the address, so the two columns can differ.';
// The People columns a Worker writes on People and nowhere else: People (Historical) only keeps the
// value a person had when they were last on People.
const PEOPLE_ONLY = {
  'DTD Company': ['The employer Double the Donation found for this donor.', 'dtd-sync'],
  'Last Journey Email': ['Date of the latest Mailchimp Customer Journey email delivered to this person.', 'mailchimp-sync'],
  'Mailchimp Profile': ["Opens this person's contact in Mailchimp.", 'mailchimp-sync'],
  'Email Preferences': ["This person's page on Mailchimp's preferences form, where they can unsubscribe or " +
    'untick Renewal Reminders.', 'mailchimp-sync'],
  'Stewardship Email': ['The last membership email (welcome, renewal reminder or lapsed) sent to this person; it ' +
    'decides which one is due next.', 'mailchimp-sync'],
  'Last Phone Contact': ['Date of the latest answered Zoom Phone call or text between staff and this person.', 'zoom-phone-sync'],
};
const mailchimpProfile = (often) => `${PEOPLE_ONLY['Mailchimp Profile'][0]} Kept ${often} by the mailchimp-sync ` +
  'integration from Mailchimp, and cleared when the address leaves the audience. Edits are overwritten.';
const emailPreferences = (often) => `${PEOPLE_ONLY['Email Preferences'][0]} Kept ${often} by the mailchimp-sync ` +
  'integration from Mailchimp. Edits are overwritten.';
const PEOPLE_DESCRIPTIONS = {
  ...OWNER_ROLLUP_DESCRIPTIONS,
  ...MEMBERSHIP_DESCRIPTIONS,
  'Organizational Giving': 'Total of the gifts this person drove for the organizations they are affiliated with ' +
    '(gifts whose Acting for names one of their affiliations). Recomputed by the donation-rollups integration ' +
    'whenever one of those gifts changes. Edits are overwritten.',
  'Has Active Recurring Gift': 'Checked while this person has an Active item on Recurring Gifts. Set nightly by the ' +
    'donation-rollups integration; edits are overwritten. The Postal appeal list leaves these donors out.',
  'Funraise Profile': "The donor's supporter record in Funraise. Set at migration, or by the funraise-sync " +
    'integration when an online gift creates the person; funraise-sync matches online gifts to People by it. ' +
    "Don't edit it.",
  'Promoted On': 'The day this person was last promoted with Promote to People. Written by the ' +
    'people-reclassification integration, and counted as activity when it decides who stays on People. To bring ' +
    'someone back, set Promote to People to Promote instead of editing this date.',
  'DTD Company ID': "Legacy: a Double the Donation company id from an earlier dtd-sync build. DTD's export no " +
    'longer carries it, so nothing writes it now. Reference only.',
  'DTD match link': "Legacy: a link to this donor in Double the Donation from an earlier dtd-sync build. DTD's " +
    'export no longer carries it, so nothing writes it now. Reference only.',
  'Personal Email Consent': `${IMPORT_CONSENT} ${MAILCHIMP_CONSENT}`,
  'Household Email Consent': `${IMPORT_CONSENT} ${MAILCHIMP_CONSENT}`,
  'DTD Company': `${PEOPLE_ONLY['DTD Company'][0]} Written by the dtd-sync integration from the weekly DTD export ` +
    'staff drop on the DTD Sync board. Edits are overwritten.',
  'Last Journey Email': `${PEOPLE_ONLY['Last Journey Email'][0]} Written hourly by the mailchimp-sync ` +
    "integration's Journey send log, when that is on. Edits are overwritten.",
  'Mailchimp Profile': mailchimpProfile('every 6 hours'),
  'Email Preferences': emailPreferences('every 6 hours'),
  'Stewardship Email': `${PEOPLE_ONLY['Stewardship Email'][0]} Set by the mailchimp-sync integration's daily run ` +
    "when it sends one, and cleared when the person renews. Don't edit it: a change can skip an email or send one " +
    'again. To stop these emails, tick Member Emails Off.',
  'Last Phone Contact': `${PEOPLE_ONLY['Last Phone Contact'][0]} Moved forward by the zoom-phone-sync integration ` +
    "with each new one, from Zoom Phone. Don't edit it.",
};
const PEOPLE_HISTORICAL_DESCRIPTIONS = {
  ...PEOPLE_DESCRIPTIONS,
  ...Object.fromEntries(Object.entries(PEOPLE_ONLY).map(([title, [lead, worker]]) => [title,
    `${lead} The ${worker} integration keeps it on People only; here it holds the value from when this person ` +
    "was last on People. Don't edit it."])),
};
const contactsDescription = (role, orgColumn, often = 'hourly') => `People with the ${role} role at the organization in ${orgColumn}: ` +
  `written ${often} by the contact-roles integration from Current affiliations on the Affiliations board. ` +
  "To change who's listed, edit SVBC Roles on the person's affiliation. Edits are overwritten.";
// contact-roles' rule for these boards is off (contact-roles/README.md, "Which boards are on"; Leads
// left its config on 2026-12-10), so nothing writes their Contacts now; the column is held for it.
const reservedContacts = (rolePhrase) => `Kept for the contact-roles integration, which lists the people with ${rolePhrase} ` +
  "at this item's organization, from Current affiliations on the Affiliations board, while its rule for this board " +
  "is on (it is off now). To change who's listed, edit SVBC Roles on the person's affiliation, not this column.";
const FUNRAISE_SUBSCRIPTION = 'Updated by the funraise-sync integration whenever the subscription changes in ' +
  'Funraise (checked hourly). Edits are overwritten.';
const FROM_EVENTBRITE = 'Written by the eventbrite-sync integration from Eventbrite each time the attendee changes ' +
  'there. Edits are overwritten.';
const EVENTBRITE_ATTENDEE_ID = 'The Eventbrite attendee behind this item. The eventbrite-sync integration uses it to ' +
  "keep the item in step with Eventbrite. Don't edit it.";
const PLEDGE = `From this pledge's Eventbrite attendee and answers. ${FROM_EVENTBRITE}`;
const MATCHING_GIFT_PROGRAM = 'Recomputed nightly by the dtd-sync integration from Donations and the latest Double ' +
  'the Donation export, one item per fiscal year. Edits are overwritten.';
const EMAIL_RESULTS = 'Recomputed daily by the mailchimp-sync integration from its membership email sends, Donations ' +
  'and Event Registrations, for this month and the six before it. Edits are overwritten.';
const ANNUAL_SUMMARY = 'Written by the donation-rollups integration from its gift ledger when a fiscal year closes ' +
  "(July 15), and rewritten, with Restated stamped, if that year's totals change. Don't edit it.";
const ATTRIBUTED = 'From the gifts made on behalf of this affiliation (gifts whose Acting for names it). Recomputed by ' +
  'the donation-rollups integration whenever one of those gifts changes. Edits are overwritten.';

const BUILD_LIST = 'Written by the sponsor-outreach integration each time someone presses Build list. Edits are overwritten.';

export const COLUMN_DESCRIPTIONS = {
  'Sponsor Outreach': {
    'No Contact': 'Companies on this list with nobody to email: no Current sponsor contact with a work email and ' +
      `consent. ${BUILD_LIST}`,
    'Excluded': 'Who Build list left out and why (Do Not Solicit, no work email, unsubscribed), and a build check ' +
      `line it uses to spot hand edits to Companies or Recipients. ${BUILD_LIST}`,
    'Built': `The day Build list last filled this list. ${BUILD_LIST}`,
  },
  'People': PEOPLE_DESCRIPTIONS,
  'People (Historical)': PEOPLE_HISTORICAL_DESCRIPTIONS,
  'Organizations': OWNER_ROLLUP_DESCRIPTIONS,
  'Donations': {
    'Funding Stream': 'Which line of revenue the gift belongs to (individual giving, membership, sponsorship, ' +
      'grant…). Set nightly by the donation-rollups integration from Gift Type, Amount, and Date. Edits are overwritten.',
    'Gift Size': 'The size band of the gift amount, for reporting. Set nightly by the donation-rollups integration ' +
      'from Gift Type, Amount, and Date. Edits are overwritten.',
    'Fiscal Quarter': 'The July–June fiscal quarter the gift date falls in, e.g. FY26 Q2. Set nightly by the ' +
      'donation-rollups integration from Gift Type, Amount, and Date. Edits are overwritten.',
    'Gift Fiscal Year': 'The fiscal year the gift date falls in, e.g. FY2026. Set nightly by the donation-rollups ' +
      'integration from Gift Type, Amount, and Date. Edits are overwritten.',
    'Matched By Company': "The matching company's name, copied nightly from Matched By by the donation-rollups " +
      'integration so charts can group matching gifts by company. Change Matched By instead. Edits are overwritten.',
    'Funraise ID': 'The transaction in Funraise. Blank for non-Funraise gifts. Set by the funraise-sync integration, ' +
      "which finds the gift by it so a transaction is never entered twice. Don't edit it.",
    'Eventbrite Order ID': 'The Eventbrite order behind an Event Ticket gift, set by the eventbrite-sync integration ' +
      '(and carried over from Salesforce on migrated tickets) so an order is never entered twice. Don\'t edit it.',
    'Benevity Transaction ID': 'Set by the benevity-import integration so a Benevity report row is never entered ' +
      "twice. Blank on migrated history. Don't edit it.",
    'Match Status': "Double the Donation's matching-gift stage for this gift; Matched once its matching gift is " +
      'paired. Written by the dtd-sync integration from the weekly DTD export staff drop on the DTD Sync board. ' +
      'Edits are overwritten.',
    'DTD Status (raw)': "Double the Donation's matching-gift stage exactly as its export gave it. Written by the " +
      'dtd-sync integration from the weekly DTD export. Edits are overwritten.',
    'Match Company': "The employer Double the Donation found for the donor. Written by the dtd-sync integration from " +
      'the weekly DTD export. Edits are overwritten.',
    'Sent to DTD': 'Legacy: when an earlier dtd-sync build sent this gift to Double the Donation. Nothing sets it ' +
      'now. Reference only.',
    'Match Prompt Sent': "When the dtd-sync integration's post-gift matching-gift email about this gift went to the " +
      "donor (that email is off). It keeps a donor from being emailed twice. Don't edit it.",
    'Contacts': contactsDescription('Donation Matching', 'Matched By'),
  },
  'Sponsorships': { 'Contacts': reservedContacts('the Sponsorship role') },
  '2027 PROSPECTING - Sponsorships': { 'Contacts': contactsDescription('Sponsorship', 'Sponsor (Organization)') },
  'Grants & Contracts': { 'Contacts': reservedContacts('the Grants role') },
  'BP Request Form': { 'Contacts': reservedContacts('the Bike Parking role') },
  'Bike Education Lifecycle Tracker': { 'Contacts': reservedContacts('the Classes role') },
  'Leads': { 'Contacts': reservedContacts("the role matching this lead's Type") },
  'Matching Gift Program': Object.fromEntries(MARKED_COLUMNS['Matching Gift Program'].locked.map((t) => [t, MATCHING_GIFT_PROGRAM])),
  'Member Email Results': Object.fromEntries(MARKED_COLUMNS['Member Email Results'].locked.map((t) => [t, EMAIL_RESULTS])),
  'Recurring Gifts': {
    'Funraise ID': 'The subscription in Funraise. The funraise-sync integration finds this item by it, so a ' +
      "subscription is never entered twice. Don't edit it.",
    'Installment Amount': `What hits the card each cycle. ${FUNRAISE_SUBSCRIPTION}`,
    'Annualized Value': 'Installment × frequency. Use this for stewardship-tier reporting, not Installment Amount. ' +
      FUNRAISE_SUBSCRIPTION,
    'Frequency': FUNRAISE_SUBSCRIPTION,
    'Status': 'Redacted means payment details were removed under data-retention rules — not a failure. ' +
      FUNRAISE_SUBSCRIPTION,
    'Next Payment': FUNRAISE_SUBSCRIPTION,
    'Designation': FUNRAISE_SUBSCRIPTION,
    'Company Match': 'The donor said an employer match applies; the match itself arrives via Benevity as a ' +
      `separate gift. ${FUNRAISE_SUBSCRIPTION}`,
    'Match Employer': 'The donor said an employer match applies; the match itself arrives via Benevity as a ' +
      `separate gift. ${FUNRAISE_SUBSCRIPTION}`,
  },
  'Affiliations': {
    'Attributed Giving': ATTRIBUTED,
    'Attributed Gift Count': ATTRIBUTED,
    'Last Attributed Gift': ATTRIBUTED,
    'Proposed status': 'What the impact-attribution integration proposes for this Draft (Current or Former), from ' +
      'matching gifts, an email domain or an Eventbrite employer answer. To confirm, set Status to it; otherwise ' +
      "delete the Draft. Don't edit it.",
    'Work Email Consent': `Mailchimp subscription state for Work Email. ${MAILCHIMP_CONSENT}`,
  },
  'Annual Giving Summary': Object.fromEntries(MARKED_COLUMNS['Annual Giving Summary'].locked.map((t) => [t, ANNUAL_SUMMARY])),
  'Pledge to Ride': {
    ...Object.fromEntries(MARKED_COLUMNS['Pledge to Ride'].locked.map((t) => [t, PLEDGE])),
    'Eventbrite Attendee ID': EVENTBRITE_ATTENDEE_ID,
    'Details': `Buyer only when Eventbrite withheld the attendee's details and the buyer's were used. ${FROM_EVENTBRITE}`,
    'County': `From the zip answer: Outside when on neither county's list, Unknown when blank or malformed. ${FROM_EVENTBRITE}`,
  },
  'Events': {
    'Eventbrite ID': "The event in Eventbrite. The eventbrite-sync integration uses it to keep this item in step " +
      "with Eventbrite. Don't edit it.",
    'Send event email': 'Opens the page that emails everyone registered for this event. Filled in by the Eventbrite ' +
      "integration for every Eventbrite event; don't edit it.",
    'Registrants': 'The registrations for this event: the other side of Registrants link on Event Registrations, ' +
      "which the eventbrite-sync integration writes. Events too large for the link, such as Pledge to Ride, are left " +
      "out: see Event Registrations for those. Don't edit it here.",
    'Grant': 'The funder this class reports to. Set hourly by the eventbrite-sync integration from Funder on the ' +
      "class's row in the Bike Education Lifecycle Tracker; change Funder there instead. Edits are overwritten while " +
      'a tracker row links to this event.',
  },
  'Event Registrations': {
    'Eventbrite Attendee ID': EVENTBRITE_ATTENDEE_ID,
    'Attendee Phone': `The phone the attendee typed on Eventbrite's order form. ${FROM_EVENTBRITE}`,
    'First Name': FROM_EVENTBRITE,
    'Class Date': "The event's start date, from Eventbrite. Blank on registrations from before the Eventbrite " +
      `integration. ${FROM_EVENTBRITE}`,
    'Class Day': FROM_EVENTBRITE,
    'Class Location': FROM_EVENTBRITE,
    'Registrants link': 'A second link to this registration\'s event, so it shows under Registrants on the event. ' +
      "Blank for events too large for the link, such as Pledge to Ride; use Event for everything else. " +
      FROM_EVENTBRITE,
    'Home Zip': `The 5-digit zip the attendee gave on Eventbrite, for funder reports. ${FROM_EVENTBRITE}`,
    'Home County': 'The county of Home Zip, for funder reports. Written with Home Zip by the eventbrite-sync ' +
      'integration once its county lists are set up. Edits are overwritten.',
    'Heard About It': `What the attendee picked for "How did you find out about this class?" on Eventbrite. ${FROM_EVENTBRITE}`,
  },
  'Volunteers': {
    'Eventbrite Listing': `The Events item of the Eventbrite listing this sign-up came from. ${FROM_EVENTBRITE}`,
    'Eventbrite Attendee ID': EVENTBRITE_ATTENDEE_ID,
    'Attendee Name': FROM_EVENTBRITE,
    'Attendee Email': FROM_EVENTBRITE,
    'Shift': `The Eventbrite ticket type this person signed up for. ${FROM_EVENTBRITE}`,
    'Phone Number': `The phone the volunteer typed on Eventbrite's order form. ${FROM_EVENTBRITE}`,
    'Shift Time': `When this sign-up's own listing runs, Pacific time. ${FROM_EVENTBRITE}`,
  },
};

// 📜 columns get a short note too, but only where they have none: many already carry the migration's
// own description of the column, which says more. Wealth Screening's came from Windfall.
export function historyDescription(boardName) {
  return `Loaded once from ${boardName === 'Wealth Screening' ? 'Windfall' : 'Salesforce'}; reference only.`;
}

// Descriptions this repo's own tooling wrote before this script did, so replacing one loses nothing a
// person wrote: the setup scripts' stubs and salesforce-import's configure text (src/configure/spec.ts)
// for columns whose text above grew. Anything else that differs is left alone and reported. When a
// text above changes, add the old text here so the next run updates it.
export const EARLIER_DESCRIPTIONS = new Set([
  'Written by dtd-sync',
  'Written by eventbrite-sync',
  'Current membership term. Each membership payment on Donations carries its own Term Start / Term End.',
  'Active or Lapsed; blank for people who have never been members. Flips to Lapsed automatically when Member Until passes.',
  'Member, or Lifetime for lifetime members. Salesforce held no membership levels, so this launches flat.',
  IMPORT_CONSENT,
  // From before the consent sync went to every 6 hours and contact-roles to hourly (2026-12-22).
  `Mailchimp subscription state for Work Email. ${mailchimpConsent('hourly')}`,
  `${IMPORT_CONSENT} ${mailchimpConsent('hourly')}`,
  mailchimpProfile('hourly'),
  emailPreferences('hourly'),
  contactsDescription('Donation Matching', 'Matched By', 'every 10 minutes'),
  contactsDescription('Sponsorship', 'Sponsor (Organization)', 'every 10 minutes'),
  "The donor's supporter record in Funraise.",
  'The transaction in Funraise. Blank for non-Funraise gifts.',
  'Set by the benevity-import integration so a Benevity report row is never entered twice. Blank on migrated history.',
  'The Eventbrite order behind an Event Ticket gift, set by the eventbrite-sync integration (and carried over from ' +
    'Salesforce on migrated tickets) so an order is never entered twice.',
  'What hits the card each cycle.',
  'Installment × frequency. Use this for stewardship-tier reporting, not Installment Amount.',
  'Redacted means payment details were removed under data-retention rules — not a failure.',
  'The donor said an employer match applies; the match itself arrives via Benevity as a separate gift.',
  "The event's start date, from Eventbrite. Blank on registrations from before the Eventbrite integration.",
  // Texts set on production and sandbox columns before this list existed (dry run of 2026-12-15),
  // by earlier setup scripts or by hand for the maintainer. Each is stale or thinner than the text above.
  "Date of the latest Mailchimp Customer Journey email delivered (mailchimp-sync). Read-only.",
  "For a matching gift, the people with the Donation Matching role at the Matched By company. Set by the contact-roles integration from SVBC Roles on the Affiliations board (Current affiliations only). Edits are overwritten.",
  "From the registration form. Filled in by the Eventbrite sync; don't edit it.",
  "Opens this contact in Mailchimp (mailchimp-sync). Read-only.",
  "Rehearsal column: first name from Salesforce or Eventbrite.",
  "Second link to the event, so its registrants show on the event's card. Written by the Eventbrite sync; don't edit it. Use the Event column for everything else. Pledge to Ride events are left out because they're too large for Monday's two-way link.",
  "The company behind a matching gift, copied from Matched By so charts can group by it. Set nightly by the donation-rollups integration. Edits are overwritten.",
  "The latest welcome or renewal email set for this person (mailchimp-sync, daily). Changing it enrolls the person in the Sequence of the same name, so don't edit it by hand.",
  "The phone number from the Eventbrite order form, exactly as entered. Written by the Eventbrite sync; don't edit it.",
  "This person's Mailchimp email preferences page (unsubscribe, Renewal Reminders). Linked from the stewardship Sequence emails so opt-outs land in Mailchimp. Set by mailchimp-sync. Read-only.",
  "Which grant pays for this class. Filled in from the Funder column on the Education Tracker; change it there.",
  "Who registered for this event. Filled in by the Eventbrite sync; don't edit it. Pledge to Ride is left out because it's too large; see Event Registrations for those.",
  "Written by zoom-phone-sync: date of the last answered call or text with this person (Pacific).",
]);

const USAGE =
  'usage: MONDAY_API_TOKEN=... node scripts/mark-read-only-columns.mjs --workspace <id> [--suffix <text>] [--remove] [--apply]';

export function parseArgs(argv) {
  const args = { workspace: null, suffix: '', apply: false, remove: false };
  for (let i = 0; i < argv.length; i++) {
    const value = () => {
      if (argv[i + 1] === undefined) throw new Error(`${argv[i]} needs a value`);
      return argv[++i];
    };
    switch (argv[i]) {
      case '--workspace': args.workspace = value(); break;
      case '--suffix': args.suffix = value(); break;
      case '--apply': args.apply = true; break;
      case '--remove': args.remove = true; break;
      default: throw new Error(`unknown argument "${argv[i]}"`);
    }
  }
  if (args.workspace === null) throw new Error('--workspace is required');
  if (!/^\d+$/.test(args.workspace)) throw new Error(`--workspace must be numeric, got "${args.workspace}"`);
  return args;
}

// What to rename on `boards` ({ id, name, columns: [{ id, title }] }). Pure, so it is tested
// without the API. `missing`: listed titles a matched board lacks (a typo, or a Worker's column
// not created in this environment). `unmarked`: markers on columns no longer in the list.
export function planRenames(boards, spec = MARKED_COLUMNS, { suffix = '', remove = false } = {}) {
  const renames = [];
  const missing = [];
  const unmarked = [];
  for (const b of boards) {
    const base = suffix && b.name.endsWith(suffix) ? b.name.slice(0, -suffix.length) : b.name;
    const lists = spec[base];
    if (!lists) continue;
    const want = new Map([
      ...lists.history.map((t) => [t, HISTORY]),
      ...lists.locked.map((t) => [t, LOCKED]),
    ]);
    const present = new Set();
    for (const c of b.columns) {
      const bare = bareTitle(c.title);
      present.add(bare);
      const marker = want.get(bare);
      const to = remove ? bare : marker ? markedTitle(bare, marker) : c.title;
      if (!remove && !marker && bare !== c.title) unmarked.push({ boardName: b.name, title: c.title });
      if (to !== c.title) renames.push({ boardId: b.id, boardName: b.name, columnId: c.id, from: c.title, to });
    }
    if (!remove) for (const t of want.keys()) if (!present.has(t)) missing.push({ boardName: b.name, title: t });
  }
  return { renames, missing, unmarked };
}

// Which column descriptions to set on `boards` (columns: { id, title, description }). Pure. A 🔒
// column gets its COLUMN_DESCRIPTIONS text, and a 📜 column historyDescription(), when the current
// description is empty or one EARLIER_DESCRIPTIONS lists. A person's text is never replaced: on a 🔒
// column it is reported in `differs`; on a 📜 column, whose note is optional, it is just kept.
// `undescribed`: a 🔒 column with no text to set (a test keeps this empty).
export function planDescriptions(boards, spec = MARKED_COLUMNS, descriptions = COLUMN_DESCRIPTIONS,
  { suffix = '', earlier = EARLIER_DESCRIPTIONS } = {}) {
  const sets = [];
  const differs = [];
  const undescribed = [];
  for (const b of boards) {
    const base = suffix && b.name.endsWith(suffix) ? b.name.slice(0, -suffix.length) : b.name;
    const lists = spec[base];
    if (!lists) continue;
    for (const c of b.columns) {
      const bare = bareTitle(c.title);
      const locked = lists.locked.includes(bare);
      if (!locked && !lists.history.includes(bare)) continue;
      const want = locked ? descriptions[base]?.[bare] : historyDescription(base);
      if (!want) {
        undescribed.push({ boardName: b.name, title: c.title });
        continue;
      }
      const current = (c.description ?? '').trim();
      if (current === want) continue;
      if (current === '' || earlier.has(current)) {
        sets.push({ boardId: b.id, boardName: b.name, columnId: c.id, title: c.title, from: current, to: want });
      } else if (locked) {
        differs.push({ boardName: b.name, title: c.title, current, want });
      }
    }
  }
  return { sets, differs, undescribed };
}

export function formatDescriptionPlan(plan, { apply }) {
  const lines = [];
  for (const s of plan.sets) {
    lines.push(`${apply ? 'will describe' : 'would describe'}  ${s.boardName}: "${s.title}"${s.from ? ' (replacing earlier text)' : ''}`);
    lines.push(`    ${s.to}`);
  }
  if (plan.sets.length === 0) lines.push('no description to set');
  for (const d of plan.differs) {
    lines.push(`description differs  ${d.boardName}: "${d.title}" has text the script didn't write (left as-is)`);
    lines.push(`    now:  ${d.current}`);
    lines.push(`    ours: ${d.want}`);
  }
  for (const u of plan.undescribed) lines.push(`no description  ${u.boardName}: "${u.title}" has no text in COLUMN_DESCRIPTIONS`);
  return lines.join('\n');
}

// True when no suffix was given, or at least one board name ends with it.
export function suffixMatchesAny(boards, suffix) {
  return !suffix || boards.some((b) => b.name.endsWith(suffix));
}

export function formatPlan(plan, { apply }) {
  const lines = [];
  for (const r of plan.renames) lines.push(`${apply ? 'will rename' : 'would rename'}  ${r.boardName}: "${r.from}" → "${r.to}"`);
  if (plan.renames.length === 0) lines.push('nothing to rename');
  for (const m of plan.missing) lines.push(`not on board  ${m.boardName}: "${m.title}"`);
  for (const u of plan.unmarked) lines.push(`stray marker  ${u.boardName}: "${u.title}" is not in the list (left as-is)`);
  return lines.join('\n');
}

// A failed Monday call, with what isTransient needs: the HTTP status and every GraphQL error code
// (Monday reports a server-side failure as HTTP 200 with errors[].extensions.code).
export class MondayError extends Error {
  constructor(message, status, codes) {
    super(message);
    this.name = 'MondayError';
    this.status = status;
    this.codes = codes;
  }
}

const TRANSIENT_CODES = new Set([
  'INTERNAL_SERVER_ERROR', 'DOWNSTREAM_SERVICE_ERROR', 'COMPLEXITY_BUDGET_EXHAUSTED', 'RATE_LIMIT_EXCEEDED',
  'ComplexityException', 'maxConcurrencyExceeded',
]);

// Worth retrying: Monday-side failures and throttling, and our own request timeout. A request
// Monday rejected (bad id, no permission) fails the same way every time, so it is not retried.
export function isTransient(error) {
  if (error?.name === 'TimeoutError') return true;
  if (!(error instanceof MondayError)) return false;
  return error.status >= 500 || error.status === 429 || error.codes.some((c) => TRANSIENT_CODES.has(c));
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Calls fn, retrying a transient failure once after each delay (so delaysMs.length + 1 tries).
export async function withRetry(fn, { delaysMs = [2_000, 10_000, 30_000], sleep = sleepMs, onRetry = () => {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= delaysMs.length || !isTransient(error)) throw error;
      onRetry(error, delaysMs[attempt]);
      await sleep(delaysMs[attempt]);
    }
  }
}

// Applies renames one at a time, logging each as it lands, so a run that stops part-way shows
// exactly how far it got. Stops at the first rename that still fails after retries.
export async function applyRenames(renames, rename, { log = console.log, retry = {} } = {}) {
  const { done, failed } = await applyInTurn(renames, rename, {
    log, retry, name: (r) => `"${r.from}"`, landed: (r) => `renamed  ${r.boardName}: "${r.from}" → "${r.to}"`,
  });
  return { done, failed: failed && { rename: failed.item, error: failed.error } };
}

// The same for planDescriptions' sets.
export async function applyDescriptions(sets, describe, { log = console.log, retry = {} } = {}) {
  const { done, failed } = await applyInTurn(sets, describe, {
    log, retry, name: (s) => `"${s.title}" description`, landed: (s) => `described  ${s.boardName}: "${s.title}"`,
  });
  return { done, failed: failed && { set: failed.item, error: failed.error } };
}

async function applyInTurn(items, write, { log, retry, name, landed }) {
  let done = 0;
  for (const item of items) {
    try {
      await withRetry(() => write(item), {
        ...retry,
        onRetry: (error, ms) => log(`retrying     ${item.boardName}: ${name(item)} in ${ms / 1000}s (${error.message})`),
      });
    } catch (error) {
      return { done, failed: { item, error } };
    }
    log(landed(item));
    done++;
  }
  return { done, failed: null };
}

async function query(token, graphql, variables) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token, 'API-Version': MONDAY_API_VERSION },
    body: JSON.stringify({ query: graphql, variables }),
    signal: AbortSignal.timeout(60_000),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || body === null || body.errors || !body.data) {
    const codes = (body?.errors ?? []).flatMap((e) => [e.extensions?.code, e.extensions?.error_code]).filter(Boolean);
    if (body?.error_code) codes.push(body.error_code);
    throw new MondayError(
      `monday API: HTTP ${res.status}: ${JSON.stringify(body?.errors ?? body?.error_message ?? body).slice(0, 300)}`,
      res.status, codes);
  }
  return body.data;
}

async function listBoards(token, workspace) {
  const boards = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const data = await query(
      token,
      `query ($ws: [ID!], $limit: Int, $page: Int) {
         boards(workspace_ids: $ws, limit: $limit, page: $page, state: active) { id name columns { id title description } }
       }`,
      { ws: [workspace], limit: PAGE_SIZE, page },
    );
    boards.push(...data.boards);
    if (data.boards.length < PAGE_SIZE) return boards;
  }
  throw new Error(`more than ${MAX_PAGES * PAGE_SIZE} boards in the workspace; raise MAX_PAGES`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    return 2;
  }
  const token = process.env.MONDAY_API_TOKEN;
  if (!token) {
    console.error(`MONDAY_API_TOKEN is not set\n${USAGE}`);
    return 2;
  }
  const options = { suffix: args.suffix, remove: args.remove };
  const boards = await listBoards(token, args.workspace);
  // A suffix that matches no board means every suffixed board would be skipped while unsuffixed
  // boards in the workspace still match (the sandbox v4 boards end " (sandbox v4)", not " (Sandbox)").
  if (!suffixMatchesAny(boards, args.suffix)) {
    console.error(`no board in workspace ${args.workspace} ends with ${JSON.stringify(args.suffix)}; ` +
      `check the suffix (boards: ${[...new Set(boards.map((b) => b.name.match(/\(([^)]*)\)$/)?.[0]).filter(Boolean))].join(', ')})`);
    return 2;
  }
  const plan = planRenames(boards, MARKED_COLUMNS, options);
  console.log(formatPlan(plan, args));
  // --remove strips markers only; descriptions stay, as text a person may have read or edited.
  const describe = !args.remove;
  const descriptions = describe ? planDescriptions(boards, MARKED_COLUMNS, COLUMN_DESCRIPTIONS, options) : null;
  if (descriptions) console.log(formatDescriptionPlan(descriptions, args));
  if (!args.apply) return 0;

  const renamed = await applyRenames(plan.renames, (r) => query(
    token,
    `mutation ($board: ID!, $column: String!, $title: String!) {
       change_column_title(board_id: $board, column_id: $column, title: $title) { id }
     }`,
    { board: r.boardId, column: r.columnId, title: r.to },
  ));
  if (renamed.failed) {
    console.error(`stopped after ${renamed.done} of ${plan.renames.length} rename(s): ${renamed.failed.rename.boardName}: ` +
      `"${renamed.failed.rename.from}" failed: ${renamed.failed.error.message}`);
    console.error('Re-running is safe: it renames only what is still unmarked.');
    return 2;
  }
  if (descriptions) {
    const described = await applyDescriptions(descriptions.sets, (d) => query(
      token,
      `mutation ($board: ID!, $column: String!, $value: String!) {
         change_column_metadata(board_id: $board, column_id: $column, column_property: description, value: $value) { id }
       }`,
      { board: d.boardId, column: d.columnId, value: d.to },
    ));
    if (described.failed) {
      console.error(`stopped after ${described.done} of ${descriptions.sets.length} description(s): ` +
        `${described.failed.set.boardName}: "${described.failed.set.title}" failed: ${described.failed.error.message}`);
      console.error('Re-running is safe: it sets only descriptions that are still empty or earlier text.');
      return 2;
    }
  }
  const after = await listBoards(token, args.workspace);
  const left = planRenames(after, MARKED_COLUMNS, options).renames;
  const undescribed = describe ? planDescriptions(after, MARKED_COLUMNS, COLUMN_DESCRIPTIONS, options).sets : [];
  if (left.length > 0 || undescribed.length > 0) {
    if (left.length > 0) {
      console.error(`${left.length} column(s) still need renaming after --apply:`);
      console.error(formatPlan({ renames: left, missing: [], unmarked: [] }, { apply: false }));
    }
    if (undescribed.length > 0) {
      console.error(`${undescribed.length} column(s) still need a description after --apply:`);
      console.error(formatDescriptionPlan({ sets: undescribed, differs: [], undescribed: [] }, { apply: false }));
    }
    return 1;
  }
  console.log(`applied ${plan.renames.length} rename(s)` +
    `${describe ? ` and ${descriptions.sets.length} description(s)` : ''}; re-read confirms nothing left to apply`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (e) => {
    console.error(e.message);
    process.exit(2);
  });
}
