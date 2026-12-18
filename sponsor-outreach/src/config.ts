import { createConfigSelector } from './environment';
import production from '../config/svbc.json';
import sandbox from '../config/sandbox.json';
import eventNames from '../config/event-names.json';

// Validates a config/*.json at startup so a typo fails the first Build list, not a silent no-op.
// Board ids and BARE column titles (no 🔒/📜 marker, matched with `bareTitle`) live in config.

export interface OutreachBoard {
  boardId: string;
  segmentKindColumn: string;
  eventsColumn: string;
  yearsBackColumn: string;
  campaignYearColumn: string;
  companiesColumn: string;
  recipientsColumn: string;
  noContactColumn: string;
  excludedColumn: string;
  builtColumn: string;
  defaultYearsBack: number;
}

export interface PipelineBoard {
  name: string; // for logs only
  boardId: string;
  orgColumn: string;
  stageColumn: string;
  yearColumn: string;
  // Absent on the prospecting board, which has no Event column: the group title ("2027 BTWD") says it.
  eventColumn?: string;
}

export interface PeopleBoard { name: string; boardId: string; doNotSolicitColumn: string }

export interface OutreachConfig {
  monday: { apiUrl: string };
  outreach: OutreachBoard;
  organizations: { boardId: string; giftLedgerColumn: string; sponsorProspectColumn: string; doNotSolicitColumn: string };
  donations: { boardId: string; sponsorshipCycleColumn: string; giftTypes: string[]; countedStatuses: string[] };
  pipelines: PipelineBoard[];
  committedStages: string[];
  affiliations: {
    boardId: string; statusColumn: string; currentLabel: string; workEmailColumn: string; consentColumn: string;
    blockedConsent: string[]; personColumn: string; orgColumn: string; sponsorContactColumn: string;
  };
  people: PeopleBoard[];
  // Sponsorship Cycle event text → Sponsorships Event label (config/event-names.json).
  eventNames: Record<string, string>;
}

type Json = Record<string, unknown>;

function obj(raw: unknown, path: string): Json {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error(`config: ${path} must be an object`);
  return raw as Json;
}

function str(o: Json, key: string, path: string): string {
  const v = o[key];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`config: ${path}.${key} must be a non-empty string`);
  return v;
}

function boardId(o: Json, key: string, path: string): string {
  const v = str(o, key, path);
  if (!/^[1-9]\d*$/.test(v)) throw new Error(`config: ${path}.${key} must be a Monday board id`);
  return v;
}

function strings(o: Json, key: string, path: string): string[] {
  const v = o[key];
  if (!Array.isArray(v) || v.length === 0 || v.some((s) => typeof s !== 'string' || s.trim() === '')) {
    throw new Error(`config: ${path}.${key} must be a non-empty array of strings`);
  }
  return v as string[];
}

function pipeline(raw: unknown, path: string): PipelineBoard {
  const o = obj(raw, path);
  const p: PipelineBoard = {
    name: str(o, 'name', path), boardId: boardId(o, 'boardId', path), orgColumn: str(o, 'orgColumn', path),
    stageColumn: str(o, 'stageColumn', path), yearColumn: str(o, 'yearColumn', path),
  };
  if (o.eventColumn !== undefined) p.eventColumn = str(o, 'eventColumn', path);
  return p;
}

export function validateConfig(raw: unknown, names: unknown = eventNames): OutreachConfig {
  const o = obj(raw, 'config');
  const monday = obj(o.monday, 'monday');
  const out = obj(o.outreach, 'outreach');
  const orgs = obj(o.organizations, 'organizations');
  const don = obj(o.donations, 'donations');
  const aff = obj(o.affiliations, 'affiliations');
  if (!Array.isArray(o.pipelines)) throw new Error('config: pipelines must be an array');
  if (!Array.isArray(o.people) || o.people.length === 0) throw new Error('config: people must be a non-empty array');
  const yearsBack = out.defaultYearsBack;
  if (typeof yearsBack !== 'number' || !Number.isInteger(yearsBack) || yearsBack < 1) throw new Error('config: outreach.defaultYearsBack must be a positive integer');
  const table = obj(obj(names, 'event-names').eventNames, 'event-names.eventNames');
  for (const [from, to] of Object.entries(table)) {
    if (typeof to !== 'string' || to.trim() === '') throw new Error(`config: event-names.eventNames["${from}"] must be a label`);
  }
  return {
    monday: { apiUrl: str(monday, 'apiUrl', 'monday') },
    outreach: {
      boardId: boardId(out, 'boardId', 'outreach'),
      segmentKindColumn: str(out, 'segmentKindColumn', 'outreach'), eventsColumn: str(out, 'eventsColumn', 'outreach'),
      yearsBackColumn: str(out, 'yearsBackColumn', 'outreach'), campaignYearColumn: str(out, 'campaignYearColumn', 'outreach'),
      companiesColumn: str(out, 'companiesColumn', 'outreach'), recipientsColumn: str(out, 'recipientsColumn', 'outreach'),
      noContactColumn: str(out, 'noContactColumn', 'outreach'), excludedColumn: str(out, 'excludedColumn', 'outreach'),
      builtColumn: str(out, 'builtColumn', 'outreach'), defaultYearsBack: yearsBack,
    },
    organizations: {
      boardId: boardId(orgs, 'boardId', 'organizations'), giftLedgerColumn: str(orgs, 'giftLedgerColumn', 'organizations'),
      sponsorProspectColumn: str(orgs, 'sponsorProspectColumn', 'organizations'), doNotSolicitColumn: str(orgs, 'doNotSolicitColumn', 'organizations'),
    },
    donations: {
      boardId: boardId(don, 'boardId', 'donations'), sponsorshipCycleColumn: str(don, 'sponsorshipCycleColumn', 'donations'),
      giftTypes: strings(don, 'giftTypes', 'donations'), countedStatuses: strings(don, 'countedStatuses', 'donations'),
    },
    pipelines: o.pipelines.map((p, i) => pipeline(p, `pipelines[${i}]`)),
    committedStages: strings(o, 'committedStages', 'config'),
    affiliations: {
      boardId: boardId(aff, 'boardId', 'affiliations'), statusColumn: str(aff, 'statusColumn', 'affiliations'),
      currentLabel: str(aff, 'currentLabel', 'affiliations'), workEmailColumn: str(aff, 'workEmailColumn', 'affiliations'),
      consentColumn: str(aff, 'consentColumn', 'affiliations'), blockedConsent: strings(aff, 'blockedConsent', 'affiliations'),
      personColumn: str(aff, 'personColumn', 'affiliations'), orgColumn: str(aff, 'orgColumn', 'affiliations'),
      sponsorContactColumn: str(aff, 'sponsorContactColumn', 'affiliations'),
    },
    people: o.people.map((p, i) => {
      const po = obj(p, `people[${i}]`);
      return { name: str(po, 'name', `people[${i}]`), boardId: boardId(po, 'boardId', `people[${i}]`), doNotSolicitColumn: str(po, 'doNotSolicitColumn', `people[${i}]`) };
    }),
    eventNames: table as Record<string, string>,
  };
}

export const configFor = createConfigSelector({ production, sandbox, validate: (raw) => validateConfig(raw) });
