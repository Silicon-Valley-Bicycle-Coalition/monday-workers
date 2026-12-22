// Volunteer tiers (Volunteer's Journey spec, automation 7; execution plan PR 9). Pure: the
// custodian's `tiers` duty reads the facts and calls these; nothing here does I/O.
//
// A tier needs a number of Completed shifts in the season plus, for the higher tiers, facts that
// SVBC does not record yet (portal sign-in, Ambassador Training, Local Team or group ride). A fact
// with no source reads as false, so until it has one no person reaches a tier that needs it.
import type { TiersConfig, TierFact } from '../types';

export interface TierFacts {
  seasonShifts: number;
  facts: Partial<Record<TierFact, boolean>>;
}

// The highest level whose shift count and every required fact are met; 0 = no tier.
export function computeTier(f: TierFacts, cfg: TiersConfig): number {
  let best = 0;
  for (const level of cfg.levels) {
    const factsMet = level.requires.every((fact) => f.facts[fact] === true);
    if (f.seasonShifts >= level.shifts && factsMet && level.tier > best) best = level.tier;
  }
  return best;
}

// Never take a tier away inside a season: a shift later marked No-show, or a sign-up moved to
// someone else, lowers the computed tier but not the one already earned. A new season starts
// from the computed tier.
export function keptTier(computed: number, earnedThisSeason: number | null): number {
  return Math.max(computed, earnedThisSeason ?? 0);
}

// True when the ISO date (YYYY-MM-DD or a timestamp) falls inside the season, both ends inclusive.
export function inSeason(dateISO: string | null, season: { startISO: string; endISO: string }): boolean {
  if (dateISO === null) return false;
  const d = dateISO.slice(0, 10);
  return d >= season.startISO && d <= season.endISO;
}
