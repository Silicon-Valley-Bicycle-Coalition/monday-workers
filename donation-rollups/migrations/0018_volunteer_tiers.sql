-- Volunteer tiers (Volunteer's Journey spec, automation 7; execution plan PR 9). Written by the
-- custodian's `tiers` duty, and only when donationRollups.tiers.output.writes is true.
--
-- volunteer_tiers: the tier a person holds in a season. `tier` never goes down inside a season
-- (keptTier). written_tier is what People's Volunteer Tier column last got; NULL = not written.
CREATE TABLE volunteer_tiers (
  owner_item_id TEXT NOT NULL,
  season TEXT NOT NULL,              -- the season's startISO, e.g. 2026-08-13
  tier INTEGER NOT NULL,
  written_tier INTEGER,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_item_id, season)
);

-- tier_rewards: one Rewards board item per person, season and tier, so a re-run never adds a
-- second. reward_item_id is 'ambiguous' when the create may have committed but gave no id: the
-- duty never creates that one again and reports it for a human to check.
CREATE TABLE tier_rewards (
  owner_item_id TEXT NOT NULL,
  season TEXT NOT NULL,
  tier INTEGER NOT NULL,
  reward_item_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_item_id, season, tier)
);
