import type { MondayTokenSource } from './monday/graphql';
import type { WriteStamp } from './flags';
import type { TermChange } from './membershipTerm';
import type { EmployerAnswerSink } from './employerAnswers/run';

export interface MailchimpMergeFieldsConfig {
  memberSince: string;
  memberUntil: string;
  membershipTier: string;
  membershipStatus: string;
  address: string;
  totalGiven: string;
  // A text merge field holding the donor's most recent gift as "$1,250" (for "Thank you for your
  // gift of *|LASTGIFT|*"). null or absent = not synced. Create the field in the audience first.
  lastGiftAmount?: string | null;
  // A text merge field holding the city alone, for city segments: the audience's own City field,
  // which the signup form also fills. null or absent = not synced.
  city?: string | null;
}

export interface MailchimpTagsConfig {
  activeMember: string;
  lapsedMember: string;
  lifetimeMember: string;
  hasDonated: string;
  doNotSolicit: string;
  // Active recurring giver: renewal Journeys skip anyone carrying this tag.
  recurringDonor: string;
}

export interface MondayColumnsConfig {
  membershipStatus: string;
  membershipTier: string;
  memberSince: string;
  memberUntil: string;
  addr1: string;
  city: string;
  // null: no State column on the board; the ADDRESS merge field takes the state from the ZIP.
  state: string | null;
  zip: string;
  email: string;
  totalGiven: string;
  mailchimpCampaigns: string;
  doNotSolicit: string; // checkbox
  dnsReasonStatus: string; // status: OK / Missing / Confirmed
  // The People "Nearby" dropdown (written by nearby-search): each label becomes a Mailchimp tag.
  // null = not synced (the column doesn't exist on this board yet).
  nearby: string | null;
  // The People "Has Active Recurring Gift" checkbox (kept nightly by donation-rollups) -> the
  // recurring-donor tag. null or absent = not synced (the column isn't configured on this board).
  hasActiveRecurringGift?: string | null;
  // The People "Last Gift Amount" number column (kept live by donation-rollups) -> the
  // lastGiftAmount merge field. null or absent = not synced.
  lastGiftAmount?: string | null;
}

// The columns the outbound sync reads. Everything but the Campaigns connect column, which only the
// inbound side writes, and only on People.
export type DonorColumnsConfig = Omit<MondayColumnsConfig, 'mailchimpCampaigns'>;

// People (Historical): the same columns as People under their own ids. Outbound only.
export interface HistoricalBoardConfig {
  boardId: number;
  columns: DonorColumnsConfig;
}

// The Email Consent columns the six-hourly consent sync keeps current (docs/superpowers/specs/
// 2026-11-16-mailchimp-consent-columns-design.md): each address column and the status column that
// holds its Mailchimp consent, per board.
export interface ConsentPair { emailColumn: string; consentColumn: string }
export interface ConsentBoard { name: string; boardId: number; pairs: ConsentPair[] }
export interface ConsentConfig {
  // false: each run logs one line and does nothing (production until David's go-ahead).
  enabled: boolean;
  // Cap on changes toward a sendable value per run; changes to Unsubscribed/Cleaned are uncapped.
  maxChangesPerRun: number;
  boards: ConsentBoard[];
}

export interface RenewalDueConfig {
  // The tag kept on active members whose Member Until is today or within daysBefore days (31 days
  // fewer for each month stewardship.plan.termChange made the person's term shorter).
  tag: string;
  daysBefore: number;
}

export interface JourneyInterestsConfig {
  // Turned on once, when a contact first becomes a member (active or lifetime) — new members only.
  welcomeDrip: string | null;
  // Turned on each time a contact gains the active-member tag, unless it carries renewalOptOutTag.
  renewalReminders: string | null;
  // The tag scripts/renewal-opt-out.mjs gave Salesforce's Renewal Opt Out contacts.
  renewalOptOutTag: string;
}

export interface Config {
  monday: {
    apiUrl: string;
    // The Monday account a webhook JWT must name (src/mondayJwt.ts). Unset with a signing secret
    // set = every delivery refused.
    accountId?: number;
    donorsBoardId: number | null;
    campaignsBoardId: number | null;
    columns: MondayColumnsConfig;
    // null = this deployment watches People only.
    historical: HistoricalBoardConfig | null;
  };
  mailchimp: {
    apiBaseUrl: string;
    audienceId: string;
    mergeFields: MailchimpMergeFieldsConfig;
    tags: MailchimpTagsConfig;
    // Prepended to each Nearby label to make its Mailchimp tag ("Near: " + "Stevens Creek bikeway").
    // Also how a removed label is recognized as ours to deactivate: managedTags() adds every
    // tag the member holds that starts with it.
    nearbyTagPrefix: string;
    // The Interest Categories this Worker syncs to the Campaigns board. Every other category in
    // the audience is ignored: production's holds decades of old lists (docs/39 §3).
    interestCategoryIds: string[];
    // The Customer Journey interests the outbound sync turns on as people become members (null:
    // it manages none, as in the sandbox). See journeyInterests() in consumer/mapDonor.ts.
    journeyInterests: JourneyInterestsConfig | null;
    // The daily renewal-due tag (src/renewalDue): null turns it off.
    renewalDue: RenewalDueConfig | null;
  };
  lifetimeTierValue: string;
  activeStatusValue: string;
  // donation-rollups' Pending Membership Status (signed up to volunteer, not yet a member): no
  // membership tag, as for a blank Status. Absent = no such label.
  pendingStatusValue?: string;
  // The DNS Reason Status label a reviewer sets once a Do Not Solicit reason has been checked.
  // Only then does the Worker unsubscribe the contact in Mailchimp — see consumer/outbound.ts.
  dnsConfirmedValue: string;
  consent: ConsentConfig;
  // The hourly Journey send log (src/journeyLog): null turns it off.
  journeyLog: JourneyLogConfig | null;
  // The Mailchimp Profile link on People, kept on the consent cron (src/profileLinks): null turns it off.
  profileLinks: ProfileLinksConfig | null;
  // The daily stewardship labels (src/stewardship): null turns them off.
  stewardship: StewardshipConfig | null;
  // The employer-answer hand-over, on the consent cron (src/employerAnswers): null turns it off.
  employerAnswers: EmployerAnswersConfig | null;
}

// The optional Employer field on members' Mailchimp profiles, handed to impact-attribution as a
// proposed employer for staff to confirm (GitHub #7). Runs on the consent cron.
export interface EmployerAnswersConfig {
  // The text merge field holding the answer (e.g. EMPLOYER), shown on the update-profile form.
  mergeField: string;
  // The People board, and its address columns a member's address is matched against; exactly one
  // item must hold it.
  boardId: number;
  emailColumns: string[];
  // Answers handed over per run at most; the rest wait for the next run.
  maxAnswersPerRun: number;
}

// Every Customer Journey email sent becomes a timeline entry on the recipient's People item
// (docs/superpowers/specs/2026-11-18-mailchimp-journey-send-log-design.md).
export interface JourneyLogConfig {
  // The People board the entries go on.
  boardId: number;
  // People's address columns a send is matched against; exactly one item must hold the address.
  emailColumns: string[];
  // The Monday custom activity ("Mailchimp email") each entry is created as.
  timelineActivityId: string;
  // Only these Journeys; null = every Journey on mailchimp.audienceId.
  journeyIds: number[] | null;
  // The 🔒 Last Journey Email date column, set to the latest delivered send. null = not kept.
  lastJourneyEmailColumn: string | null;
  // Entries created per run at most; the rest wait for the next hour.
  maxEntriesPerRun: number;
}

// A link on each People item to its contact's profile in Mailchimp, where newsletter sends, opens
// and clicks live (they are not logged in Monday).
export interface ProfileLinksConfig {
  boardId: number;
  // The address column whose contact the link opens.
  emailColumn: string;
  // The 🔒 Mailchimp Profile link column.
  linkColumn: string;
  // Link writes per run at most; the first fill catches up over a few hours.
  maxWritesPerRun: number;
  // The 🔒 Email Preferences link column: each person's page on Mailchimp's hosted preferences
  // form, where they can unsubscribe or untick Renewal Reminders. The stewardship Sequences link
  // to it, so an opt-out lands in Mailchimp, which Monday's own unsubscribe list never reaches.
  // pageUrl is the audience's form without the person: https://<org>.<dc>.list-manage.com/profile?u=<account>&id=<audience>.
  // null turns it off.
  preferences: { column: string; pageUrl: string } | null;
}

export interface EmailResultsConfig {
  boardId: number;
  columns: {
    stage: string; month: string; sent: string; bounced: string; spam: string; unsubscribed: string;
    renewed: string; gave: string; giftTotal: string; registered: string; analytics: string; updated: string;
  };
  // Days after a send that renewals, gifts and registrations still count for it (1 to 90).
  windowDays: number;
  // Months back whose rows are recomputed on each run (1 to 24).
  recomputeMonths: number;
  // The Google Analytics report link per row; {campaign}, {start} and {end} are filled in. Null
  // leaves the column blank (the sandbox, whose sends go to a sink).
  gaUrlTemplate: string | null;
  donations: {
    boardId: number;
    columns: { donor: string; date: string; amount: string; status: string; giftType: string; recurringGift: string };
    // The Status label of a gift that has been paid.
    receivedValue: string;
    // Gift Type labels that are not a donor's own gift (tickets, matches, in-kind, sponsorships).
    excludedGiftTypes: string[];
  };
  registrations: {
    boardId: number;
    columns: { person: string; attendance: string; role: string };
    excludedAttendance: string[];
    excludedRoles: string[];
  };
}

// The donor stewardship emails (src/stewardship; spec
// 2026-11-29-stewardship-email-from-worker-design.md): the daily run sends each email due through
// the EMAIL binding, records it in D1 (never twice), and sets a People status label as the state.
export interface StewardshipConfig {
  // false stops the daily run (it logs stewardship-sending-off and does nothing else) while the
  // unsubscribe page stays mounted, so links in emails already delivered keep working. Turn the
  // emails off with this, never by nulling the block.
  send: boolean;
  boardId: number;
  columns: {
    // The address the emails go to.
    email: string;
    // The 🔒 Stewardship Email status column the automations watch.
    label: string;
    membershipStatus: string;
    membershipTier: string;
    memberType: string;
    memberSince: string;
    memberUntil: string;
    hasActiveRecurringGift: string;
    doNotSolicit: string;
    // Blank or zero means the person never gave (a volunteer's membership): no email.
    lastGiftAmount: string;
    // Last Gift Date (donation-rollups' rollup). Required with plan.termChange, unused without it.
    lastGiftDate?: string;
    // The person's first name, for the greeting.
    firstName: string;
    // The checkbox that stops every member email (welcome and renewal).
    memberEmailsOff: string;
    // The Mailchimp consent column of the `email` column (consent sync, the `consent` block).
    emailConsent: string;
  };
  plan: {
    labels: {
      welcomeDayAfter: string;
      welcome3Weeks: string;
      renewal3Weeks: string;
      renewal1Week: string;
      renewalDayOf: string;
      lapsed: string;
    };
    activeStatusValue: string;
    lifetimeTierValue: string;
    newMemberTypeValue: string;
    catchUpDays: number;
    // Months to send the renewal reminders ahead of Member Until. Member Until is 13 months after
    // the last gift; 1 keeps Salesforce's 12-month timing.
    renewalMonthsEarly: number;
    // When a gift or shift began to earn a shorter membership (src/membershipTerm.ts): keep it equal to
    // donation-rollups' membership.termChange. The reminders for a shorter term go that many months
    // less ahead, and the renewal-due tag follows. null or absent = every term is the same length.
    termChange?: TermChange | null;
    // A late 3-week or 1-week reminder waits when the next reminder is due within this many days
    // (src/stewardship/plan.ts); 0 to 6, 0 holds nothing.
    renewalMinGapDays: number;
    // How many days after Member Since welcome 1 may still go, when a run catches up (1 to 365).
    welcomeMaxDaysLate: number;
    // YYYY-MM-DD: where the first run's window starts while there is no cursor yet (src/stewardship/
    // plan.ts windowFrom).
    catchUpFrom: string;
    // Membership Status of someone whose membership ended: only they get the lapsed email.
    lapsedStatusValue: string;
    // The lapsed email goes this many days after Member Until (1 to 30), and no later than
    // lapsedMaxDaysAfter (after lapsedDaysAfter, up to 365), whenever a run catches up.
    lapsedDaysAfter: number;
    lapsedMaxDaysAfter: number;
    // The emailConsent label for an address that bounces (Mailchimp "cleaned"): never emailed.
    undeliverableConsentValue: string;
  };
  // How the emails go out; all SVBC values, none in source.
  email: {
    from: string;
    fromName: string;
    replyTo: string;
    // The one-click unsubscribe link is built on this origin.
    unsubscribeBaseUrl: string;
    // The member portal's origin. When set, the footer's "Unsubscribe from member emails" link
    // opens the portal's email settings (unsubscribe.ts emailSettingsUrl) instead of the
    // unsubscribe page; the List-Unsubscribe header keeps unsubscribeBaseUrl either way. Absent or
    // null until the portal's page is deployed.
    preferencesBaseUrl?: string | null;
    // Sandbox only: the one address every send goes to. null in production.
    sandboxSink: string | null;
  };
  // Emails sent per run at most (1 to 100), repairs of earlier sends included (they take from it
  // first); the rest wait for tomorrow (inside catchUpDays). Label clears don't count. Each
  // send costs about 6 subrequests (3 D1 statements, the send, the label, the timeline entry), and
  // the daily cron shares its invocation, and Cloudflare's 1,000-subrequest limit, with
  // renewal-due, the campaign reconcile and the email results step (a few paged reads of
  // Donations, Registrations and the results board, plus up to about 6 stages x recomputeMonths
  // writes).
  maxSendsPerRun: number;
  // The Monday custom activity each send's timeline entry is created as.
  timelineActivityId: string;
  // Where the Markdown copy files are on GitHub (a folder URL), for the staff page's links.
  copySourceUrl: string;
  // The daily Member Email Results board (docs/superpowers/specs/2026-12-08-member-email-results-board-design.md).
  // Absent or null leaves it off.
  results: EmailResultsConfig | null;
}

export interface Env {
  DB: D1Database;
  OUTBOUND_QUEUE: Queue<OutboundSyncMessage>;
  INBOUND_QUEUE: Queue<InboundSyncMessage>;
  // Monday access: the monday-auth broker's SyncToken entrypoint (a worker binding in cloudflare.config.ts). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  MONDAY_WEBHOOK_SECRET: string;
  // The app's Signing Secret (src/mondayJwt.ts): set = verify any webhook JWT present;
  // MONDAY_WEBHOOK_JWT_REQUIRED = "true" (a text binding) also rejects deliveries without one.
  MONDAY_SIGNING_SECRET?: string;
  MONDAY_WEBHOOK_JWT_REQUIRED?: string;
  MAILCHIMP_API_KEY: string;
  MAILCHIMP_WEBHOOK_SECRET: string;
  // Email Service binding for the stewardship emails (src/stewardship/send.ts); locked to one
  // address in the sandbox (cloudflare.config.ts).
  EMAIL: SendEmail;
  // Signs the one-click unsubscribe links in the stewardship emails.
  STEWARDSHIP_UNSUBSCRIBE_SECRET: string;
  // Optional Slack incoming-webhook URL for dead-letter alerts (GL#37, src/alert.ts). Unset = the
  // DLQ consumer's console.error is the only signal.
  SLACK_WEBHOOK_URL?: string;
  // Provisioned in cloudflare.config.ts — see README "Reliability: traffic and cost limits".
  REQUEST_RATE_LIMITER: RateLimit;
  // The write switch (src/flags.ts): holds `mailchimp-sync:writes` and `mailchimp-sync:log`.
  FLAGS?: KVNamespace;
  // Set only by cloudflare.config.ts's sandbox mode (a text binding). Unset = production. See src/environment.ts.
  ENVIRONMENT?: string;
  // impact-attribution's EmployerAnswers entrypoint (a worker binding in cloudflare.config.ts). Optional: removing
  // the binding switches the employer-answer hand-over off.
  EMPLOYER_ANSWERS?: EmployerAnswerSink;
}

export interface OutboundSyncMessage extends WriteStamp {
  donorItemId: string;
  // Set only for a change to the Donor's Email column: the address it held before, so the
  // consumer can move that Mailchimp member to the new one. Absent on messages queued before it
  // existed and on redrives, which then update by the current address as before.
  previousEmail?: string;
}

export interface InboundSyncMessage extends WriteStamp {
  email: string;
}

// 'skipped' = processed to completion but no Monday write happened (e.g. no Donor
// item matches the email) — distinct from 'written' so misses stay countable.
// 'dropped' = ingested while writes were `off`: closed out so nothing can revive it as live work.
export type PendingStatus = 'received' | 'queued' | 'written' | 'skipped' | 'failed' | 'dropped';

// One pending_outbound_syncs / pending_inbound_syncs row as the dead-letter consumer reads it
// (src/consumer/deadLetters.ts) — the key column is left out because the caller already has it.
export interface PendingRow {
  status: PendingStatus;
  error: string | null;
  receivedAt: string;
  writtenAt: string | null;
}

// A Donor item's column values, already resolved to plain strings — '' means the
// column was blank, never undefined/missing (see monday/client.ts's getDonorById).
export interface DonorRecord {
  id: string;
  email: string;
  membershipStatus: string;
  membershipTier: string;
  memberSince: string; // YYYY-MM-DD or ''
  memberUntil: string; // YYYY-MM-DD or ''
  addr1: string;
  city: string;
  state: string;
  zip: string;
  totalGiven: string;
  doNotSolicit: boolean;
  dnsReasonStatus: string;
  // Labels from the Nearby dropdown; [] when unset or the column isn't configured.
  nearby: string[];
  // The Has Active Recurring Gift checkbox; false when unchecked or the column isn't configured.
  hasActiveRecurringGift: boolean;
  // The Last Gift Amount column's text ('' when blank); null when the column isn't configured, so
  // the merge field is left alone rather than cleared.
  lastGiftAmount: string | null;
  // Which board the item is on now, read with its columns. A move between the People boards keeps
  // the item id, so this can differ from the board its webhook named.
  onHistorical: boolean;
}

export interface MailchimpInterest {
  categoryId: string;
  interestId: string;
  name: string;
}
