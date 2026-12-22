// The tiers duty (Volunteer's Journey spec, automation 7; execution plan PR 9). Report only: it
// counts each person's Completed shifts in the season, works out the tier they would hold, and
// returns how many people sit at each tier. It writes nothing to Monday. Writing a Tier column
// and Rewards items waits on staff sign-off of the tiers and on dwk's yes for those boards.
import type { CustodianDeps, DutyReport } from './custodian';
import { computeTier } from '../tiers/compute';

export interface TiersDetail {
  season: { startISO: string; endISO: string };
  people: number;
  byTier: Record<string, number>;
  // Shift counts that would reach a tier but for a fact with no source yet (e.g. 6 shifts and no
  // Ambassador Training record). Shows staff what is held back.
  heldByMissingFacts: number;
}

export async function runTiers(deps: CustodianDeps): Promise<DutyReport> {
  const cfg = deps.config.donationRollups.tiers ?? null;
  if (cfg === null) return { ok: true, summary: 'tiers not configured' };
  const counts = await deps.volunteers.seasonShiftCounts(cfg.shiftBoardIds, cfg.season.startISO, cfg.season.endISO);
  const byTier: Record<string, number> = {};
  let held = 0;
  const allFacts = Object.fromEntries(cfg.levels.flatMap((l) => l.requires).map((f) => [f, true]));
  for (const { shifts } of counts) {
    const tier = computeTier({ seasonShifts: shifts, facts: {} }, cfg);
    byTier[String(tier)] = (byTier[String(tier)] ?? 0) + 1;
    if (computeTier({ seasonShifts: shifts, facts: allFacts }, cfg) > tier) held++;
  }
  const detail: TiersDetail = { season: cfg.season, people: counts.length, byTier, heldByMissingFacts: held };
  const parts = Object.keys(byTier).sort((a, b) => Number(a) - Number(b)).map((t) => `tier ${t}: ${byTier[t]}`);
  return { ok: true, summary: `${counts.length} volunteer(s) with shifts in ${cfg.season.startISO}..${cfg.season.endISO}; ${parts.join(', ') || 'none'}; ${held} held by facts with no source yet (report only, nothing written)`, detail };
}
