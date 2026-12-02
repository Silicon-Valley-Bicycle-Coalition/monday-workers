// Bounces and spam complaints for stewardship emails, one row per Email Sending event
// (migration 0014). The consumer (stewardship/bounces.ts) records each event here before it
// touches Monday; the daily run (stewardship/run.ts) reads the pauses. No email address is stored:
// an address is known only by its keyed fingerprint (stewardship/addressHash.ts).

import type { StageKey } from '../stewardship/emails';

export type BounceKind = 'hard' | 'soft' | 'complaint';

export interface BounceRecord {
  eventId: string;
  itemId: string;
  stage: StageKey;
  cycleKey: string;
  addressHash: string;
  kind: BounceKind;
  // The receiving server's answer, addresses scrubbed by the caller; null when there is none.
  reason: string | null;
  bouncedAt: string;
}

/**
 * Stores the event unless it is already there (a redelivery), and says whether its timeline
 * entry has been written. The first delivery's values stand.
 */
export async function recordBounce(db: D1Database, record: BounceRecord): Promise<{ writtenAt: string | null }> {
  await db
    .prepare(`INSERT INTO stewardship_bounces (event_id, item_id, stage, cycle_key, address_hash, kind, reason, bounced_at)
              VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT (event_id) DO NOTHING`)
    .bind(record.eventId, record.itemId, record.stage, record.cycleKey, record.addressHash, record.kind, record.reason, record.bouncedAt)
    .run();
  const row = await db.prepare(`SELECT written_at FROM stewardship_bounces WHERE event_id = ?1`).bind(record.eventId).first<{ written_at: string | null }>();
  return { writtenAt: row?.written_at ?? null };
}

/** The People timeline entry for this event is confirmed. */
export async function markBounceWritten(db: D1Database, eventId: string, nowISO: string): Promise<void> {
  await db.prepare(`UPDATE stewardship_bounces SET written_at = ?2 WHERE event_id = ?1 AND written_at IS NULL`).bind(eventId, nowISO).run();
}

/**
 * Who gets no stewardship email: an address that hard-bounced or complained (until the person's
 * Personal Email is a different address), and a person who complained (whatever their address).
 * A soft bounce pauses nothing.
 */
export async function readPauses(db: D1Database): Promise<{ addressHashes: Set<string>; itemIds: Set<string> }> {
  const { results } = await db
    .prepare(`SELECT DISTINCT address_hash, item_id, kind FROM stewardship_bounces WHERE kind IN ('hard', 'complaint')`)
    .all<{ address_hash: string; item_id: string; kind: BounceKind }>();
  const addressHashes = new Set<string>();
  const itemIds = new Set<string>();
  for (const row of results) {
    addressHashes.add(row.address_hash);
    if (row.kind === 'complaint') itemIds.add(row.item_id);
  }
  return { addressHashes, itemIds };
}
