import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { getReviewSweep, setReviewSweep } from './state';

beforeEach(async () => { await env.DB.prepare('DELETE FROM sync_state').run(); });

describe('review sweep', () => {
  it('is null until set', async () => {
    expect(await getReviewSweep(env.DB)).toBeNull();
  });
  it('round-trips and overwrites', async () => {
    await setReviewSweep(env.DB, '2026-01-01T00:00:00Z');
    expect(await getReviewSweep(env.DB)).toBe('2026-01-01T00:00:00Z');
    await setReviewSweep(env.DB, '2026-02-01T00:00:00Z');
    expect(await getReviewSweep(env.DB)).toBe('2026-02-01T00:00:00Z');
  });
});
