import type { WriteStamp } from './flags';
import type { MondayTokenSource } from './monday/graphql';

// One entry per Donations *era* board — salesforce-import splits donation history across
// several boards to stay under Monday's 10k-item ceiling (a "live" current-era board plus
// several dated historical ones), and each is an independently created board with its own
// column-id namespace even though they're structurally identical. Confirmed against the
// real CRM Sandbox workspace 2026-08-24: 9 Donations boards, no two sharing a column id.
export interface DonationBoardConfig {
  boardId: number;
  columns: {
    donorLink: string;
    amount: string;
    date: string;
    fiscalYear: string | null; // null where the column doesn't exist yet — derived from date instead
    status: string;
    // Optional: refreshes the gifts ledger's gift_type from Monday when configured.
    giftType?: string | null;
    // Membership term columns on the gift (spec "Writes and idempotency"). Required, and
    // giftType required, whenever donationRollups.membership is configured.
    termStart?: string | null;
    termEnd?: string | null;
    membershipType?: string | null;
    actingForLink: string | null;
    // Sponsorship audit history (spec 2026-11-02): optional, null/omitted = not configured.
    sponsorshipCycle?: string | null;
    inKindValue?: string | null;
    // The Matched By relation, read by classify when classification.matchingCompany is set.
    matchedBy?: string | null;
    sponsorshipPipelineLinks?: string[]; // Donations-side reverse connect columns, one per pipeline board
    // The four chartable labels the custodian's classify duty writes (spec 2026-09-29 §10.1).
    // null = classification off for this board. The webhook ignores changes to these columns.
    classification: ClassificationColumns | null;
  };
}

export interface ClassificationColumns {
  fundingStream: string; giftSize: string; fiscalQuarter: string; giftFiscalYear: string;
  // Optional: the Acknowledgment Tier status column, kept nightly as a backstop to its automations.
  acknowledgmentTier?: string;
  // Optional: a status column the nightly classify fills with the name of the company behind a
  // matching gift (read from the board's `matchedBy` relation). A relation can't be a chart axis;
  // a status column can. Needs `columns.matchedBy`. Capped by Monday at 40 labels.
  matchingCompany?: string;
}

export interface CustodianConfig {
  // How many fiscal years of donations stay active (unarchived) on the Donations board —
  // must match salesforce-import's donationsActiveFiscalYears so the custodian's year-end
  // run continues exactly the policy the initial load established. 2 = current + previous.
  activeFiscalYears: number;
  // Workspace whose boards the capacity alarm watches (every board, not just donations).
  workspaceId: number;
  capacityAlertPct: number;
  // Monday item to post alert updates on (e.g. the IT Requests tracker) — null = log-only.
  alertItemId: number | null;
  // Annual Giving Summary board (docs/20 §5.4) — null until that board exists; summaries
  // still materialize into D1's annual_summaries either way. Column ids come with it.
  annualSummaryBoardId: number | null;
  annualSummaryColumns: { fiscalYear: string; total: string; giftCount: string; byType: string; restatedAt: string } | null;
  // Monday writes the whole nightly cron run may make, shared by every duty (issue GL#90). Optional;
  // absent = DEFAULT_WRITES_PER_RUN (custodian/writeBudget.ts).
  writesPerRun?: number;
  // Owners one sweep run enqueues (issue GL#88), 1-3,500. Each costs ~2-4 Monday calls in the
  // consumer, against an account-wide 10,000/day cap. Absent = SWEEP_OWNERS_PER_RUN (custodian.ts).
  sweepOwnersPerRun?: number;
  // Share of the account's Monday API daily limit (0 < x <= 1) past which bulk recomputes (the
  // sweep, a membership all=true backfill) wait for midnight UTC, leaving the rest of the day for
  // webhooks and every other Worker. Absent = DEFAULT_BULK_DAILY_SHARE (consumer/bulkBudget.ts).
  bulkDailyShare?: number;
}

export interface AffiliationsConfig {
  boardId: number;
  columns: {
    personLink: string;          // Affiliations board: connect → People / People (Historical)
    attributedGiving: string;    // numbers (currency)
    attributedGiftCount: string; // numbers
    lastAttributedGift: string;  // date
  };
  // Keeps People's Employer Name on the current affiliation's organization. Absent = off, and the
  // Affiliations board's webhooks (if any) are ignored as an unconfigured board.
  employerSync?: EmployerSyncConfig;
}

export interface EmployerSyncConfig {
  currentStatusLabel: string; // the Status label that means "works here now"
  columns: {
    organizationLink: string; // Affiliations board: connect → Organizations
    status: string;           // status
    primary: string;          // checkbox
  };
  // Keyed by real Monday board id, like ownerColumnsByBoard: every board Person can link to.
  ownerColumnsByBoard: Record<string, { employerName: string; affiliationsLink: string }>;
}

// The org's fiscal year (issue GL#27): which month it starts in and which time zone "today" is
// read in, so This/Last Year and the custodian's July sweep/archive roll over at local
// midnight. SVBC: { startMonth: 7, timeZone: "America/Los_Angeles" }.
export interface FiscalYearConfig {
  startMonth: number; // 1-12; a fiscal year is named for the calendar year it ends in
  timeZone: string;   // IANA zone, e.g. "America/Los_Angeles"
}

export interface DonationRollupsConfig {
  // accountUrl builds the deep links in gift-history projections (docs/20 §5.5).
  // accountId: the Monday account a webhook JWT must name (issue GL#110, src/mondayJwt.ts).
  monday: { apiUrl: string; accountUrl: string; accountId?: number };
  fiscalYear: FiscalYearConfig;
  custodian: CustodianConfig;
  affiliations: AffiliationsConfig | null;
  donationRollups: {
    donationBoards: DonationBoardConfig[];
    receivedStatusLabel: string;
    // Keyed by the real Monday board id (as a string), not a "donors"/"organizations"
    // category — confirmed against the real CRM Sandbox 2026-08-24 that a Donation's
    // "Donor" connect column can point at three separate boards (People, People
    // Historical, Organizations), each with its own independent column-id namespace
    // even for identically-named/purposed fields. Every board a Donation can link an
    // owner to needs an entry here.
    ownerColumnsByBoard: Record<string, OwnerColumns>;
    membership: MembershipConfig | null;
    donorLevel: DonorLevelConfig | null;
    volunteerBoards: VolunteerBoardConfig[];
    historicalVolunteerBoards: HistoricalVolunteerBoardConfig[];
    recurringGifts: RecurringGiftsConfig | null;
    grantGifts: GrantGiftsConfig | null;
    membershipTerms: MembershipTermsConfig | null;
    rollCall: RollCallConfig | null;
    sponsorships: SponsorshipsConfig | null;
    // Volunteer tiers (execution plan PR 9). Absent or null = the `tiers` duty is off.
    tiers?: TiersConfig | null;
  };
}

// Facts a tier can require besides a shift count. None has a source yet: each reads as false
// until one is wired in (portal sign-in from member-portal, trainings from PR 10, Local Team).
export type TierFact = 'portalSignIn' | 'ambassadorSignUp' | 'ambassadorTraining' | 'localTeamOrRide';
export const TIER_FACTS: readonly TierFact[] = ['portalSignIn', 'ambassadorSignUp', 'ambassadorTraining', 'localTeamOrRide'];

// Volunteer tiers. Names, thresholds and rewards wait on staff sign-off; the levels in config are
// Zachary Kearsley's draft of Dec 16, 2026. Report only for now: the duty writes nothing.
export interface TiersConfig {
  // The season whose Completed shifts count, both ends inclusive (YYYY-MM-DD). Zachary sets it.
  season: { startISO: string; endISO: string };
  // Volunteers boards (historicalVolunteerBoards ids) whose Completed rows count as shifts.
  shiftBoardIds: string[];
  levels: { tier: number; shifts: number; requires: TierFact[] }[];
  // Where the duty writes (absent = report only). Nothing is written unless `writes` is true.
  output?: TiersOutputConfig;
}

export interface TiersOutputConfig {
  writes: boolean;
  // People board and its status column; labels maps a tier number to the column's label.
  peopleBoardId: number;
  tierColumn: string;
  labels: Record<string, string>;
  // The private Rewards board: one item per person, season and tier. Tiers with no entry in
  // `items` get no Rewards item. Absent = no Rewards items at all.
  rewards?: {
    boardId: number;
    columns: { person: string; tier: string; season: string; reward: string };
    items: Record<string, string>;
  };
}

// The Recurring Gifts board the nightly `recurring` duty reads to keep People's Has Active
// Recurring Gift checkbox current (monday-migration docs/35 §3.1). Null = duty off.
export interface RecurringGiftsConfig {
  boardId: number;
  columns: { donorLink: string; status: string };
  activeStatusLabel: string;
}

// The Membership Terms board (plan "Membership on any date", board-only way): one item per
// membership run, mirrored from membership_runs by the recompute that writes them. Staff filter it
// by date to count members and export the Election Runner list; nothing reads it back.
// Null = runs are still kept in D1, just not shown on a board. Needs donationRollups.membership.
export interface MembershipTermsConfig {
  boardId: number;
  // person: connect column to People and People (Historical). runKey: text, "<person id>:<start>".
  // coversUntil: date, the End or MEMBERSHIP_TERMS_LIFETIME_END for Lifetime, so a date view needs
  // no OR filter. firstName, lastName: text. voterEmail: email, Personal Email else Household Email.
  columns: {
    person: string; start: string; end: string; kind: string; activities: string; runKey: string;
    coversUntil: string; firstName: string; lastName: string; voterEmail: string;
  };
  kindLabels: { new: string; lapsedRenewal: string; lifetime: string; fromPeople: string };
  // Per People board (keys as in ownerColumnsByBoard): where the name and emails are read.
  contactColumnsByBoard: Record<string, PersonContactColumns>;
}

export interface PersonContactColumns { firstName: string; lastName: string; personalEmail: string; householdEmail: string }

// The Grants & Contracts board the nightly `grants` duty reads to find awarded grants that no
// Donations gift links to, so the Donor Roll Call board doesn't silently miss them (Felicia,
// 2026-12-14). Its Donations column is the two-way twin of Donations' Opportunity (Grants), so
// this one board read shows which grants have a gift. Null = duty off.
export interface GrantGiftsConfig {
  boardId: number;
  columns: { status: string; fiscalYear: string; donations: string; amount: string };
  // Status labels that mean the money is (or was) coming, e.g. Awarded, Completed.
  statusLabels: string[];
  // How many fiscal years before the current one to check (FY Secured labels like "FY2026").
  fiscalYearsBack: number;
}

// The printed report's lists (roll call spec §12, 2026-12-11): people, households and the
// anonymous row go on one list; an organization goes on the list its gifts' Funding Streams
// (rollups/classify.ts) put the most money on.
export interface RecognitionLists {
  individuals: string;
  // Funding Stream -> list, for an organization's gifts.
  byStream: Record<string, string>;
  // An organization's gift whose stream byStream doesn't name (an outright Donation, say).
  organizationsDefault: string;
}

// The Donor Roll Call board the nightly `rollcall` duty maintains: one row per donor per fiscal
// year, derived from Donations. Null = duty off. `people` is keyed by People / People (Historical)
// board id, each with its own column-id namespace.
export interface RollCallConfig {
  boardId: number;
  firstFiscalYear: number;
  excludedGiftTypes: string[];
  writesPerRun: number;
  columns: {
    fiscalYear: string; tier: string; type: string; listed: string; total: string; gifts: string;
    people: string; organization: string; reviewNote: string; rowKey: string;
    // Optional (spec §10.2): the row's Recognition Name as a cell of its own. Absent = not written.
    householdName?: string;
    // Optional (spec §11): turns mailing addresses on. Absent = the address columns below aren't read.
    mailingAddress?: string;
    // Optional (spec §12): a status column for the row's recognition list. Absent = not written.
    list?: string;
  };
  // Optional (spec §12): which list each row goes on. Absent = DEFAULT_RECOGNITION_LISTS.
  lists?: RecognitionLists;
  donations: {
    boardId: number;
    columns: {
      amount: string; date: string; status: string; fiscalYear: string; giftType: string; donorLink: string; matchedBy: string; anonymous: string;
      // Optional (spec §10.3): counted when Amount is blank. Absent = Amount only.
      inKindValue?: string;
      // Optional (spec §10.1): the staff-set year a gift is recognized in. Absent = every gift in its own year.
      recognitionFiscalYear?: string;
    };
  };
  people: Record<string, { householdId: string; householdGreeting: string; householdEmail: string; doNotSolicit: string; dontList: string; address?: string; doNotMail?: string }>;
  organizations: { boardId: number; columns: { recognitionName: string; dontList: string; address?: string } };
}

export interface OwnerColumns {
  // Machine-readable gift-history projection (docs/20 §5.5) — a text column.
  giftLedgerJson: string;
  lifetimeGiving: string;
  giftCount: string;
  firstGift: string;
  thisYearAmount: string;
  thisYearCount: string;
  lastYearAmount: string;
  lastYearCount: string;
  largestGift: string;
  smallestGift: string;
  averageGift: string;
  lastGiftDate: string;
  lastGiftAmount: string;
  membership?: OwnerMembershipColumns;
  organizationalGiving?: string;   // People boards only — Organizations have no driven-giving concept.
  donorLevel?: string;             // status column; written only when donationRollups.donorLevel is set.
  hasActiveRecurringGift?: string; // checkbox; People boards only, kept by the `recurring` duty.
}

// The eight membership columns on a People-type owner board. Absent on Organizations: an
// owner whose board has no entry never gets a membership write (spec "The rule").
export interface OwnerMembershipColumns {
  status: string;
  tier: string;
  since: string;
  until: string;
  currentTermStart: string;
  memberType: string;
  lapseCount: string;
  lastLapsed: string;
}

// donationRollups.membership.termChange — activity dated on or after fromISO earns termMonths
// instead of the base term (the 12-month change, decided Dec 17, 2026).
export interface TermChange { fromISO: string; termMonths: number }

// donationRollups.membership — the Create_members rule, in Monday terms. null = feature off.
export interface MembershipConfig {
  fromISO: string;
  eligibleGiftTypes: string[];
  minAmountCents: number;
  termMonths: number;
  termChange?: TermChange | null;   // absent or null = one term for every date
  lifetimeThresholdCents: number;
  // pending: the label for someone signed up to volunteer who is not a current member (the
  // Volunteer's Journey "pending membership"). Absent = never written.
  statusLabels: { active: string; lapsed: string; pending?: string };
  // The People boards whose Membership Status has the Pending label; absent = every membership
  // board. Monday refuses a label a status column doesn't have, so list only boards that have it.
  pendingOwnerBoards?: string[];
  tierLabels: { member: string; lifetime: string };
  typeLabels: { new: string; continuing: string; lapsedRenewal: string; lifetime: string };
}

// A volunteer-activity source board (attendance rows, each linking an event with a start date).
export interface VolunteerBoardConfig {
  boardId: number;
  columns: { attendee: string; event: string; attendance: string; role: string; hours: string | null };
  eventBoard: { boardId: number; columns: { start: string } };
  volunteerRoleLabels: string[];
  countedAttendanceLabels: string[];
}

// A historical volunteer-hours board (one row per volunteer shift).
export interface HistoricalVolunteerBoardConfig {
  boardId: number;
  // `historical` (optional) is the Historical checkbox. Configured: a row that is not Historical
  // (a live Eventbrite sign-up, which has no hours) counts on status + Volunteer link + date
  // alone, while a Historical row (migrated 2014-2020) still needs Hours >= 1. Absent: every row
  // needs Hours >= 1, as before.
  columns: { volunteer: string; date: string; hours: string; status: string; historical?: string };
  countedStatusLabels: string[];
  // Status labels of a sign-up still to come (RSVP, Confirmed): with membership.statusLabels.pending
  // set, a person with such a row dated today or later and no current membership is Pending.
  // Absent = no Pending from this board.
  pendingStatusLabels?: string[];
}

// donationRollups.donorLevel — the Salesforce "Major (Lifetime >= 500 or Largest > 200)" and
// "Major Donors (+5K)" report definitions as one status (spec 2026-09-29 §4). null = feature off.
export interface DonorLevelConfig {
  leadershipLifetimeCents: number;
  majorLifetimeCents: number;
  majorLargestCents: number;
  labels: { leadership: string; major: string; donor: string };
}

// 'dropped': consumed (or enqueued) under the write switch's `off` — a dry run, never to be
// written later. Terminal like 'written', so the nightly requeue (listStuck) never picks it up;
// a later delivery for the same item resets it to 'received' (upsertPending).
export type PendingStatus = 'received' | 'queued' | 'written' | 'failed' | 'dropped';

export type RecomputeKind = 'donation' | 'registration' | 'affiliation';

export interface PendingRow {
  donationItemId: string;
  donationBoardId: string;
  eventId: string;
  status: PendingStatus;
  ownerItemId: string | null;
  ownerBoard: string | null; // the real Monday board id the owner lives on
  error: string | null;
  receivedAt: string;
  writtenAt: string | null;
  kind: RecomputeKind;
}

export interface Env {
  DB: D1Database;
  RECOMPUTE_QUEUE: Queue<RecomputeQueueMessage>;
  // Monday access: the monday-auth broker's SyncToken entrypoint (a worker binding in cloudflare.config.ts). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  MONDAY_WEBHOOK_SECRET?: string;
  // Staff sync app's Signing Secret (issue GL#110, src/mondayJwt.ts): set = verify any webhook JWT
  // present; MONDAY_WEBHOOK_JWT_REQUIRED = "true" (a text binding) also rejects deliveries without one.
  MONDAY_SIGNING_SECRET?: string;
  MONDAY_WEBHOOK_JWT_REQUIRED?: string;
  // Bearer secret for the /custodian/* routes (issue GL#63). Unset = those routes 401 everything.
  CUSTODIAN_SECRET?: string;
  // Provisioned in cloudflare.config.ts — see README "Reliability: traffic and cost limits".
  REQUEST_RATE_LIMITER: RateLimit;
  // Set only by cloudflare.config.ts's sandbox mode (a text binding). Unset = production. See src/environment.ts.
  ENVIRONMENT?: string;
  // The write switch's KV namespace (src/flags.ts). Unbound reads as `unknown`: nothing writes.
  FLAGS?: KVNamespace;
}

// writeStamp (flags.ts): 'dropped' on a message the webhook enqueued while writes were `off`, so
// the consumer dry-runs it whatever the mode is by then. Absent = live.
export interface RecomputeQueueMessage extends WriteStamp {
  kind?: RecomputeKind;
  // donationItemId is the triggering item: a Donations item for kind 'donation' (the default), an
  // Event Registrations item for kind 'registration', an Affiliations item for kind 'affiliation'.
  // The name predates both.
  donationItemId: string;
  // Which Donations *era* board this donation lives on — needed to resolve its Donor
  // link using that board's own column ids (see DonationBoardConfig).
  donationBoardId: string;
  // The column whose change raised the webhook (donation kind only; absent for item-level events
  // and for messages enqueued before this field existed). A non-Donor-link column on a donation D1
  // already links lets the consumer coalesce with no Monday call (issue GL#89).
  columnId?: string;
  // Set when this message recomputes a specific OWNER rather than resolving one from the
  // donation: the owner a gift just moved away from (issue GL#26). donationItemId is then the gift
  // that left, kept for logs. Always recomputed — never coalesced away.
  ownerItemId?: string;
  ownerBoardId?: string;
  // Set by the custodian sweep, whose point is rewriting the owner even if nothing changed: the
  // consumer never coalesces it away, even when its representative gift has an open pending row.
  sweep?: boolean;
  // Set on bulk work (the sweep, a membership all=true backfill): the consumer holds it to
  // midnight UTC once the account's Monday daily usage passes custodian.bulkDailyShare.
  // Live recomputes never carry it.
  bulk?: boolean;
}

// donationRollups.sponsorships — the Sponsorships section on Organizations items' descriptions.
// Null = duty off.
export interface SponsorshipsConfig {
  organizationsBoardId: number;
  giftTypes: string[];
  inKindGiftTypes: string[];
  yearBasis: 'calendar' | 'fiscal';
  windowYears: number;              // integer >= 1
  pipelineBoards: Record<string, string>; // pipeline board id -> event name; "" when group titles name the event ("2027 Annual Gala")
}
