import type { MondayTokenSource } from './monday/graphql';
import type { WriteQueueMessage } from './consumer/processBatch';
import type { EmployerAnswerSink } from './consumer/employerAnswer';
import type { NewsletterSink } from './consumer/newsletterOptIn';

// Ledger statuses. 'received'/'queued' are the route's; the consumer ends a row at 'written'
// (a Donations item exists for it), 'skipped' (not giving: unmapped status or a free order — see
// docs/superpowers/specs/2026-10-06-eventbrite-orders-design.md) or 'failed'.
export type OrderStatus = 'received' | 'queued' | 'written' | 'skipped' | 'failed';

// One row per Eventbrite order this Worker has heard about. Deliberately no name, email or
// payload: the consumer re-fetches the order from Eventbrite on every run, so nothing personal
// needs to sit in D1 and there is no retention purge.
export interface OrderRow {
  orderId: string;
  eventId: string | null;
  lastAction: string;
  status: OrderStatus;
  eventbriteStatus: string | null;
  amount: string | null;
  currency: string | null;
  orderCreated: string | null;
  matchedDonorItemId: string | null;
  mondayItemId: string | null;
  error: string | null;
  deliveries: number;
  receivedAt: string;
  writtenAt: string | null;
}

// The attendee/event ledgers reuse the order statuses: received → queued → written | skipped | failed.
export type LedgerStatus = OrderStatus;

// One row per Eventbrite event this Worker has heard about. Ids, times and statuses only — no
// payload, as with orders.
export interface EventRow {
  eventId: string;
  mondayItemId: string | null;
  startsAt: string | null;
  endsAt: string | null;
  locationKey: string | null;
  eventbriteStatus: string | null;
  status: LedgerStatus;
  lastAction: string;
  error: string | null;
  deliveries: number;
  receivedAt: string;
  writtenAt: string | null;
}

// One row per Eventbrite attendee. No name or email: the consumer re-fetches the attendee.
export interface AttendeeRow {
  attendeeId: string;
  eventId: string;
  mondayItemId: string | null;
  matchedPersonItemId: string | null;
  status: LedgerStatus;
  lastAction: string;
  error: string | null;
  deliveries: number;
  receivedAt: string;
  writtenAt: string | null;
}

export interface MondayBoards {
  'donations:live': number | null;
  'people-live': number | null;
  events: number | null;
  'event-registrations': number | null;
  // The Volunteers board: sign-ups on a volunteer program's events land here, never on Event Registrations.
  volunteers: number | null;
  // Set when the config has a pledge block. Here, not in the block, so the write switch's dry run names it.
  'pledge-to-ride'?: number | null;
}

export type PledgeField = 'zip' | 'daysPledged' | 'riderType' | 'heardAbout' | 'whoAsked' | 'consent' | 'employer';

// One pledge campaign. Questions change every year, so everything keys on this event's own ids.
export interface PledgeEventConfig {
  year: number;
  // Eventbrite question id to field. An answered question in neither this nor ignoreQuestions goes to Other Answers.
  questions: Record<string, PledgeField>;
  ignoreQuestions: string[];
  // Eventbrite's exact answer text to the label; answers are bilingual and can't be split reliably.
  choices: Record<string, string>;
  // The exact answers that tick Contact Consent. Anything else leaves it blank.
  consentValues: string[];
}

export interface PledgeConfig {
  // An event whose name contains this and isn't in `events` raises an alarm (processEvent).
  nameMatch: string;
  columns: {
    attendeeIdColumn: string;
    yearColumn: string;
    statusColumn: string;
    dateColumn: string;
    emailColumn: string;
    detailsColumn: string;
    zipColumn: string;
    countyColumn: string;
    daysPledgedColumn: string;
    riderTypeColumn: string;
    heardAboutColumn: string;
    whoAskedColumn: string;
    consentColumn: string;
    otherAnswersColumn: string;
  };
  // County label to 5-digit zips. A well-formed zip on no list is Outside; blank or malformed is Unknown.
  zipCounty: Record<string, string[]>;
  // Eventbrite event id to its setup. An attendee of one of these goes to the pledge board only.
  events: Record<string, PledgeEventConfig>;
}

// The staff-built Bike Education Lifecycle Tracker
// (docs/superpowers/specs/2026-11-04-event-counts-design.md).
export interface TrackerConfig {
  boardId: number;
  crmEventColumn: string;
  registeredColumn: string;
  checkedInColumn: string;
  noShowColumn: string;
  dateColumn: string;
  statusColumn: string;
  funderColumn: string;
  // Rows in these statuses get nothing.
  skipStatusLabels: string[];
  // Funder label to Grant label. A Funder not here means no grant.
  grantByFunder: Record<string, string>;
  // YYYY-MM-DD: rows dated earlier get no totals, or no Grant.
  startDate: string;
  grantStartDate: string;
  // Fill a row's blank CRM Event with its Eventbrite event (src/tracker/link.ts). Off when absent.
  autoLink?: boolean;
}

export type AmountSource = 'gross' | 'base_price';

export interface EventbriteSyncConfig {
  monday: {
    apiUrl: string;
    boards: MondayBoards;
  };
  eventbrite: {
    // Base of the v3 API, no trailing slash. The route also requires every delivery's api_url
    // to start with it (webhook/validate.ts), so a fork pointing at a mock server sets it once.
    apiUrl: string;
    // SVBC's Eventbrite organization id. When set, a delivery whose config.user_id names a
    // different organization is acknowledged and ignored. Also what scripts/backfill-orders.mjs
    // lists orders under. null skips the check.
    organizationId: string | null;
    // Webhook actions this Worker processes; anything else is acknowledged and ignored.
    actions: string[];
  };
  eventbriteSync: {
    // Text column on the Donations board holding the bare Eventbrite order id: the idempotency
    // key and the adopt-before-create lookup key. Required — the consumer refuses to write while
    // this is the REPLACE_WITH_COLUMN_ID placeholder (the column is a prerequisite; README).
    orderIdColumn: string;
    amountColumn: string;
    statusColumn: string;
    dateColumn: string;
    // Which Eventbrite cost the Amount is: `gross` (what the buyer paid, fees and tax included —
    // SVBC's choice, spec decision 6) or `base_price` (organizer revenue net of Eventbrite fees).
    amountSource: AmountSource;
    // The currency the Donations Amount column is in (ISO 4217, "USD"). An order whose cost is in
    // any other currency is not written: it is recorded failed for a human, never as dollars.
    currency: string;
    // A free order (amount 0) with no Donations item yet is not giving: mark it skipped. An
    // order already on the board is always updated regardless.
    skipFreeOrders: boolean;
    // Eventbrite order status → Donations Status label. An unmapped status is skipped, never
    // written — `started`, `pending` and `abandoned` are not money.
    statusLabelMap: Record<string, string>;
    // Donations item name; placeholders {buyer}, {event}, {orderId}.
    itemNameTemplate: string;
    // First-write stamps, each null to disable — same semantics as funraise-sync.
    thankYouSentColumn: string | null;
    giftTypeColumn: string | null;
    giftTypeValue: string;
    fiscalYearColumn: string | null;
    // People board email column (lookup by bare address; create writes { email, text }) and the
    // Donations board's Donor connect column.
    donorEmailColumn: string;
    donorFirstNameColumn: string;
    donorLastNameColumn: string;
    donorLinkColumn: string;
  };
  // The attendee/event feed: Eventbrite events → Events board, attendees → Event Registrations,
  // and the class email send page (docs/superpowers/specs/2026-11-03-class-emails-from-monday-design.md).
  attendeeSync: {
    // Webhook actions the attendee/event route processes; anything else is acknowledged and ignored.
    actions: string[];
    // Eventbrite organizer id → Program label (Events board Program column). Unlisted = Public.
    programByOrganizer: Record<string, string>;
    // Programs whose attendees get Role = Volunteer.
    volunteerPrograms: string[];
    // Shift subitems on the Events board (src/shifts/syncShifts.ts): one subitem per Eventbrite ticket
    // type of a volunteer listing, with its capacity and how many have signed up. Absent or null = off.
    shifts?: ShiftsConfig | null;
    // Programs whose registrations get a Home Zip from the attendee's custom answers.
    zipPrograms: string[];
    events: {
      eventbriteIdColumn: string;
      dateColumn: string;
      endColumn: string;
      venueColumn: string;
      addressColumn: string;
      cityColumn: string;
      programColumn: string;
      eventStatusColumn: string;
      sourceColumn: string;
      urlColumn: string;
      // The Events board link column holding the class's send-page link.
      sendLinkColumn: string;
      // The Events board's Grant dropdown, written from the tracker's Funder. The placeholder is fine
      // while attendeeSync.tracker is null.
      grantColumn: string;
    };
    registrations: {
      attendeeIdColumn: string;
      attendeeNameColumn: string;
      attendeeEmailColumn: string;
      // A text column: phones are free text and kept as entered. The placeholder writes no phone.
      attendeePhoneColumn: string;
      firstNameColumn: string;
      attendanceColumn: string;
      sourceColumn: string;
      roleColumn: string;
      eventLinkColumn: string;
      attendeeLinkColumn: string;
      classDateColumn: string;
      classDayColumn: string;
      classLocationColumn: string;
      homeZipColumn: string;
      // Text, written with Home Zip. The placeholder writes no county.
      homeCountyColumn: string;
      // Dropdown: how the attendee found out about the class (attendeeSync.heardAbout). The placeholder writes nothing.
      heardAboutColumn: string;
      // Second link to the event, two-way, so its registrants show on the event's card.
      registrantsLinkColumn: string;
    };
    // Volunteers board: Eventbrite attendees on volunteering events become items here.
    volunteers: {
      attendeeIdColumn: string;
      attendeeNameColumn: string;
      attendeeEmailColumn: string;
      jobColumn: string;
      dateColumn: string;
      statusColumn: string;
      historicalColumn: string;
      volunteerLinkColumn: string;
      eventColumn: string;
      listingColumn: string;
      // Eventbrite's ticket class name (e.g. "Shift 1"), so one person's two shifts don't read as a
      // duplicate (GL#115). The placeholder writes nothing, and doesn't count toward volunteerBoardMode.
      ticketTypeColumn: string;
      // For the shift lead's contact list ("Upcoming by event" view). Text, like the registrations' phone;
      // the placeholder writes nothing.
      attendeePhoneColumn: string;
      // When the listing runs ("8:00 AM–12:00 PM"), which tells two same-named shift listings apart
      // (#5). The placeholder writes nothing, and doesn't count toward volunteerBoardMode.
      shiftTimeColumn: string;
      // The coordinator's start and end for the row's role (Shift), as Monday Hour columns: staff set
      // them and the sync copies agreed ones to new sign-ups, never the listing's own times. A
      // per-Shift email states them, and Hours uses them. The placeholder writes nothing, and doesn't
      // count toward volunteerBoardMode.
      startTimeColumn: string;
      endTimeColumn: string;
      // The board's Hours (numbers): the event's scheduled length, written once on a Completed sign-up
      // whose Hours is blank (#182). The placeholder writes nothing.
      hoursColumn: string;
      // Where the sign-up came from: the Eventbrite tracking link (attendee.affiliate, the aff= code),
      // written as Eventbrite reports it. Optional; absent or the placeholder writes nothing.
      recruitmentSourceColumn?: string;
    };
    // The most hours credited for each Pacific calendar day a volunteer event spans (#182).
    volunteerHoursCapPerDay: number;
    // Eventbrite events too large for Monday's two-way link (cell_limit_exceeded); no registrants link.
    registrantsLinkExcludedEventIds: string[];
    // The class email send page. pageUrl is the page's https URL (null until deployed);
    // sandboxRecipient, when set, receives every class email in place of the attendee (null in production).
    classEmails: {
      pageUrl: string | null;
      sandboxRecipient: string | null;
    // The "Logged email" custom activity, or null to post no Emails & Activities entries.
    timelineActivityId: string | null;
    };
    // People board email column used to match attendees to People.
    peopleEmailColumn: string;
    // Home ZIP to county, on top of pledge.zipCounty (mapping/homeCounty.ts). Overrides win: a ZIP
    // to the label it's counted under. Lists are like pledge.zipCounty's.
    zipCounty: { lists: Record<string, string[]>; overrides: Record<string, string> };
    // The order form's "How did you find out about this class?" (mapping/heardAbout.ts).
    heardAbout: HeardAboutConfig;
    // The question list: multiple-choice questions on class, ride and volunteer forms, for staff to
    // tick (consumer/questionList.ts). Null lists and writes nothing.
    questionList: QuestionListConfig | null;
    // The Education Tracker's totals and Grant (src/tracker/sweep.ts); null turns the job off.
    tracker: TrackerConfig | null;
  };
  pledge?: PledgeConfig;
  // Employer answers handed to impact-attribution's EmployerAnswers RPC (GL#127). Off unless
  // `enabled` and the EMPLOYER_ANSWERS binding is present.
  employerAnswers: { enabled: boolean };
  // Newsletter opt-ins handed to mailchimp-sync's PreferenceSync RPC. Off unless `enabled` and the
  // NEWSLETTER binding is present.
  newsletterOptIn: NewsletterOptInConfig;
}

// The order-form question asking how someone found out about a class, by its wording (an id belongs to
// one event), and each choice's text to its label on Event Registrations' Heard About It.
export interface HeardAboutConfig {
  questions: string[];
  choices: Record<string, string>;
}

// The board that lists the forms' questions, one item per question and kind of event, named by its wording.
export interface QuestionListConfig {
  boardId: number;
  // Text: the wording without case, accents or punctuation, which finds the row again.
  keyColumn: string;
  // Text: the event whose form showed it first.
  seenOnColumn: string;
  // Checkbox staff fill: ticked means save the answers.
  saveColumn: string;
  // Text: the id of the question's dropdown on Event Registrations or Volunteers, once made.
  columnIdColumn: string;
  // Status: "Classes and rides" or "Volunteering". Left out until the column exists.
  askedOnColumn?: string;
  // Text staff fill for a reworded question: the old wording, whose column it then shares. Left out
  // until the column exists.
  sameAsColumn?: string;
}

// The order-form question that asks for the newsletter, by its exact wording, and the answers that
// mean yes (src/mapping/newsletter.ts). Wording, not question ids: an id belongs to one event.
export interface NewsletterOptInConfig {
  enabled: boolean;
  questions: string[];
  yesAnswers: string[];
}

// Bindings (DB, queues, rate limiters) come from the generated Cloudflare.Env
// (`pnpm run typecheck` regenerates .cloudflare/types from cloudflare.config.ts with `cf workers types`);
// only secrets, the narrowed queue message type, and MONDAY_AUTH are declared here. MONDAY_AUTH is
// generated as an untyped Service, so it is omitted and restated as the broker's RPC shape.
export interface Env extends Omit<Cloudflare.Env, 'MONDAY_AUTH' | 'EMPLOYER_ANSWERS' | 'NEWSLETTER'> {
  WRITE_QUEUE: Queue<WriteQueueMessage>;
  // Monday access: the monday-auth broker's SyncToken entrypoint (a worker binding in cloudflare.config.ts). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  // impact-attribution's EmployerAnswers entrypoint (a worker binding in cloudflare.config.ts), restated as its RPC
  // shape. Bound in both environments; missing = the feature is off (spec "The binding is optional").
  EMPLOYER_ANSWERS?: EmployerAnswerSink;
  // mailchimp-sync's PreferenceSync entrypoint (a worker binding in cloudflare.config.ts), restated as its RPC
  // shape. Missing = newsletter opt-ins are off.
  NEWSLETTER?: NewsletterSink;
  // Eventbrite private token (`cf workers secrets update EVENTBRITE_PRIVATE_TOKEN`), sent as
  // `Authorization: Bearer` on every order fetch. Optional in the type because secrets aren't
  // declared in cloudflare.config.ts; the consumer fails every message (retry, then DLQ) until it is set.
  EVENTBRITE_PRIVATE_TOKEN?: string;
  // Shared secret required as `?secret=...` on the registered webhook URL, or as the
  // X-Webhook-Secret header (`cf workers secrets update EVENTBRITE_WEBHOOK_SECRET`). The route fails
  // closed (401 on every delivery) until it is set.
  EVENTBRITE_WEBHOOK_SECRET?: string;
  // Shared secret the class email send page presents in X-Class-Email-Secret (`cf workers secrets update
  // CLASS_EMAIL_SECRET`; the same value goes in the Apps Script's Script Properties). The
  // /class-emails routes answer 401 to everything while it is unset.
  CLASS_EMAIL_SECRET?: string;
  // Set only by cloudflare.config.ts's sandbox mode (a text binding). Unset = production. See src/environment.ts.
  ENVIRONMENT?: string;
}

// attendeeSync.shifts: the Events board's subitems board and its integration-owned columns.
export interface ShiftsConfig {
  subitemsBoardId: number;
  columns: {
    // The Eventbrite ticket class id, the key that finds a shift's subitem again.
    ticketClassId: string;
    // Eventbrite's quantity_total for the ticket type.
    capacity: string;
    // Eventbrite's quantity_sold for the ticket type: sign-ups still held (a canceled order frees its place).
    signedUp: string;
  };
}
