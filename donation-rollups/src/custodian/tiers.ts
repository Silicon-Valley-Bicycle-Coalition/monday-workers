// The tiers duty (Volunteer's Journey spec, automation 7; execution plan PR 9). It counts each
// person's Completed shifts in the season, works out the tier they hold, and reports how many
// people sit at each tier.
//
// It writes only when donationRollups.tiers.output.writes is true and the tiers store
// (migration 0018) is wired in: People's Volunteer Tier column, and one Rewards board item per
// person, season and tier. A tier is never lowered inside a season (keptTier), and every write
// draws on the run's write budget; what the budget refuses is reported as remaining and done
// on the next run.
import type { CustodianDeps, DutyReport } from './custodian';
import { computeTier, keptTier } from '../tiers/compute';
import { AmbiguousWriteError } from '../monday/graphql';
import { errorText } from '../logSafe';

export interface TiersDetail {
  season: { startISO: string; endISO: string };
  people: number;
  byTier: Record<string, number>;
  // Shift counts that would reach a tier but for a fact with no source yet (e.g. 6 shifts and no
  // Ambassador Training record). Shows staff what is held back.
  heldByMissingFacts: number;
  writes?: { tierWrites: number; rewardsCreated: number; ambiguous: string[]; remaining: number; failures: { ownerItemId: string; error: string }[] };
}

export async function runTiers(deps: CustodianDeps, now: Date = deps.now ?? new Date()): Promise<DutyReport> {
  const cfg = deps.config.donationRollups.tiers ?? null;
  if (cfg === null) return { ok: true, summary: 'tiers not configured' };
  const counts = await deps.volunteers.seasonShiftCounts(cfg.shiftBoardIds, cfg.season.startISO, cfg.season.endISO);
  const byTier: Record<string, number> = {};
  let held = 0;
  const allFacts = Object.fromEntries(cfg.levels.flatMap((l) => l.requires).map((f) => [f, true]));
  const computed = new Map<string, number>();
  for (const { ownerItemId, shifts } of counts) {
    const tier = computeTier({ seasonShifts: shifts, facts: {} }, cfg);
    computed.set(ownerItemId, tier);
    byTier[String(tier)] = (byTier[String(tier)] ?? 0) + 1;
    if (computeTier({ seasonShifts: shifts, facts: allFacts }, cfg) > tier) held++;
  }
  const detail: TiersDetail = { season: cfg.season, people: counts.length, byTier, heldByMissingFacts: held };
  const parts = Object.keys(byTier).sort((a, b) => Number(a) - Number(b)).map((t) => `tier ${t}: ${byTier[t]}`);
  const head = `${counts.length} volunteer(s) with shifts in ${cfg.season.startISO}..${cfg.season.endISO}; ${parts.join(', ') || 'none'}; ${held} held by facts with no source yet`;

  const out = cfg.output;
  if (out === undefined || !out.writes || deps.tiers === undefined) {
    return { ok: true, summary: `${head} (report only, nothing written)`, detail };
  }

  // --- Writes ---
  const store = deps.tiers;
  const season = cfg.season.startISO;
  const seasonLabel = cfg.season.startISO.slice(0, 4);
  const nowISO = now.toISOString();
  const heldNow = await store.heldForSeason(season);
  const rewardsNow = await store.rewardsForSeason(season);
  const peopleBoard = String(out.peopleBoardId);
  const w = { tierWrites: 0, rewardsCreated: 0, ambiguous: [] as string[], remaining: 0, failures: [] as { ownerItemId: string; error: string }[] };
  let budgetOut = false;
  const take = () => {
    if (budgetOut) return false;
    if (deps.writeBudget?.take() === false) { budgetOut = true; return false; }
    return true;
  };

  for (const { ownerItemId, ownerBoardId } of counts) {
    if (ownerBoardId !== peopleBoard) continue; // a shift linked to another board's item: no tier column there
    const before = heldNow.get(ownerItemId) ?? null;
    const tier = keptTier(computed.get(ownerItemId) ?? 0, before?.tier ?? null);
    if (tier === 0) continue;
    try {
      if (before === null || tier > before.tier) await store.setHeld(ownerItemId, season, tier, nowISO);
      if ((before?.writtenTier ?? null) !== tier) {
        if (!take()) { w.remaining++; continue; }
        await deps.mondayClient.changeColumnValues(out.peopleBoardId, ownerItemId, { [out.tierColumn]: { label: out.labels[String(tier)] } });
        await store.markWritten(ownerItemId, season, tier, nowISO);
        w.tierWrites++;
      }
      const r = out.rewards;
      if (r === undefined) continue;
      const have = rewardsNow.get(ownerItemId) ?? new Set<number>();
      for (const level of [...cfg.levels].sort((a, b) => a.tier - b.tier)) {
        const text = r.items[String(level.tier)];
        if (level.tier > tier || text === undefined || have.has(level.tier)) continue;
        if (!take()) { w.remaining++; break; }
        let itemId: string;
        try {
          itemId = await deps.mondayClient.createItem(r.boardId, `${out.labels[String(level.tier)]} reward, ${seasonLabel} season`, {
            [r.columns.person]: { item_ids: [Number(ownerItemId)] },
            [r.columns.tier]: { label: out.labels[String(level.tier)] },
            [r.columns.season]: seasonLabel,
            [r.columns.reward]: { text },
          });
        } catch (err) {
          if (!(err instanceof AmbiguousWriteError)) throw err;
          // It may exist: never create it again; a human checks the board.
          itemId = 'ambiguous';
          w.ambiguous.push(`${ownerItemId}/tier ${level.tier}`);
        }
        await store.recordReward(ownerItemId, season, level.tier, itemId, nowISO);
        if (itemId !== 'ambiguous') w.rewardsCreated++;
      }
    } catch (err) {
      w.failures.push({ ownerItemId, error: errorText(err) });
    }
  }
  detail.writes = w;
  const ok = w.failures.length === 0 && w.ambiguous.length === 0;
  return {
    ok,
    summary: `${head}; wrote ${w.tierWrites} tier(s), created ${w.rewardsCreated} reward item(s)`
      + `${w.remaining > 0 ? `, ${w.remaining} left for the next run` : ''}`
      + `${w.ambiguous.length > 0 ? `; CHECK the Rewards board for ${w.ambiguous.join(', ')} (create may or may not have landed)` : ''}`
      + `${w.failures.length > 0 ? `; ${w.failures.length} failure(s)` : ''}`,
    detail,
  };
}
