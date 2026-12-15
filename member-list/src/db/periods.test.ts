import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { readPeriods } from './periods';

const insert = (owner: string, start: string, end: string | null, removed: string | null = null) =>
  env.DB.prepare(
    `INSERT INTO membership_runs (owner_item_id, owner_board_id, start_date, end_date, kind, activities, updated_at, removed_at)
     VALUES (?, '10', ?, ?, 'new', 1, '2026-12-15T00:00:00Z', ?)`,
  ).bind(owner, start, end, removed).run();

describe('readPeriods', () => {
  it('groups current periods by owner, oldest first, leaving removed ones out', async () => {
    await insert('a', '2024-01-01', '2025-02-01');
    await insert('a', '2022-01-01', '2023-02-01');
    await insert('a', '2023-03-01', '2023-04-01', '2026-12-01T00:00:00Z');
    await insert('b', '2019-01-01', null);
    const periods = await readPeriods(env.DB);
    expect(periods.get('a')).toEqual([{ start: '2022-01-01', end: '2023-02-01' }, { start: '2024-01-01', end: '2025-02-01' }]);
    expect(periods.get('b')).toEqual([{ start: '2019-01-01', end: null }]);
  });
});
