import { createConfigSelector } from './environment';
import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';
import { normalizeEmployerName } from './employerName';

/** An employer known to match SVBC gifts, as the post-gift email describes it. */
export interface MatchingEmployer {
  name: string; aliases: string[]; platform: string;
  requestUrl: string | null; steps: 'benevity-off-platform'; deadlineNote: string | null;
}

/**
 * The post-gift matching-gift email (src/jobs/prompt.ts). Null means off: the Worker does what it
 * did before the email existed. Every string here reaches donors, so a block holding a placeholder
 * is rejected whole.
 */
export interface OutreachConfig {
  /** 'email': prompt runs and push/pull never do. 'dtd': push/pull run and prompt never does. */
  mode: 'email' | 'dtd';
  delayDays: number; donorCooldownDays: number; maxAttempts: number; excludeGiftTypes: string[];
  /** Gift Amount limits, inclusive, matching DTD's Lower and Upper Donation Amount Limits. */
  minAmount: number; maxAmount: number;
  /** The last day after the gift that the email can go, inclusive. push.windowDays must not be shorter. */
  maxDelayDays: number;
  /** The member portal's Employer field. Null: nobody is asked where they work. */
  employerFormUrl: string | null;
  /** The day the development team approved the copy in src/outreach/email.ts. */
  wordingApprovedOn: string;
  ein: string; fromAddress: string; fromName: string; replyTo: string; postalAddress: string; logoUrl: string;
  donations: { matchPromptSent: string };
  people: { employerName: string; doNotSolicit: string };
  programSummary: { prompted: string; promptedMatched: string; promptedMatchDollars: string };
  matchingEmployers: MatchingEmployer[];
}

export interface DtdSyncConfig {
  /** The Monday account a webhook's JWT must name (src/mondayJwt.ts). */
  monday: { accountId: number };
  boards: { donations: number; people: number; organizations: number; programSummary: number };
  donations: {
    amount: string; date: string; status: string; giftType: string; funraiseId: string;
    salesforceId: string; benevityTransactionId: string; anonymousDonor: string; donor: string;
    matchedBy: string; matchStatus: string; dtdStatusRaw: string; matchCompany: string;
    matchesGift: string; matchPairing: string; sentToDtd: string;
  };
  people: { email: string; householdEmail: string; firstName: string; lastName: string; phone: string; dtdCompany: string };
  programSummary: {
    fiscalYear: string; screened: string; employerIdentified: string; eligible: string;
    submitted: string; matchesPaid: string; matchDollars: string; matchedGiftDollars: string;
    newMatchingCompanies: string; firstTimeMatchedDonors: string; asOf: string;
    /** Date column for the earliest stored DTD record; null (key absent) writes nothing until the column exists. */
    dtdDataFrom: string | null;
  };
  push: {
    giftTypes: string[]; excludeGiftTypes: string[]; receivedStatus: string; windowDays: number;
    backfillFromISO: string | null; allowEmails: string[] | '*' | null;
  };
  pairing: { windowMonths: number; amountTolerance: number };
  /** DTD Donations export header name for each logical field (src/manual/exportCsv.ts). */
  exportColumns: {
    identifier: string; source: string; date: string; email: string; amount: string; company: string;
    stage: string; employerIdentification: string; matchedAmount: string;
  };
  statusLabels: Record<string, string>; // DTD Matching Gift Stage (e.g. "Waiting for Donor") → Match Status label
  outreach: OutreachConfig | null;
  /**
   * The weekly "DTD sync <date>" board (jobs/weekly.ts). boardId 0 means it isn't set up yet: the
   * weekly cron logs and skips, and the column ids may still be placeholders.
   */
  dtdSyncBoard: {
    boardId: number; fromDtd: string; status: string; owner: string;
    /** Monday user id the weekly item is assigned to; 0 assigns nobody. */
    ownerUserId: number;
  };
}

const PLACEHOLDER = 'REPLACE_WITH_COLUMN_ID';
const SIGNOFF_PLACEHOLDER = 'REPLACE_AFTER_SIGNOFF';

function object(raw: unknown, path: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config: ${path} must be an object`);
  return raw as Record<string, unknown>;
}

function string(o: Record<string, unknown>, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v === '') throw new Error(`config: ${path}.${key} must be a non-empty string`);
  return v;
}

function positiveNumber(o: Record<string, unknown>, key: string, path: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error(`config: ${path}.${key} must be a positive number`);
  return v;
}

function stringArray(o: Record<string, unknown>, key: string, path: string): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.some((s) => typeof s !== 'string' || s === '')) {
    throw new Error(`config: ${path}.${key} must be an array of non-empty strings`);
  }
  return v as string[];
}

// Reads `keys` of `raw` as Monday column ids, rejecting the unfilled placeholder.
function columns<K extends string>(raw: unknown, path: string, keys: readonly K[]): Record<K, string> {
  const o = object(raw, path);
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const id = string(o, key, path);
    if (id === PLACEHOLDER) throw new Error(`config: ${path}.${key} is ${PLACEHOLDER}; set the Monday column id (scripts/setup-columns.mjs)`);
    out[key] = id;
  }
  return out;
}

/** A column added after the board was built: absent or null means not set up yet, a placeholder is still an error. */
function optionalColumn(raw: unknown, key: string, path: string): string | null {
  const v = object(raw, path)[key];
  if (v === undefined || v === null) return null;
  return columns(raw, path, [key])[key] ?? null;
}

function allowEmails(o: Record<string, unknown>): string[] | '*' | null {
  const v = o.allowEmails;
  if (v === '*' || v === null) return v;
  if (Array.isArray(v) && v.every((s) => typeof s === 'string' && s !== '')) return v as string[];
  throw new Error('config: push.allowEmails must be "*", an array of email strings, or null (send nothing)');
}

function httpsUrl(o: Record<string, unknown>, key: string, path: string): string {
  const v = string(o, key, path);
  if (!URL.canParse(v) || new URL(v).protocol !== 'https:') throw new Error(`config: ${path}.${key} must be an https URL`);
  return v;
}

function orNull<T>(o: Record<string, unknown>, key: string, read: () => T): T | null {
  return o[key] === null ? null : read();
}

// YYYY-MM-DD and a real day: `new Date('2026-02-30')` would roll over or be invalid.
function day(o: Record<string, unknown>, key: string, path: string): string {
  const v = string(o, key, path);
  const at = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(`${v}T00:00:00Z`) : null;
  if (at === null || Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== v) throw new Error(`config: ${path}.${key} must be a date (YYYY-MM-DD)`);
  return v;
}

function matchingEmployers(raw: unknown): MatchingEmployer[] {
  const path = 'outreach.matchingEmployers';
  if (!Array.isArray(raw)) throw new Error(`config: ${path} must be an array`);
  const owner = new Map<string, number>(); // normalised spelling → index of the employer that has it
  return raw.map((entry, i) => {
    const at = `${path}[${i}]`;
    const o = object(entry, at);
    const aliases = stringArray(o, 'aliases', at);
    if (o.steps !== 'benevity-off-platform') throw new Error(`config: ${at}.steps must be "benevity-off-platform"`);
    const name = string(o, 'name', at);
    for (const spelling of [name, ...aliases]) {
      const key = normalizeEmployerName(spelling);
      if (key === '') throw new Error(`config: ${at} spelling "${spelling}" has nothing left to match on`);
      const taken = owner.get(key);
      if (taken !== undefined && taken !== i) throw new Error(`config: ${at} spelling "${spelling}" also belongs to ${path}[${taken}]`);
      owner.set(key, i);
    }
    return {
      name,
      aliases,
      platform: string(o, 'platform', at),
      requestUrl: orNull(o, 'requestUrl', () => httpsUrl(o, 'requestUrl', at)),
      steps: o.steps,
      deadlineNote: orNull(o, 'deadlineNote', () => string(o, 'deadlineNote', at)),
    };
  });
}

// One bare address: no display name, list or dotless domain.
function address(o: Record<string, unknown>, key: string, path: string): string {
  const v = string(o, key, path);
  if (!/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(v)) throw new Error(`config: ${path}.${key} must be one email address`);
  return v;
}

// The path of the first placeholder left anywhere in `value`, and which one.
function findPlaceholder(value: unknown, path: string): string | null {
  if (value === SIGNOFF_PLACEHOLDER || value === PLACEHOLDER) return `${path} is ${value}`;
  if (typeof value !== 'object' || value === null) return null;
  for (const [key, inner] of Object.entries(value)) {
    const hit = findPlaceholder(inner, Array.isArray(value) ? `${path}[${key}]` : `${path}.${key}`);
    if (hit !== null) return hit;
  }
  return null;
}

function outreach(raw: unknown): OutreachConfig | null {
  if (raw === undefined || raw === null) return null;
  const path = 'outreach';
  const o = object(raw, path);
  const placeholder = findPlaceholder(o, path);
  if (placeholder !== null) throw new Error(`config: ${placeholder}; fill in every column id and get the wording signed off first`);
  const people = columns(o.people, 'outreach.people', ['employerName', 'doNotSolicit'] as const);
  if (people.employerName === people.doNotSolicit) throw new Error('config: outreach.people.doNotSolicit and employerName are the same column');
  if (o.mode !== 'email' && o.mode !== 'dtd') throw new Error('config: outreach.mode must be "email" or "dtd"');
  const minAmount = positiveNumber(o, 'minAmount', path);
  const maxAmount = positiveNumber(o, 'maxAmount', path);
  if (minAmount > maxAmount) throw new Error('config: outreach.minAmount is above outreach.maxAmount');
  const delayDays = positiveNumber(o, 'delayDays', path);
  const maxDelayDays = positiveNumber(o, 'maxDelayDays', path);
  if (delayDays > maxDelayDays) throw new Error('config: outreach.delayDays is above outreach.maxDelayDays');
  return {
    mode: o.mode,
    delayDays,
    maxDelayDays,
    donorCooldownDays: positiveNumber(o, 'donorCooldownDays', path),
    maxAttempts: positiveNumber(o, 'maxAttempts', path),
    excludeGiftTypes: stringArray(o, 'excludeGiftTypes', path),
    minAmount,
    maxAmount,
    employerFormUrl: orNull(o, 'employerFormUrl', () => httpsUrl(o, 'employerFormUrl', path)),
    wordingApprovedOn: day(o, 'wordingApprovedOn', path),
    ein: string(o, 'ein', path),
    fromAddress: address(o, 'fromAddress', path),
    fromName: string(o, 'fromName', path),
    replyTo: address(o, 'replyTo', path),
    postalAddress: string(o, 'postalAddress', path),
    logoUrl: httpsUrl(o, 'logoUrl', path),
    donations: columns(o.donations, 'outreach.donations', ['matchPromptSent'] as const),
    people,
    programSummary: columns(o.programSummary, 'outreach.programSummary', ['prompted', 'promptedMatched', 'promptedMatchDollars'] as const),
    matchingEmployers: matchingEmployers(o.matchingEmployers),
  };
}

function nonNegativeInteger(o: Record<string, unknown>, key: string, path: string): number {
  const v = o[key];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`config: ${path}.${key} must be a non-negative integer`);
  return v;
}

function dtdSyncBoard(raw: unknown): DtdSyncConfig['dtdSyncBoard'] {
  const path = 'dtdSyncBoard';
  const o = object(raw, path);
  const boardId = nonNegativeInteger(o, 'boardId', path);
  const ownerUserId = nonNegativeInteger(o, 'ownerUserId', path);
  const keys = ['fromDtd', 'status', 'owner'] as const;
  // A board that isn't set up (boardId 0) may keep the placeholders; a live one may not.
  if (boardId === 0) {
    return { boardId, ownerUserId, ...Object.fromEntries(keys.map((k) => [k, string(o, k, path)])) } as DtdSyncConfig['dtdSyncBoard'];
  }
  return { boardId, ownerUserId, ...columns(o, path, keys) };
}

export function validateConfig(raw: unknown): DtdSyncConfig {
  const root = object(raw, 'root');

  const monday = object(root.monday, 'monday');
  const boards = object(root.boards, 'boards');
  const push = object(root.push, 'push');
  const pairing = object(root.pairing, 'pairing');
  const labels = object(root.statusLabels, 'statusLabels');
  const exportColumns = object(root.exportColumns, 'exportColumns');

  for (const [keyword, label] of Object.entries(labels)) {
    if (typeof label !== 'string' || label === '') throw new Error(`config: statusLabels["${keyword}"] must be a non-empty string`);
  }

  const backfill = push.backfillFromISO;
  if (backfill !== null && (typeof backfill !== 'string' || Number.isNaN(Date.parse(backfill)))) {
    throw new Error('config: push.backfillFromISO must be an ISO date string or null');
  }

  const accountId = monday.accountId;
  if (typeof accountId !== 'number' || !Number.isInteger(accountId) || accountId < 1) {
    throw new Error('config: monday.accountId must be a positive integer (the account webhook JWTs must name)');
  }

  return {
    monday: { accountId },
    boards: {
      donations: positiveNumber(boards, 'donations', 'boards'),
      people: positiveNumber(boards, 'people', 'boards'),
      organizations: positiveNumber(boards, 'organizations', 'boards'),
      programSummary: positiveNumber(boards, 'programSummary', 'boards'),
    },
    donations: columns(root.donations, 'donations', [
      'amount', 'date', 'status', 'giftType', 'funraiseId', 'salesforceId', 'benevityTransactionId',
      'anonymousDonor', 'donor', 'matchedBy', 'matchStatus', 'dtdStatusRaw', 'matchCompany',
      'matchesGift', 'matchPairing', 'sentToDtd',
    ] as const),
    people: columns(root.people, 'people', ['email', 'householdEmail', 'firstName', 'lastName', 'phone', 'dtdCompany'] as const),
    programSummary: {
      ...columns(root.programSummary, 'programSummary', [
        'fiscalYear', 'screened', 'employerIdentified', 'eligible', 'submitted', 'matchesPaid', 'matchDollars',
        'matchedGiftDollars', 'newMatchingCompanies', 'firstTimeMatchedDonors', 'asOf',
      ] as const),
      dtdDataFrom: optionalColumn(root.programSummary, 'dtdDataFrom', 'programSummary'),
    },
    push: {
      giftTypes: stringArray(push, 'giftTypes', 'push'),
      excludeGiftTypes: stringArray(push, 'excludeGiftTypes', 'push'),
      receivedStatus: string(push, 'receivedStatus', 'push'),
      windowDays: positiveNumber(push, 'windowDays', 'push'),
      backfillFromISO: backfill,
      allowEmails: allowEmails(push),
    },
    pairing: {
      windowMonths: positiveNumber(pairing, 'windowMonths', 'pairing'),
      amountTolerance: positiveNumber(pairing, 'amountTolerance', 'pairing'),
    },
    exportColumns: {
      identifier: string(exportColumns, 'identifier', 'exportColumns'),
      source: string(exportColumns, 'source', 'exportColumns'),
      date: string(exportColumns, 'date', 'exportColumns'),
      email: string(exportColumns, 'email', 'exportColumns'),
      amount: string(exportColumns, 'amount', 'exportColumns'),
      company: string(exportColumns, 'company', 'exportColumns'),
      stage: string(exportColumns, 'stage', 'exportColumns'),
      employerIdentification: string(exportColumns, 'employerIdentification', 'exportColumns'),
      matchedAmount: string(exportColumns, 'matchedAmount', 'exportColumns'),
    },
    statusLabels: labels as Record<string, string>,
    outreach: outreach(root.outreach),
    dtdSyncBoard: dtdSyncBoard(root.dtdSyncBoard),
  };
}

export const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });
