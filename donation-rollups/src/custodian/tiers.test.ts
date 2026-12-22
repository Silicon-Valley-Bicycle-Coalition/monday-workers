import { describe, it, expect } from 'vitest';
import { runTiers } from './tiers';
import type { CustodianDeps } from './custodian';
import type { TiersConfig } from '../types';

const TIERS: TiersConfig = {
  season: { startISO: '2026-08-01', endISO: '2027-02-28' },
  shiftBoardIds: ['vol'],
  levels: [
    { tier: 1, shifts: 0, requires: ['portalSignIn'] },
    { tier: 2, shifts: 1, requires: [] },
    { tier: 3, shifts: 3, requires: [] },
    { tier: 4, shifts: 6, requires: ['ambassadorSignUp'] },
  ],
};

function deps(counts: { ownerItemId: string; shifts: number }[], tiers: TiersConfig | null, calls: unknown[][] = []): CustodianDeps {
  return {
    volunteers: { seasonShiftCounts: async (...args: unknown[]) => { calls.push(args); return counts; } },
    mondayClient: new Proxy({}, { get: () => () => { throw new Error('the tiers duty must not call Monday'); } }),
    config: { donationRollups: { tiers } },
  } as unknown as CustodianDeps;
}

describe('runTiers', () => {
  it('is off when tiers is not configured', async () => {
    expect(await runTiers(deps([], null))).toEqual({ ok: true, summary: 'tiers not configured' });
  });

  it('counts people per tier for the configured season and boards, and calls no Monday API', async () => {
    const calls: unknown[][] = [];
    const report = await runTiers(deps([
      { ownerItemId: 'a', shifts: 1 }, { ownerItemId: 'b', shifts: 2 }, { ownerItemId: 'c', shifts: 4 }, { ownerItemId: 'd', shifts: 7 },
    ], TIERS, calls));
    expect(calls).toEqual([[['vol'], '2026-08-01', '2027-02-28']]);
    expect(report.ok).toBe(true);
    expect(report.detail).toEqual({ season: TIERS.season, people: 4, byTier: { 2: 2, 3: 2 }, heldByMissingFacts: 1 });
    expect(report.summary).toContain('tier 2: 2, tier 3: 2');
    expect(report.summary).toContain('nothing written');
  });

  it('reports none when nobody has a shift in the season', async () => {
    const report = await runTiers(deps([], TIERS));
    expect(report.detail).toEqual({ season: TIERS.season, people: 0, byTier: {}, heldByMissingFacts: 0 });
    expect(report.summary).toContain('none');
  });
});
