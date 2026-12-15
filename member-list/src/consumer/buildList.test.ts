import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { buildList, consumeRequests, logDeadLetters, pacificDate, readyNote, type BuildDeps, type QueueMessageLike, type RequestMessage } from './buildList';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';
import { DEFAULT_PII_KEYS, type SkipContext, type WriteMode } from '../flags';
import type { MemberListMondayClient, RequestItem, RequestResult } from '../monday/client';
import type { Period, Person } from '../list/members';
import { MondayApiError } from '../monday/graphql';

const config = validateConfig(sandbox);
const board = config.requestsBoard!;
const labels = board.statusLabels;
const [peopleBoard, historicalBoard] = config.peopleBoards;

const person = (over: Partial<Person>): Person => ({
  itemId: '1', boardId: String(peopleBoard!.boardId), name: 'A Person', firstName: 'A', lastName: 'Person',
  personalEmail: '', householdEmail: '', tier: '', since: '', until: '', ...over,
});

interface Calls { status: string[]; failed: string[]; ready: RequestResult[]; cleared: number; files: { name: string; text: string }[] }

function fakeMonday(request: RequestItem | null, people: Record<number, Person[]>, calls: Calls): MemberListMondayClient {
  return {
    getRequest: async () => request,
    setStatus: async (_id, label) => { calls.status.push(label); },
    setFailed: async (_id, note) => { calls.failed.push(note); },
    setReady: async (_id, result) => { calls.ready.push(result); },
    clearFiles: async () => { calls.cleared += 1; },
    uploadFile: async (_id, name, text) => { calls.files.push({ name, text }); },
    readPeople: async (b) => people[b.boardId] ?? [],
  };
}

const PEOPLE: Record<number, Person[]> = {
  [peopleBoard!.boardId]: [
    person({ itemId: '11', name: 'Bo Brown', firstName: 'Bo', lastName: 'Brown', personalEmail: 'bo@example.org' }),
    person({ itemId: '12', name: 'Al Able', firstName: 'Al', lastName: 'Able', householdEmail: 'able@example.org' }),
    person({ itemId: '13', name: 'Cy Lapsed', firstName: 'Cy', lastName: 'Lapsed', personalEmail: 'cy@example.org' }),
    person({ itemId: '14', name: 'Di Board', firstName: 'Di', lastName: 'Board', since: '2026-01-01', until: '2027-02-01' }),
  ],
  [historicalBoard!.boardId]: [
    person({ itemId: '21', boardId: String(historicalBoard!.boardId), name: 'Ed Old', firstName: 'Ed', lastName: 'Old', tier: 'Lifetime', personalEmail: 'ed@example.org' }),
  ],
};
const PERIODS = new Map<string, Period[]>([
  ['11', [{ start: '2026-06-01', end: '2027-07-01' }]],
  ['12', [{ start: '2020-01-01', end: null }]],
  ['13', [{ start: '2024-01-01', end: '2025-02-01' }, { start: '2026-12-01', end: '2028-01-01' }]],
]);

let calls: Calls;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
const deps = (request: RequestItem | null, over: Partial<BuildDeps> = {}): BuildDeps => ({
  monday: fakeMonday(request, PEOPLE, calls),
  config,
  periods: async () => PERIODS,
  now: () => new Date('2026-12-15T20:00:00Z'),
  ...over,
});
const req = (over: Partial<RequestItem> = {}): RequestItem => ({ boardId: String(board.boardId), status: labels.build, asOf: '2026-11-16', ...over });

beforeEach(() => {
  calls = { status: [], failed: [], ready: [], cleared: 0, files: [] };
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('buildList', () => {
  it('builds the list, replaces the files and reports the counts', async () => {
    await buildList({ itemId: '900' }, deps(req()));
    expect(calls.status).toEqual([labels.building]);
    expect(calls.cleared).toBe(1);
    expect(calls.files.map((f) => f.name)).toEqual(['members-2026-11-16-election-runner.csv', 'members-2026-11-16-no-email.csv']);
    // 11 by period, 12 by a Lifetime period, 14 by People's dates, 21 by a Lifetime tier; 13 had lapsed.
    expect(calls.files[0]!.text).toBe('name,voter_identifier,voter_key,email,vote_weight\r\nAl Able,,,able@example.org,\r\nBo Brown,,,bo@example.org,\r\nEd Old,,,ed@example.org,\r\n');
    expect(calls.files[1]!.text).toBe('name,monday_item_id,member_until\r\nDi Board,14,2027-02-01\r\n');
    expect(calls.ready).toEqual([{ members: 4, withEmail: 3, withoutEmail: 1, builtAt: '2026-12-15', note: expect.stringContaining('4 members on 2026-11-16') }]);
    expect(calls.failed).toEqual([]);
  });

  it('never logs a name or an email', async () => {
    await buildList({ itemId: '900' }, deps(req()));
    expect(logSpy).toHaveBeenCalled();
    expect(JSON.stringify([logSpy.mock.calls, errorSpy.mock.calls])).not.toMatch(/example\.org|Able|Brown/);
  });

  it('picks up a build that threw part way (status Building)', async () => {
    await buildList({ itemId: '900' }, deps(req({ status: labels.building })));
    expect(calls.status).toEqual([]);
    expect(calls.ready).toHaveLength(1);
  });

  it('leaves a request already answered alone', async () => {
    for (const status of [labels.ready, labels.failed, '']) await buildList({ itemId: '900' }, deps(req({ status })));
    expect(calls).toEqual({ status: [], failed: [], ready: [], cleared: 0, files: [] });
  });

  it('refuses an item that is gone or on another board', async () => {
    await buildList({ itemId: '900' }, deps(null));
    await buildList({ itemId: '900' }, deps(req({ boardId: '1' })));
    expect(calls).toEqual({ status: [], failed: [], ready: [], cleared: 0, files: [] });
  });

  it('asks for a date when As of is empty', async () => {
    await buildList({ itemId: '900' }, deps(req({ asOf: '' })));
    expect(calls.failed).toEqual([expect.stringContaining('Pick a date in As of')]);
    expect(calls.files).toEqual([]);
  });

  it('fails rather than guess while membership periods are not loaded', async () => {
    await buildList({ itemId: '900' }, deps(req(), { periods: async () => new Map() }));
    expect(calls.failed).toEqual([expect.stringContaining('not loaded yet')]);
    expect(calls.files).toEqual([]);
  });

  it('fails a list two members share an email in, naming People items only', async () => {
    const people = { ...PEOPLE, [historicalBoard!.boardId]: [person({ itemId: '21', tier: 'Lifetime', personalEmail: 'BO@example.org' })] };
    await buildList({ itemId: '900' }, deps(req(), { monday: fakeMonday(req(), people, calls) }));
    expect(calls.failed).toHaveLength(1);
    expect(calls.failed[0]).toContain('People items: 11, 21.');
    expect(calls.failed[0]).not.toContain('example.org');
    expect(calls.files).toEqual([]);
  });

  it('does nothing without a requests board', async () => {
    await buildList({ itemId: '900' }, deps(req(), { config: { ...config, requestsBoard: null } }));
    expect(calls.status).toEqual([]);
  });
});

describe('readyNote', () => {
  it('says when the date is in the future', () => {
    expect(readyNote('2027-01-01', [], '2026-12-15')).toContain('is after today');
    expect(readyNote('2026-11-16', [], '2026-12-15')).not.toContain('is after today');
  });
});

describe('pacificDate', () => {
  it('is the date in California', () => {
    expect(pacificDate(new Date('2026-12-16T05:00:00Z'))).toBe('2026-12-15');
  });
});

const gate = (mode: WriteMode): Omit<SkipContext, 'deliveryId'> => ({ worker: 'member-list', environment: 'sandbox', mode, logLevel: 'normal', piiKeys: DEFAULT_PII_KEYS });
function message(body: RequestMessage, attempts = 1) {
  const m = { body, attempts, acked: false, retried: undefined as number | undefined, ack() { m.acked = true; }, retry(o?: { delaySeconds?: number }) { m.retried = o?.delaySeconds; } };
  return m satisfies QueueMessageLike<RequestMessage>;
}

describe('consumeRequests', () => {
  it('builds under on', async () => {
    const m = message({ itemId: '900' });
    await consumeRequests([m], deps(req()), gate('on'));
    expect(m.acked).toBe(true);
    expect(calls.ready).toHaveLength(1);
  });

  it('reads but writes nothing under off, or for a dropped message', async () => {
    const a = message({ itemId: '900' });
    const b = message({ itemId: '900', dropped: true });
    await consumeRequests([a], deps(req()), gate('off'));
    await consumeRequests([b], deps(req()), gate('on'));
    expect(a.acked && b.acked).toBe(true);
    expect(calls).toEqual({ status: [], failed: [], ready: [], cleared: 0, files: [] });
  });

  it('holds under hold without reading', async () => {
    const getRequest = vi.fn();
    const m = message({ itemId: '900' }, 3);
    await consumeRequests([m], deps(req(), { monday: { ...fakeMonday(req(), PEOPLE, calls), getRequest } }), gate('hold'));
    expect(getRequest).not.toHaveBeenCalled();
    expect(m.retried).toBe(240);
  });

  it('retries with backoff when Monday fails', async () => {
    const m = message({ itemId: '900' }, 2);
    const monday = { ...fakeMonday(req(), PEOPLE, calls), readPeople: async () => { throw new MondayApiError('monday API: HTTP 500', { httpStatus: 500 }); } };
    await consumeRequests([m], deps(req(), { monday }), gate('on'));
    expect(m.acked).toBe(false);
    expect(m.retried).toBeGreaterThanOrEqual(120);
  });
});

describe('logDeadLetters', () => {
  it('acks and logs the item id', () => {
    const m = message({ itemId: '900' });
    logDeadLetters([m]);
    expect(m.acked).toBe(true);
    expect(String(errorSpy.mock.calls[0]![0])).toContain('request item 900');
  });
});
