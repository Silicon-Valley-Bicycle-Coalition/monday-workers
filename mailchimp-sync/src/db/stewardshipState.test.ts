import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { readLastGoodDay, advanceLastGoodDay } from './stewardshipState';

describe('stewardship cursor', () => {
  it('is null before any run', async () => {
    expect(await readLastGoodDay(env.DB)).toBeNull();
  });

  it('stores and reads the day', async () => {
    await advanceLastGoodDay(env.DB, '2026-12-01', '2026-12-01T15:05:00Z');
    expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
  });

  it('never moves backwards', async () => {
    await advanceLastGoodDay(env.DB, '2026-12-05', 'x');
    await advanceLastGoodDay(env.DB, '2026-12-03', 'x');
    expect(await readLastGoodDay(env.DB)).toBe('2026-12-05');
  });

  it('reads a non-date value as no cursor', async () => {
    await env.DB.prepare(`DELETE FROM stewardship_state`).run();
    await env.DB.prepare(`INSERT INTO stewardship_state (key, value, updated_at) VALUES ('last_good_day', 'junk', 'x')`).run();
    expect(await readLastGoodDay(env.DB)).toBeNull();
  });

  it('overwrites a stored value that is not a date', async () => {
    await env.DB.prepare(`DELETE FROM stewardship_state`).run();
    await env.DB.prepare(`INSERT INTO stewardship_state (key, value, updated_at) VALUES ('last_good_day', 'junk', 'x')`).run();
    await advanceLastGoodDay(env.DB, '2026-12-01', 'y');
    expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
  });

  it('refuses a day that is not YYYY-MM-DD', async () => {
    await env.DB.prepare(`DELETE FROM stewardship_state`).run();
    for (const day of ['junk', '2026-12-1', '', '2026-12-01T00:00:00Z']) {
      await expect(advanceLastGoodDay(env.DB, day, 'x')).rejects.toThrow(/YYYY-MM-DD/);
    }
    expect(await readLastGoodDay(env.DB)).toBeNull();
  });
});
