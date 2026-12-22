// The tiers duty's memory (migration 0018): the tier each person holds in a season, what People
// last got, and which Rewards items exist. See src/custodian/tiers.ts.
export interface HeldTier { tier: number; writtenTier: number | null }

export interface VolunteerTiersStore {
  heldForSeason(season: string): Promise<Map<string, HeldTier>>;
  // owner id -> the tiers that already have a Rewards item this season
  rewardsForSeason(season: string): Promise<Map<string, Set<number>>>;
  setHeld(ownerItemId: string, season: string, tier: number, now: string): Promise<void>;
  markWritten(ownerItemId: string, season: string, tier: number, now: string): Promise<void>;
  recordReward(ownerItemId: string, season: string, tier: number, rewardItemId: string, now: string): Promise<void>;
}

export class D1VolunteerTiersStore implements VolunteerTiersStore {
  constructor(private db: D1Database) {}

  async heldForSeason(season: string) {
    const res = await this.db
      .prepare(`SELECT owner_item_id, tier, written_tier FROM volunteer_tiers WHERE season = ?1`)
      .bind(season)
      .all<{ owner_item_id: string; tier: number; written_tier: number | null }>();
    return new Map(res.results.map((r) => [r.owner_item_id, { tier: r.tier, writtenTier: r.written_tier }]));
  }

  async rewardsForSeason(season: string) {
    const res = await this.db
      .prepare(`SELECT owner_item_id, tier FROM tier_rewards WHERE season = ?1`)
      .bind(season)
      .all<{ owner_item_id: string; tier: number }>();
    const out = new Map<string, Set<number>>();
    for (const r of res.results) {
      if (!out.has(r.owner_item_id)) out.set(r.owner_item_id, new Set());
      out.get(r.owner_item_id)!.add(r.tier);
    }
    return out;
  }

  // Never lowers a stored tier (the duty already keeps it; this guards a stale caller too).
  async setHeld(ownerItemId: string, season: string, tier: number, now: string) {
    await this.db
      .prepare(`INSERT INTO volunteer_tiers (owner_item_id, season, tier, written_tier, updated_at) VALUES (?1, ?2, ?3, NULL, ?4)
                ON CONFLICT (owner_item_id, season) DO UPDATE SET tier = MAX(tier, excluded.tier), updated_at = excluded.updated_at`)
      .bind(ownerItemId, season, tier, now)
      .run();
  }

  async markWritten(ownerItemId: string, season: string, tier: number, now: string) {
    await this.db
      .prepare(`UPDATE volunteer_tiers SET written_tier = ?3, updated_at = ?4 WHERE owner_item_id = ?1 AND season = ?2`)
      .bind(ownerItemId, season, tier, now)
      .run();
  }

  async recordReward(ownerItemId: string, season: string, tier: number, rewardItemId: string, now: string) {
    await this.db
      .prepare(`INSERT OR IGNORE INTO tier_rewards (owner_item_id, season, tier, reward_item_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5)`)
      .bind(ownerItemId, season, tier, rewardItemId, now)
      .run();
  }
}
