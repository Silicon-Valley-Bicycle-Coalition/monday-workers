import type { MondayTokenSource } from './monday/graphql';
import type { FunraiseQueueMessage } from './consumer/processBatch';
import type { EmployerAnswerSink } from './consumer/employerAnswer';

// Funraise fires one webhook per organization and only for transactions (help.funraise.io
// "Webhooks"; decided 2026-09-18, docs/superpowers/specs/2026-09-18-funraise-subscriptions-
// poller-design.md). Subscriptions are polled, not delivered, and registrations have no source.
// Kept as a named type because the D1 `events.entity_type` column stores it.
export type EntityType = 'transaction';
export type EventStatus = 'received' | 'matched' | 'queued' | 'written' | 'failed' | 'needs_review';

export interface EventRow {
  eventId: string;
  entityType: EntityType;
  entityId: string;
  rawPayload: string;
  matchedDonorItemId: string | null;
  mondayItemId: string | null;
  status: EventStatus;
  error: string | null;
  receivedAt: string;
  writtenAt: string | null;
}

export interface MondayBoards {
  'donations:live': number | null;
  'recurring-gifts': number | null;
  'people-live': number | null;
}

// The Recurring Gifts board columns the subscriptions poller writes. Each is a Monday column id
// or null to skip that column (a fork whose board lacks it).
export interface RecurringGiftColumns {
  funraiseId: string | null;
  donor: string | null;
  installmentAmount: string | null;
  annualizedValue: string | null;
  frequency: string | null;
  status: string | null;
  nextPayment: string | null;
  designation: string | null;
  companyMatch: string | null;
  matchEmployer: string | null;
}

export interface SubscriptionsPollConfig {
  enabled: boolean;
  columns: RecurringGiftColumns;
  // Annualized Value = installment × multiplier[frequency]; a frequency missing here leaves the
  // column unset (docs/03: computed, never copied).
  frequencyMultiplier: Record<string, number>;
  // Funraise subscription status → Recurring Gifts board Status label. Unmapped → column unset.
  statusLabelMap: Record<string, string>;
  // Prefix for the Funraise ID link's url; the bare id is the link text.
  funraiseLinkBase: string;
  // Pages (of ten rows) one run may process. Workers Free allows 50 external subrequests per
  // invocation and one page costs up to ~45, so the shipped value is 1; the poll resumes from
  // its cursor next hour. Raise on Workers Paid. The one-time bootstrap walk runs locally.
  maxPagesPerRun: number;
}

export interface FunraiseSyncConfig {
  monday: {
    apiUrl: string;
    boards: MondayBoards;
  };
  funraiseSync: {
    // Funraise transaction field path (relative to the delivery's `data`) → Donations column id.
    columnMap: Record<string, string>;
    // Field path for the Donations item name, and for the transaction's own id (dedup key).
    itemNameField: string;
    entityIdField: string;
    // Monday text column on the Donations board holding the Funraise transaction id; enables the
    // consumer's orphan-recovery lookup before create. null disables it.
    entityIdColumn: string | null;
    // Checkbox column on the Donations board, set true on a transaction's first write only —
    // Funraise's own transaction-time donor receipt already covers acknowledgment (migration-plan.md
    // Decisions Needed, Option 2). null disables it.
    thankYouSentColumn: string | null;
    // Text column on the Donations board stamped with giftTypeValue on a transaction's first
    // write only — donation-rollups' membership rule only counts gifts whose Gift Type is in its
    // eligible list (spec 2026-09-15), and staff may later reclassify a gift, so updates never
    // touch it. null disables the stamp. A transaction carrying `fundraisingEvent` (a paid ticket)
    // gets eventGiftTypeValue instead, so a ticket never extends a membership.
    giftTypeColumn: string | null;
    giftTypeValue: string;
    eventGiftTypeValue: string;
    // Status column on the Donations board stamped with paymentMethodValue on a transaction's first
    // write only, so staff can tell an online gift from a check or cash they entered. The label says
    // where the gift came from, not how the donor paid (README, "Payment Method"). It must already
    // exist on the column: Monday refuses the whole create otherwise. null disables the stamp.
    paymentMethodColumn: string | null;
    paymentMethodValue: string;
    // Text column on the Donations board holding the SVBC fiscal year (July–June, named for the
    // calendar year it ends in) that the gift falls in, derived from the transaction's
    // `donationDate` on first write only — it isn't a Funraise field, so columnMap can't map it.
    // salesforce-import stamps the same column on every migrated gift; donation-rollups reads it
    // and derives from Date when blank but never backfills (decision 2026-09-17). null disables it.
    fiscalYearColumn: string | null;
    // First SVBC fiscal year (named for the calendar year it ends in) that salesforce-import kept
    // active on the Donations board; gifts in earlier years were archived, which the adopt-before-
    // create lookup can't see. A transaction with no existing item and a fiscal year before this
    // is flagged `needs_review` instead of creating a duplicate. It is the importer's
    // `cutoffFY`: cutover fiscal year − donationsActiveFiscalYears + 1. null disables the check.
    oldestActiveFiscalYear: number | null;
    // Connect column on the Donations board pointing at the Recurring Gifts board; set on every
    // write of an installment (a transaction carrying `subscription.id`). null disables it.
    recurringGiftLinkColumn: string | null;
    // When true, the consumer maps each gift from Funraise's own record
    // (GET /api/v1/crm/donation/{id}) instead of the webhook body, so a forged delivery can't put
    // its values on the board. Needs FUNRAISE_API_KEY. false trusts the body (a fork without a key).
    rereadFromFunraise: boolean;
    rawPayloadRetentionDays: number;
    unresolvedPayloadRetentionDays: number;
    donorExternalIdField: string;
    donorExternalIdColumn: string;
    donorEmailColumn: string;
    donorNameField: string;
    donorFirstNameField: string;
    donorLastNameField: string;
    donorFirstNameColumn: string;
    donorLastNameColumn: string;
    donorLinkColumn: string;
    emailFieldPrecedence: string[];
    statusField: string;
    statusValueMap: Record<string, string>;
    doNotMigrateFields: string[];
  };
  subscriptionsPoll: SubscriptionsPollConfig;
  // The matching-gift company on one-time gifts, handed to impact-attribution's EmployerAnswers
  // RPC (GitHub #6). Off unless `enabled` and the EMPLOYER_ANSWERS binding is present.
  employerAnswers: { enabled: boolean };
}

// Bindings (DB, queues, rate limiters) come from the generated Cloudflare.Env
// (`pnpm run typecheck` regenerates .cloudflare/types from cloudflare.config.ts with `cf workers types`);
// only secrets and narrowed queue message and binding types are declared here. MONDAY_AUTH is
// generated as an untyped Service, so it is omitted and restated as the broker's RPC shape;
// EMPLOYER_ANSWERS likewise, as impact-attribution's EmployerAnswers RPC.
export interface Env extends Omit<Cloudflare.Env, 'MONDAY_AUTH' | 'EMPLOYER_ANSWERS'> {
  WRITE_QUEUE: Queue<FunraiseQueueMessage>;
  // Monday access: the monday-auth broker's SyncToken entrypoint (cloudflare.config.ts worker binding). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  // impact-attribution's EmployerAnswers entrypoint (cloudflare.config.ts worker binding). Optional: removing
  // the binding switches the hand-over off.
  EMPLOYER_ANSWERS?: EmployerAnswerSink;
  // Shared secret required as `?secret=...` on the registered Funraise webhook URL
  // (`cf workers secrets update FUNRAISE_WEBHOOK_SECRET --worker <name>`). Optional in the type because
  // secrets aren't declared in cloudflare.config.ts — the webhook route fails closed
  // (401 on every delivery) until it is set.
  FUNRAISE_WEBHOOK_SECRET?: string;
  // Funraise REST API key (`cf workers secrets update FUNRAISE_API_KEY --worker <name>`), used only by the
  // subscriptions poller and the consumer's never-seen-subscription lookup. Optional for the
  // same reason; the poll logs and skips until it is set.
  FUNRAISE_API_KEY?: string;
  // Set only by the ENVIRONMENT text binding in cloudflare.config.ts's sandbox mode. Unset = production. See src/environment.ts.
  ENVIRONMENT?: string;
}
