import { describe, it, expect } from 'vitest';
import { parseArgs, run } from './email-results-board.mjs';

const fake = (board) => {
  const calls = [];
  const gql = async (q, v) => {
    calls.push({ q, v });
    if (q.includes('boards(ids')) return { boards: [board ?? { id: '99', workspace: { id: '1' }, columns: [] }] };
    if (q.includes('create_board')) return { create_board: { id: '99' } };
    if (q.includes('create_column')) return { create_column: { id: `col_${calls.length}` } };
    return {};
  };
  return { gql, calls };
};
const io = () => { const lines = []; return { lines, out: (l) => lines.push(l), err: (l) => lines.push(l) }; };

describe('parseArgs', () => {
  it('refuses --apply without --workspace', () => expect(() => parseArgs(['--apply'])).toThrow(/--workspace/));
  it('refuses --board without --workspace', () => expect(() => parseArgs(['--board', '5'])).toThrow(/--workspace/));
  it('parses a full command line', () =>
    expect(parseArgs(['--workspace', '1', '--board', '2', '--apply'])).toEqual({ workspace: '1', board: '2', apply: true }));
});

describe('run', () => {
  const labels = ['A'];
  it('a dry run writes nothing', async () => {
    const { gql, calls } = fake(null);
    expect(await run({ workspace: '1', board: null, apply: false }, { gql, labels, ...io() })).toBe(0);
    expect(calls.length).toBe(0);
  });
  it('refuses a board in another workspace', async () => {
    const { gql } = fake({ id: '5', workspace: { id: '2' }, columns: [] });
    await expect(run({ workspace: '1', board: '5', apply: true }, { gql, labels, ...io() })).rejects.toThrow(/not 1/);
  });
  it('creates the board, then columns with formulas last', async () => {
    const { gql, calls } = fake(null);
    await run({ workspace: '1', board: null, apply: true }, { gql, labels, ...io() });
    const titles = calls.filter((c) => c.q.includes('create_column')).map((c) => c.v.title);
    expect(titles.length).toBe(14);
    expect(titles.slice(-2)).toEqual(['Bounce rate', 'Unsubscribe rate']);
    expect(calls.filter((c) => c.q.includes('create_board')).length).toBe(1);
  });
});
