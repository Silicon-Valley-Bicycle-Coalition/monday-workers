// Validates config/*.json once per isolate, so a typo fails the first request loudly. Column ids
// are the same ones eventbrite-sync's attendeeSync config uses for these boards.

export interface ReportConfig {
  monday: { apiUrl: string };
  events: { boardId: number; dateColumn: string; programColumn: string; statusColumn: string; skipStatusLabels: string[] };
  registrations: {
    boardId: number; eventLinkColumn: string; attendeeLinkColumn: string; emailColumn: string;
    nameColumn: string; attendanceColumn: string; roleColumn: string; zipColumn: string;
  };
  tracker: {
    boardId: number; eventLinkColumn: string; dateColumn: string; funderColumn: string; statusColumn: string;
    skipStatusLabels: string[];
    // scripts/backfill-tracker.mjs only.
    backfill: { groupId: string; doneStatusLabel: string };
  };
  // Tracker Funder labels offered as checkboxes, with the name staff see. An empty Funder cell reads "Other".
  funders: { label: string; display: string }[];
  programs: string[];
  // aud "" = the Access application doesn't exist yet; every request is refused.
  access: { teamDomain: string; aud: string; allowedEmailDomain: string };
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

function boardId(o: Json, path: string): number {
  const v = o.boardId;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`config: ${path}.boardId must be a positive integer`);
  return v;
}

function strings(o: Json, key: string, path: string, min: number): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length < min || v.some((s) => typeof s !== 'string' || s === '')) {
    throw new Error(`config: ${path}.${key} must be a list of at least ${min} non-empty strings`);
  }
  return v as string[];
}

function columns<K extends string>(o: Json, keys: readonly K[], path: string): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const key of keys) out[key] = str(o, key, path);
  return out;
}

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
// Signing keys are fetched from the team domain, so it must be Cloudflare's and nothing else.
const ACCESS_TEAM_DOMAIN = /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com\/?$/;

export function validateConfig(raw: unknown): ReportConfig {
  const root = obj(raw, 'config');
  const monday = obj(root.monday, 'monday');
  const events = obj(root.events, 'events');
  const registrations = obj(root.registrations, 'registrations');
  const tracker = obj(root.tracker, 'tracker');
  const backfill = obj(tracker.backfill, 'tracker.backfill');
  const access = obj(root.access, 'access');

  const apiUrl = str(monday, 'apiUrl', 'monday');
  if (!apiUrl.startsWith('https://')) throw new Error('config: monday.apiUrl must start with https://');

  const teamDomain = str(access, 'teamDomain', 'access');
  if (!ACCESS_TEAM_DOMAIN.test(teamDomain)) throw new Error('config: access.teamDomain must be https://<team>.cloudflareaccess.com');
  const allowedEmailDomain = str(access, 'allowedEmailDomain', 'access');
  if (!DOMAIN.test(allowedEmailDomain)) throw new Error('config: access.allowedEmailDomain must be a lowercase domain, without @');
  if (typeof access.aud !== 'string') throw new Error('config: access.aud must be a string');

  if (!Array.isArray(root.funders) || root.funders.length === 0) throw new Error('config: funders must be a non-empty list');
  const funders = root.funders.map((f, i) => {
    const o = obj(f, `funders[${i}]`);
    return { label: str(o, 'label', `funders[${i}]`), display: str(o, 'display', `funders[${i}]`) };
  });
  if (new Set(funders.map((f) => f.label)).size !== funders.length) throw new Error('config: funders labels must be unique');

  return {
    monday: { apiUrl },
    events: {
      boardId: boardId(events, 'events'),
      ...columns(events, ['dateColumn', 'programColumn', 'statusColumn'] as const, 'events'),
      skipStatusLabels: strings(events, 'skipStatusLabels', 'events', 0),
    },
    registrations: {
      boardId: boardId(registrations, 'registrations'),
      ...columns(registrations, ['eventLinkColumn', 'attendeeLinkColumn', 'emailColumn', 'nameColumn', 'attendanceColumn', 'roleColumn', 'zipColumn'] as const, 'registrations'),
    },
    tracker: {
      boardId: boardId(tracker, 'tracker'),
      ...columns(tracker, ['eventLinkColumn', 'dateColumn', 'funderColumn', 'statusColumn'] as const, 'tracker'),
      skipStatusLabels: strings(tracker, 'skipStatusLabels', 'tracker', 0),
      backfill: columns(backfill, ['groupId', 'doneStatusLabel'] as const, 'tracker.backfill'),
    },
    funders,
    programs: strings(root, 'programs', 'config', 1),
    access: { teamDomain, aud: access.aud, allowedEmailDomain },
  };
}
