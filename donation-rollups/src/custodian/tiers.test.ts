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

type Count = { ownerItemId: string; ownerBoardId?: string | null; shifts: number };
function deps(counts: Count[], tiers: TiersConfig | null, calls: unknown[][] = []): CustodianDeps {
  return {
    volunteers: { seasonShiftCounts: async (...args: unknown[]) => { calls.push(args); return counts.map((c) => ({ ownerBoardId: '77', ...c })); } },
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

import { WriteBudget } from './writeBudget';
import { AmbiguousWriteError } from '../monday/graphql';
import type { VolunteerTiersStore, HeldTier } from '../db/volunteerTiers';

const OUTPUT = {
  writes: true, peopleBoardId: 77, tierColumn: 'tierCol',
  labels: { 1: 'Tier 1', 2: 'Tier 2', 3: 'Tier 3', 4: 'Tier 4' },
  rewards: { boardId: 88, columns: { person: 'p', tier: 't', season: 's', reward: 'r' }, items: { 2: 'Badge', 3: 'Jersey or beanie' } },
};

class FakeStore implements VolunteerTiersStore {
  held = new Map<string, HeldTier>();
  rewards = new Map<string, Set<number>>();
  async heldForSeason() { return new Map([...this.held].map(([k, v]) => [k, { ...v }])); }
  async rewardsForSeason() { return new Map([...this.rewards].map(([k, v]) => [k, new Set(v)])); }
  async setHeld(o: string, _s: string, tier: number) { const h = this.held.get(o); this.held.set(o, { tier: Math.max(tier, h?.tier ?? 0), writtenTier: h?.writtenTier ?? null }); }
  async markWritten(o: string, _s: string, tier: number) { this.held.get(o)!.writtenTier = tier; }
  async recordReward(o: string, _s: string, tier: number) { if (!this.rewards.has(o)) this.rewards.set(o, new Set()); this.rewards.get(o)!.add(tier); }
}

function writeDeps(counts: Count[], store: FakeStore, log: string[], opts: { budget?: number; ambiguousOn?: string; writes?: boolean } = {}): CustodianDeps {
  const d = deps(counts, { ...TIERS, output: { ...OUTPUT, writes: opts.writes ?? true } });
  let n = 0;
  return {
    ...d, tiers: store, writeBudget: new WriteBudget(opts.budget ?? 100),
    mondayClient: {
      changeColumnValues: async (board: number, item: string, values: Record<string, { label: string }>) => { log.push(`set ${board}/${item} ${values.tierCol?.label}`); },
      createItem: async (board: number, name: string, values: Record<string, unknown>) => {
        const key = `${(values.p as { item_ids: number[] }).item_ids[0]}/${(values.t as { label: string }).label}`;
        if (key === opts.ambiguousOn) throw new AmbiguousWriteError('maybe');
        log.push(`create ${board} ${name} ${key} ${values.s} ${(values.r as { text: string }).text}`);
        return String(++n);
      },
    },
  } as unknown as CustodianDeps;
}

describe('runTiers writes', () => {
  it('writes nothing when output.writes is false, even with a store', async () => {
    const log: string[] = [];
    const store = new FakeStore();
    const report = await runTiers(writeDeps([{ ownerItemId: '1', shifts: 3 }], store, log, { writes: false }), new Date('2026-12-22T09:00:00Z'));
    expect(log).toEqual([]);
    expect(store.held.size).toBe(0);
    expect(report.summary).toContain('nothing written');
  });

  it('sets the tier column and creates one Rewards item per tier reached, then a re-run does nothing', async () => {
    const log: string[] = [];
    const store = new FakeStore();
    const counts = [{ ownerItemId: '1', shifts: 3 }, { ownerItemId: '2', shifts: 1 }, { ownerItemId: '3', shifts: 2, ownerBoardId: 'other' }];
    const report = await runTiers(writeDeps(counts, store, log), new Date('2026-12-22T09:00:00Z'));
    expect(log).toEqual([
      'set 77/1 Tier 3',
      'create 88 Tier 2 reward, 2026 season 1/Tier 2 2026 Badge',
      'create 88 Tier 3 reward, 2026 season 1/Tier 3 2026 Jersey or beanie',
      'set 77/2 Tier 2',
      'create 88 Tier 2 reward, 2026 season 2/Tier 2 2026 Badge',
    ]);
    expect(report.ok).toBe(true);
    expect((report.detail as { writes: unknown }).writes).toEqual({ tierWrites: 2, rewardsCreated: 3, ambiguous: [], remaining: 0, failures: [] });
    const again: string[] = [];
    await runTiers(writeDeps(counts, store, again), new Date('2026-12-23T09:00:00Z'));
    expect(again).toEqual([]);
  });

  it('never lowers a tier inside a season', async () => {
    const store = new FakeStore();
    await runTiers(writeDeps([{ ownerItemId: '1', shifts: 3 }], store, []));
    const log: string[] = [];
    await runTiers(writeDeps([{ ownerItemId: '1', shifts: 1 }], store, log));
    expect(log).toEqual([]);
    expect(store.held.get('1')).toEqual({ tier: 3, writtenTier: 3 });
  });

  it('stops at the write budget and reports the rest as remaining', async () => {
    const log: string[] = [];
    const store = new FakeStore();
    const report = await runTiers(writeDeps([{ ownerItemId: '1', shifts: 3 }, { ownerItemId: '2', shifts: 1 }], store, log, { budget: 2 }));
    expect(log).toEqual(['set 77/1 Tier 3', 'create 88 Tier 2 reward, 2026 season 1/Tier 2 2026 Badge']);
    expect((report.detail as { writes: { remaining: number } }).writes.remaining).toBe(2);
    const next: string[] = [];
    await runTiers(writeDeps([{ ownerItemId: '1', shifts: 3 }, { ownerItemId: '2', shifts: 1 }], store, next));
    expect(next).toEqual(['create 88 Tier 3 reward, 2026 season 1/Tier 3 2026 Jersey or beanie', 'set 77/2 Tier 2', 'create 88 Tier 2 reward, 2026 season 2/Tier 2 2026 Badge']);
  });

  it('an ambiguous create is recorded, never retried, and flagged for a human', async () => {
    const store = new FakeStore();
    const report = await runTiers(writeDeps([{ ownerItemId: '1', shifts: 1 }], store, [], { ambiguousOn: '1/Tier 2' }));
    expect(report.ok).toBe(false);
    expect(report.summary).toContain('CHECK the Rewards board for 1/tier 2');
    const log: string[] = [];
    await runTiers(writeDeps([{ ownerItemId: '1', shifts: 1 }], store, log));
    expect(log).toEqual([]);
  });
});
