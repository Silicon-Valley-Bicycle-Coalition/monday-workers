import { createConfigSelector } from './environment';
import productionConfig from '../config/svbc.json';
import sandboxConfig from '../config/sandbox.json';

/** The Member List Requests board: staff pick a date and set Status to Build list. */
export interface RequestsBoardConfig {
  boardId: number;
  columns: {
    asOf: string; status: string; members: string; withEmail: string; withoutEmail: string;
    files: string; builtAt: string; note: string;
  };
  statusLabels: { build: string; building: string; ready: string; failed: string };
}

/** One People board, read for names, emails and the board's own membership dates. */
export interface PeopleBoardConfig {
  boardId: number;
  columns: {
    firstName: string; lastName: string; personalEmail: string; householdEmail: string;
    tier: string; since: string; until: string;
  };
}

export interface MemberListConfig {
  /** The Monday account a webhook's JWT must name (src/mondayJwt.ts). */
  monday: { accountId: number };
  /** Null: no board yet, so every delivery is ignored and nothing is built. */
  requestsBoard: RequestsBoardConfig | null;
  peopleBoards: PeopleBoardConfig[];
  /** The Membership Tier label that means a lifetime member. */
  lifetimeTierLabel: string;
}

const COLUMN_ID = /^[a-z0-9_]+$/;

function fail(message: string): never {
  throw new Error(`member-list config: ${message}`);
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${path} must be an object`);
  return value as Record<string, unknown>;
}

function boardId(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) fail(`${path} must be a positive board id`);
  return value;
}

function label(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${path} must be a non-empty label`);
  return value;
}

// Column ids reach GraphQL text in the file upload (src/monday/client.ts), so they are checked here.
function columns<K extends string>(value: unknown, keys: readonly K[], path: string): Record<K, string> {
  const raw = record(value, path);
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const id = raw[key];
    if (typeof id !== 'string' || !COLUMN_ID.test(id)) fail(`${path}.${key} must be a column id`);
    out[key] = id;
  }
  return out;
}

const REQUEST_COLUMNS = ['asOf', 'status', 'members', 'withEmail', 'withoutEmail', 'files', 'builtAt', 'note'] as const;
const PEOPLE_COLUMNS = ['firstName', 'lastName', 'personalEmail', 'householdEmail', 'tier', 'since', 'until'] as const;
const STATUS_KEYS = ['build', 'building', 'ready', 'failed'] as const;

export function validateConfig(raw: unknown): MemberListConfig {
  const top = record(raw, 'config');
  const monday = record(top.monday, 'monday');
  const accountId = boardId(monday.accountId, 'monday.accountId');

  let requestsBoard: RequestsBoardConfig | null = null;
  if (top.requestsBoard !== null) {
    const rb = record(top.requestsBoard, 'requestsBoard');
    const labels = record(rb.statusLabels, 'requestsBoard.statusLabels');
    const statusLabels = {} as RequestsBoardConfig['statusLabels'];
    for (const key of STATUS_KEYS) statusLabels[key] = label(labels[key], `requestsBoard.statusLabels.${key}`);
    if (new Set(Object.values(statusLabels)).size !== STATUS_KEYS.length) fail('requestsBoard.statusLabels must all differ');
    requestsBoard = {
      boardId: boardId(rb.boardId, 'requestsBoard.boardId'),
      columns: columns(rb.columns, REQUEST_COLUMNS, 'requestsBoard.columns'),
      statusLabels,
    };
  }

  if (!Array.isArray(top.peopleBoards) || top.peopleBoards.length === 0) fail('peopleBoards must list at least one board');
  const peopleBoards = top.peopleBoards.map((b, i) => {
    const pb = record(b, `peopleBoards[${i}]`);
    return { boardId: boardId(pb.boardId, `peopleBoards[${i}].boardId`), columns: columns(pb.columns, PEOPLE_COLUMNS, `peopleBoards[${i}].columns`) };
  });
  if (new Set(peopleBoards.map((b) => b.boardId)).size !== peopleBoards.length) fail('peopleBoards lists a board twice');
  if (requestsBoard !== null && peopleBoards.some((b) => b.boardId === requestsBoard.boardId)) fail('requestsBoard must not be a People board');

  return { monday: { accountId }, requestsBoard, peopleBoards, lifetimeTierLabel: label(top.lifetimeTierLabel, 'lifetimeTierLabel') };
}

export const configFor = createConfigSelector({ production: productionConfig, sandbox: sandboxConfig, validate: validateConfig });
