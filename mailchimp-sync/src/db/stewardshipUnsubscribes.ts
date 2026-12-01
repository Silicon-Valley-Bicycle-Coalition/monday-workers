// Opt-outs from the stewardship emails' unsubscribe page, saved in D1 first. The page answers
// "unsubscribed" once the row exists, whatever the write switch says or whether Monday answers;
// the daily run ticks Member Emails Off (applied_at) and adds the timeline entry (logged_at) for
// rows that still need them. While a row is unapplied, the run treats the person as opted out.
// No email address is stored.

import type { StageKey } from '../stewardship/emails';

// 'link': an email's unsubscribe link. 'portal': a signed-in member on the portal's Profile tab.
export type UnsubscribeSource = 'link' | 'portal';

export interface UnsubscribeRow {
  itemId: string;
  stage: StageKey | null;
  source: UnsubscribeSource;
  requestedAt: string;
  appliedAt: string | null;
  loggedAt: string | null;
}

interface RawRow { item_id: string; stage: StageKey | null; source: string | null; requested_at: string; applied_at: string | null; logged_at: string | null }

const toRow = (r: RawRow): UnsubscribeRow => ({
  itemId: r.item_id, stage: r.stage, source: r.source === 'portal' ? 'portal' : 'link', requestedAt: r.requested_at, appliedAt: r.applied_at, loggedAt: r.logged_at,
});

/** Save an opt-out. A repeat click while an earlier one is still open adds nothing. */
export async function recordUnsubscribe(db: D1Database, itemId: string, stage: StageKey | null, nowISO: string, source: UnsubscribeSource = 'link'): Promise<void> {
  await db
    .prepare(`INSERT INTO stewardship_unsubscribes (item_id, stage, requested_at, source)
              SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS (
                SELECT 1 FROM stewardship_unsubscribes WHERE item_id = ?1 AND logged_at IS NULL)`)
    .bind(itemId, stage, nowISO, source)
    .run();
}

/** Member Emails Off is ticked for every open opt-out of this item. */
export async function markUnsubscribeApplied(db: D1Database, itemId: string, nowISO: string): Promise<void> {
  await db
    .prepare(`UPDATE stewardship_unsubscribes SET applied_at = ?2 WHERE item_id = ?1 AND applied_at IS NULL`)
    .bind(itemId, nowISO)
    .run();
}

/** The timeline entry is written: the opt-out is finished. */
export async function markUnsubscribeLogged(db: D1Database, row: Pick<UnsubscribeRow, 'itemId' | 'requestedAt'>, nowISO: string): Promise<void> {
  await db
    .prepare(`UPDATE stewardship_unsubscribes SET logged_at = ?3, applied_at = COALESCE(applied_at, ?3)
              WHERE item_id = ?1 AND requested_at = ?2`)
    .bind(row.itemId, row.requestedAt, nowISO)
    .run();
}

/** Opt-outs still owed a Monday write (the tick, the timeline entry or both), oldest first. */
export async function openUnsubscribes(db: D1Database, limit: number): Promise<UnsubscribeRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM stewardship_unsubscribes WHERE logged_at IS NULL ORDER BY requested_at, item_id LIMIT ?1`)
    .bind(limit)
    .all<RawRow>();
  return results.map(toRow);
}

/** Items with an opt-out not yet ticked on People: the plan treats them as Member Emails Off. */
export async function unappliedUnsubscribeItems(db: D1Database): Promise<Set<string>> {
  const { results } = await db
    .prepare(`SELECT DISTINCT item_id FROM stewardship_unsubscribes WHERE applied_at IS NULL`)
    .all<{ item_id: string }>();
  return new Set(results.map((r) => r.item_id));
}

/** One item's opt-outs still owed a Monday write (the tick, the timeline entry or both), oldest first. */
export async function openUnsubscribesFor(db: D1Database, itemId: string): Promise<UnsubscribeRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM stewardship_unsubscribes WHERE item_id = ?1 AND logged_at IS NULL ORDER BY requested_at`)
    .bind(itemId)
    .all<RawRow>();
  return results.map(toRow);
}

/** True while the item has an opt-out Monday doesn't show yet. */
export async function hasUnappliedUnsubscribe(db: D1Database, itemId: string): Promise<boolean> {
  const row = await db.prepare(`SELECT 1 AS open FROM stewardship_unsubscribes WHERE item_id = ?1 AND applied_at IS NULL LIMIT 1`).bind(itemId).first();
  return row !== null;
}
