import type { MondayTokenSource } from './monday/graphql';
import type { BenevityQueueMessage } from './consumer/processBatch';

export interface MondayBoards {
  donations: number | null;
  organizations: number | null;
  people: number | null;
  affiliations: number | null;
  benevityUploads: number | null;
}

export interface DonationsColumns {
  donor: string;
  matchedBy: string;
  amount: string;
  date: string;
  disbursementDate: string;
  fiscalYearEnding: string;
  status: string;
  giftType: string;
  anonymousDonor: string;
  transactionId: string;
}

export interface WorklistColumns {
  reason: string;
  name: string;
  email: string;
  company: string;
  amount: string;
  date: string;
}

// The worklist's staff-facing Retry status column (GL#34). Staff set `retry` on a worklist item
// once they've fixed what it reported; the Worker re-queues the row (or every row of a block)
// and sets `queued`, then `done` once the row is written or `needsReview` if it fails again.
// New worklist items start at `needsReview`. Every label must exist on the column.
export interface RetryColumnConfig {
  column: string;
  labels: {
    needsReview: string;
    retry: string;
    queued: string;
    done: string;
  };
}

export interface UploadsBoardConfig {
  fileColumn: string;
  // The board's Uploads group, where a Box drop-off creates the item its CSV is attached to.
  uploadsGroupId: string;
  worklistGroupId: string;
  worklistColumns: WorklistColumns;
  // Text column on the Uploads board holding each worklist item's key (Transaction ID, or
  // "disbursement <id>" for a block) — the pre-create lookup that keeps a retried write from
  // posting a second worklist item (GL#34). Null/absent until the column is provisioned.
  worklistKeyColumn?: string | null;
  // Null/absent until the column exists: retry webhooks are then ignored and no labels written.
  retry?: RetryColumnConfig | null;
}

// The Box folder reports are dropped into (design: 2026-12-10-benevity-box-dropoff-design.md).
// Base URLs live in config so a test can point them at a fake.
export interface BoxDropoffConfig {
  folderId: string;
  platformLabel: string;
  apiUrl: string;
  uploadUrl: string;
  tokenUrl: string;
}

export interface BenevityImportConfig {
  // Null until the environment has its own Box folder: the drop-off is then off.
  box: BoxDropoffConfig | null;
  monday: {
    apiUrl: string;
    // The Monday account a webhook JWT must name (src/mondayJwt.ts). Unset with a signing secret
    // set = every delivery refused.
    accountId?: number;
    boards: MondayBoards;
  };
  benevityImport: {
    // ISO date (YYYY-MM-DD). A disbursement whose Period Ending is before this is skipped whole:
    // it is assumed to be in the migrated Salesforce history, which has no Transaction IDs to
    // dedupe against. Set it to the day after the Period Ending of the last disbursement staff
    // keyed into Salesforce. It gates on the disbursement, never on a row's Donation Date (GL#40):
    // Benevity pays out weeks after the gift, so a new disbursement is full of older-dated rows.
    minDisbursementDate: string;
    donationsColumns: DonationsColumns;
    // Status column and label stamped on a gift when it is created, never on a re-import, so a
    // staff correction holds. The label must already exist on the column: Monday refuses the whole
    // create otherwise. Null or absent leaves Payment Method blank.
    paymentMethod?: { column: string; label: string } | null;
    // Monday's item-name pseudo-column id, used for name-based lookups. Almost always "name".
    organizationsNameColumn: string;
    // Text column on Organizations holding the other names staff list for an organization, separated
    // by semicolons (names contain commas). Checked when no item name matches exactly. Null or
    // absent turns the check off.
    organizationsAlsoKnownAsColumn?: string | null;
    peopleColumns: {
      personalEmail: string;
      householdEmail: string;
      employer: string;
    };
    affiliationsColumns: {
      person: string;
      organization: string;
      workEmail: string;
      status: string;
    };
    // Only affiliations with this Status count as employer evidence: a Draft is an unconfirmed
    // proposal (impact-attribution, GL#124) and a Former is a past job.
    affiliationsCurrentLabel: string;
    uploadsBoard: UploadsBoardConfig;
    // Raw Benevity "Company" string -> canonical Organizations item name, e.g.
    // {"Google": "Google, LLC"} (SVBC's reports say "Google"; its Organization is "Google, LLC"). A hit here is retried through the same name lookup as an
    // exact match, so it must be case-and-spelling-exact to the target Organization's name.
    // Staff add names in the Also known as column instead; this is the fallback for a deployment
    // without that column.
    organizationAliases: Record<string, string>;
    // Who a company match is credited to in Donor. 'person' (the default when absent): the
    // employee, as Salesforce did. 'organization': the company, as SVBC staff enter matches by
    // hand; the match is then never Anonymous, since the company is named. Matched By holds the
    // company either way.
    matchDonor?: 'person' | 'organization';
    // Which date goes in Donations Date (and Fiscal Year Ending, computed from it). 'donation'
    // (the default when absent): each row's own Donation Date. 'disbursement': the block's
    // Period Ending, the day Benevity paid, which is how SVBC books Benevity gifts in QuickBooks.
    // Benevity Disbursement Date holds Period Ending and the item name the Donation Date either way.
    giftDate?: 'donation' | 'disbursement';
    rawRowRetentionDays: number;
    unresolvedRowRetentionDays: number;
  };
}

// Bindings (DB, queues) come from the generated Cloudflare.Env
// (`pnpm run typecheck` regenerates .cloudflare/types from cloudflare.config.ts with `cf workers types`);
// only secrets and narrowed queue message and binding types are declared here. MONDAY_AUTH is
// generated as an untyped Service, so it is omitted and restated as the broker's RPC shape.
export interface Env extends Omit<Cloudflare.Env, 'MONDAY_AUTH' | 'MONDAY_WEBHOOK_JWT_REQUIRED'> {
  WRITE_QUEUE: Queue<BenevityQueueMessage>;
  // Monday access: the monday-auth broker's SyncToken entrypoint (cloudflare.config.ts worker binding). The
  // OAuth cutover is done and no deployment sets MONDAY_API_TOKEN (deleted 2026-11-19); it is read
  // only when the binding is missing, as under local `cf dev` with a token in .dev.vars.
  // tokenProviderFor (src/monday/graphql.ts) prefers the binding and throws if neither is set.
  MONDAY_AUTH?: MondayTokenSource;
  MONDAY_API_TOKEN?: string;
  // Shared secret required as `?secret=...` on the registered Monday webhook URL
  // (`cf workers secrets update BENEVITY_WEBHOOK_SECRET --worker <name>`). Optional in the type because
  // secrets aren't declared in cloudflare.config.ts — the webhook route fails closed (401 on every
  // delivery) until it is set, same convention as funraise-sync.
  BENEVITY_WEBHOOK_SECRET?: string;
  // The app's Signing Secret (src/mondayJwt.ts): set = verify any webhook JWT present;
  // MONDAY_WEBHOOK_JWT_REQUIRED = "true" (a text binding) also rejects deliveries without one.
  MONDAY_SIGNING_SECRET?: string;
  MONDAY_WEBHOOK_JWT_REQUIRED?: string;
  // Box app credentials and webhook signing keys, one app per environment. Optional in the type
  // because secrets aren't declared in cloudflare.config.ts; the drop-off stays off until all are set.
  BOX_CLIENT_ID?: string;
  BOX_CLIENT_SECRET?: string;
  BOX_ENTERPRISE_ID?: string;
  BOX_WEBHOOK_PRIMARY_KEY?: string;
  BOX_WEBHOOK_SECONDARY_KEY?: string;
  // Which deployment this isolate is — unset (production) or "sandbox". See src/environment.ts.
  ENVIRONMENT?: string;
}
