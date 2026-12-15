import { describe, it, expect } from 'vitest';
import { HttpMemberListMondayClient } from './client';
import { validateConfig } from '../config';
import sandbox from '../../config/sandbox.json';

const config = validateConfig(sandbox);
const board = config.requestsBoard!;
const people = config.peopleBoards[0]!;

type Call = { url: string; body: unknown };
function client(responses: unknown[]) {
  const calls: Call[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body instanceof FormData ? init.body : JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify(responses.shift()), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, monday: new HttpMemberListMondayClient('https://api.monday.test/v2', async () => 'tok', config, { fetchFn, maxAttempts: 1 }) };
}

const item = (id: string, values: Record<string, unknown>[]) => ({ id, name: `Item ${id}`, column_values: values });

describe('HttpMemberListMondayClient', () => {
  it('reads every page of a People board', async () => {
    const c = people.columns;
    const { monday, calls } = client([
      { data: { boards: [{ items_page: { cursor: 'next', items: [item('1', [
        { id: c.personalEmail, text: 'x', email: 'one@example.org' },
        { id: c.since, text: '', date: '2026-01-02' },
        { id: c.tier, text: 'Lifetime', label: 'Lifetime' },
        { id: c.lastName, text: ' One ' },
      ])] } }] } },
      { data: { next_items_page: { cursor: null, items: [item('2', [{ id: c.until, date: 'not a date' }])] } } },
    ]);
    const out = await monday.readPeople(people);
    expect(out).toEqual([
      { itemId: '1', boardId: String(people.boardId), name: 'Item 1', firstName: '', lastName: 'One', personalEmail: 'one@example.org', householdEmail: '', tier: 'Lifetime', since: '2026-01-02', until: '' },
      { itemId: '2', boardId: String(people.boardId), name: 'Item 2', firstName: '', lastName: '', personalEmail: '', householdEmail: '', tier: '', since: '', until: '' },
    ]);
    expect((calls[1]!.body as { variables: { cursor: string } }).variables.cursor).toBe('next');
  });

  it('reads the request item', async () => {
    const { monday } = client([{ data: { items: [{ state: 'active', board: { id: String(board.boardId) }, column_values: [
      { id: board.columns.status, text: 'Build list', label: 'Build list' },
      { id: board.columns.asOf, text: '2026-11-16', date: '2026-11-16' },
    ] }] } }]);
    expect(await monday.getRequest('900')).toEqual({ boardId: String(board.boardId), status: 'Build list', asOf: '2026-11-16' });
  });

  it('writes the counts, date, note and Ready in one call', async () => {
    const { monday, calls } = client([{ data: { change_multiple_column_values: { id: '900' } } }]);
    await monday.setReady('900', { members: 1682, withEmail: 1643, withoutEmail: 39, builtAt: '2026-12-15', note: 'n' });
    const vars = (calls[0]!.body as { variables: { boardId: number; columnValues: string } }).variables;
    expect(vars.boardId).toBe(board.boardId);
    expect(JSON.parse(vars.columnValues)).toEqual({
      [board.columns.members]: '1682', [board.columns.withEmail]: '1643', [board.columns.withoutEmail]: '39',
      [board.columns.builtAt]: { date: '2026-12-15' }, [board.columns.note]: { text: 'n' }, [board.columns.status]: { label: 'Ready' },
    });
  });

  it('uploads a file to the Files column as multipart', async () => {
    const { monday, calls } = client([{ data: { add_file_to_column: { id: '5' } } }]);
    await monday.uploadFile('900', 'members.csv', 'a,b\r\n');
    expect(calls[0]!.url).toBe('https://api.monday.test/v2/file');
    const form = calls[0]!.body as FormData;
    expect(form.get('query')).toBe(`mutation ($file: File!) { add_file_to_column (item_id: 900, column_id: "${board.columns.files}", file: $file) { id } }`);
    expect(await (form.get('variables[file]') as File).text()).toBe('a,b\r\n');
  });

  it('refuses an item id that is not a number before uploading', async () => {
    const { monday, calls } = client([]);
    await expect(monday.uploadFile('9) { x }', 'f.csv', '')).rejects.toThrow('not numeric');
    expect(calls).toEqual([]);
  });
});
