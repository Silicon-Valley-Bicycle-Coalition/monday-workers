// Validates a config/*.json at startup so a typo fails the first run loudly, not as a dashboard
// that quietly shows zeros. Column values are Monday column ids (each board's own), as in
// eventbrite-sync and mailchimp-sync, so a renamed column title doesn't break the feed.

export const EMAIL_METRICS = ['sent', 'bounced', 'spam', 'unsubscribed', 'renewed', 'gave', 'giftTotal', 'registered'] as const;
export type EmailMetric = (typeof EMAIL_METRICS)[number];

export interface FeedConfig {
  monday: { apiUrl: string };
  // How many calendar months the feed covers, the current (partial) month included.
  months: number;
  // A dollar cell built from fewer gifts than this is published blank (its count still shows),
  // so the all-staff dashboard can't be read back to one person's gift.
  minCellGifts: number;
  // A dollar cell where one gift is more than this share of the total is blank too.
  dominantShare: number;
  donations: {
    boardId: number;
    receivedLabel: string;
    columns: { donor: string; amount: string; date: string; status: string; fundingStream: string };
  };
  events: { boardId: number; columns: { date: string; program: string } };
  registrations: {
    boardId: number;
    attendedLabel: string;
    canceledLabel: string;
    columns: { attendance: string; event: string };
  };
  emailResults: { boardId: number; columns: { stage: string; month: string } & Record<EmailMetric, string> };
}

type Json = Record<string, unknown>;

function obj(raw: unknown, path: string): Json {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config: ${path} must be an object`);
  return raw as Json;
}

function str(o: Json, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new Error(`config: ${path}.${key} must be a non-empty string`);
  return v;
}

// A column id, never a placeholder like REPLACE_WITH_COLUMN_ID left from setup.
function columnId(o: Json, key: string, path: string): string {
  const v = str(o, key, path);
  if (!/^[a-z0-9_]+$/.test(v)) throw new Error(`config: ${path}.${key} must be a Monday column id`);
  return v;
}

function int(o: Json, key: string, path: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`config: ${path}.${key} must be an integer from ${min} to ${max}`);
  return v;
}

function share(o: Json, key: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !(v >= 0.5 && v < 1)) throw new Error(`config: ${key} must be a number from 0.5 up to (not including) 1`);
  return v;
}

function columns<K extends string>(raw: unknown, path: string, keys: readonly K[]): Record<K, string> {
  const o = obj(raw, path);
  return Object.fromEntries(keys.map((k) => [k, columnId(o, k, path)])) as Record<K, string>;
}

export function validateConfig(raw: unknown): FeedConfig {
  const root = obj(raw, 'config');
  const monday = obj(root.monday, 'monday');
  const apiUrl = str(monday, 'apiUrl', 'monday');
  if (!apiUrl.startsWith('https://')) throw new Error('config: monday.apiUrl must start with https://');

  const donations = obj(root.donations, 'donations');
  const events = obj(root.events, 'events');
  const registrations = obj(root.registrations, 'registrations');
  const emailResults = obj(root.emailResults, 'emailResults');

  return {
    monday: { apiUrl },
    months: int(root, 'months', 'config', 1, 120),
    minCellGifts: int(root, 'minCellGifts', 'config', 1, 100),
    dominantShare: share(root, 'dominantShare'),
    donations: {
      boardId: int(donations, 'boardId', 'donations', 1),
      receivedLabel: str(donations, 'receivedLabel', 'donations'),
      columns: columns(donations.columns, 'donations.columns', ['donor', 'amount', 'date', 'status', 'fundingStream'] as const),
    },
    events: {
      boardId: int(events, 'boardId', 'events', 1),
      columns: columns(events.columns, 'events.columns', ['date', 'program'] as const),
    },
    registrations: {
      boardId: int(registrations, 'boardId', 'registrations', 1),
      attendedLabel: str(registrations, 'attendedLabel', 'registrations'),
      canceledLabel: str(registrations, 'canceledLabel', 'registrations'),
      columns: columns(registrations.columns, 'registrations.columns', ['attendance', 'event'] as const),
    },
    emailResults: {
      boardId: int(emailResults, 'boardId', 'emailResults', 1),
      columns: columns(emailResults.columns, 'emailResults.columns', ['stage', 'month', ...EMAIL_METRICS] as const),
    },
  };
}
