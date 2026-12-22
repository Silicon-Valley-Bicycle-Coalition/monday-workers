import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { D1VolunteerTiersStore } from './volunteerTiers';

const NOW = '2026-12-22T12:00:00Z';

describe('D1VolunteerTiersStore', () => {
  it('holds a tier per season, never lowers it, and tracks what People got', async () => {
    const store = new D1VolunteerTiersStore(env.DB);
    await store.setHeld('vt-a', '2026-08-13', 2, NOW);
    await store.setHeld('vt-a', '2026-08-13', 3, NOW);
    await store.setHeld('vt-a', '2026-08-13', 2, NOW);
    await store.setHeld('vt-a', '2027-08-12', 1, NOW);
    expect((await store.heldForSeason('2026-08-13')).get('vt-a')).toEqual({ tier: 3, writtenTier: null });
    await store.markWritten('vt-a', '2026-08-13', 3, NOW);
    expect((await store.heldForSeason('2026-08-13')).get('vt-a')).toEqual({ tier: 3, writtenTier: 3 });
    expect((await store.heldForSeason('2027-08-12')).get('vt-a')).toEqual({ tier: 1, writtenTier: null });
  });

  it('records each reward once per person, season and tier', async () => {
    const store = new D1VolunteerTiersStore(env.DB);
    await store.recordReward('vt-b', '2026-08-13', 2, 'item-1', NOW);
    await store.recordReward('vt-b', '2026-08-13', 2, 'item-2', NOW);
    await store.recordReward('vt-b', '2026-08-13', 3, 'ambiguous', NOW);
    expect([...((await store.rewardsForSeason('2026-08-13')).get('vt-b') ?? [])].sort()).toEqual([2, 3]);
    expect((await store.rewardsForSeason('2027-08-12')).get('vt-b')).toBeUndefined();
  });
});
