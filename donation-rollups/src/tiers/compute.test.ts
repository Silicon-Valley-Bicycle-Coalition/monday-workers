import { describe, it, expect } from 'vitest';
import { computeTier, keptTier, inSeason } from './compute';
import type { TiersConfig } from '../types';

// Zachary Kearsley's draft tiers (Dec 16, 2026), as in config/sandbox.json.
const CFG: TiersConfig = {
  season: { startISO: '2026-08-01', endISO: '2027-02-28' },
  shiftBoardIds: ['18437342662'],
  levels: [
    { tier: 1, shifts: 0, requires: ['portalSignIn'] },
    { tier: 2, shifts: 1, requires: [] },
    { tier: 3, shifts: 3, requires: [] },
    { tier: 4, shifts: 6, requires: ['ambassadorSignUp'] },
    { tier: 5, shifts: 6, requires: ['ambassadorTraining', 'localTeamOrRide'] },
  ],
};

describe('computeTier', () => {
  it('no shifts and no sign-in is no tier', () => {
    expect(computeTier({ seasonShifts: 0, facts: {} }, CFG)).toBe(0);
  });
  it('a portal sign-in alone is tier 1', () => {
    expect(computeTier({ seasonShifts: 0, facts: { portalSignIn: true } }, CFG)).toBe(1);
  });
  it('one shift is tier 2, even with no sign-in fact', () => {
    expect(computeTier({ seasonShifts: 1, facts: {} }, CFG)).toBe(2);
  });
  it('three to five shifts are tier 3', () => {
    expect(computeTier({ seasonShifts: 3, facts: {} }, CFG)).toBe(3);
    expect(computeTier({ seasonShifts: 5, facts: {} }, CFG)).toBe(3);
  });
  it('six shifts with no training fact stay at tier 3', () => {
    expect(computeTier({ seasonShifts: 6, facts: {} }, CFG)).toBe(3);
  });
  it('six shifts and an Ambassador sign-up is tier 4', () => {
    expect(computeTier({ seasonShifts: 6, facts: { ambassadorSignUp: true } }, CFG)).toBe(4);
  });
  it('tier 5 needs both the training and a Local Team or ride', () => {
    expect(computeTier({ seasonShifts: 6, facts: { ambassadorSignUp: true, ambassadorTraining: true } }, CFG)).toBe(4);
    expect(computeTier({ seasonShifts: 6, facts: { ambassadorTraining: true, localTeamOrRide: true } }, CFG)).toBe(5);
  });
});

describe('keptTier', () => {
  it('keeps a tier earned earlier this season', () => {
    expect(keptTier(2, 3)).toBe(3);
  });
  it('raises to the computed tier', () => {
    expect(keptTier(3, 2)).toBe(3);
    expect(keptTier(2, null)).toBe(2);
  });
});

describe('inSeason', () => {
  const season = { startISO: '2026-08-01', endISO: '2027-02-28' };
  it('includes both ends and reads timestamps by their date', () => {
    expect(inSeason('2026-08-01', season)).toBe(true);
    expect(inSeason('2027-02-28T23:00:00Z', season)).toBe(true);
  });
  it('excludes dates outside and a missing date', () => {
    expect(inSeason('2026-07-31', season)).toBe(false);
    expect(inSeason('2027-03-01', season)).toBe(false);
    expect(inSeason(null, season)).toBe(false);
  });
});
