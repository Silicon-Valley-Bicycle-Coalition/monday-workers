// What the member email results board is computed from: reads over the stewardship ledgers
// (sends, bounces, unsubscribes) and the map from (stage, month) to the board's Monday item.
// No email address is held in any of these tables, and none is read or logged here.

import type { StageKey } from '../stewardship/emails';

export interface LedgerSend { itemId: string; stage: StageKey; cycleKey: string; sentAt: string; renewedAt: string | null }
export interface LedgerBounce { itemId: string; stage: StageKey; cycleKey: string; kind: 'hard' | 'soft' | 'complaint' }
export interface LedgerUnsubscribe { itemId: string; stage: StageKey; requestedAt: string }

/** Accepted sends (sent or written) sent at or after `sinceIso`. */
export async function readSendsSince(db: D1Database, sinceIso: string): Promise<LedgerSend[]> {
  const { results } = await db
    .prepare(`SELECT item_id, stage, cycle_key, sent_at, renewed_at FROM stewardship_sends
              WHERE state IN ('sent', 'written') AND sent_at >= ?1
              ORDER BY sent_at, item_id`)
    .bind(sinceIso)
    .all<{ item_id: string; stage: StageKey; cycle_key: string; sent_at: string; renewed_at: string | null }>();
  return results.map((r) => ({
    itemId: r.item_id, stage: r.stage, cycleKey: r.cycle_key, sentAt: r.sent_at, renewedAt: r.renewed_at ?? null,
  }));
}

/** Bounces and complaints whose send is an accepted one sent at or after `sinceIso`. */
export async function readBouncesFor(db: D1Database, sinceIso: string): Promise<LedgerBounce[]> {
  const { results } = await db
    .prepare(`SELECT b.item_id, b.stage, b.cycle_key, b.kind
              FROM stewardship_bounces b
              JOIN stewardship_sends s
                ON s.item_id = b.item_id AND s.stage = b.stage AND s.cycle_key = b.cycle_key
              WHERE s.state IN ('sent', 'written') AND s.sent_at >= ?1
              ORDER BY b.bounced_at, b.event_id`)
    .bind(sinceIso)
    .all<{ item_id: string; stage: StageKey; cycle_key: string; kind: LedgerBounce['kind'] }>();
  return results.map((r) => ({ itemId: r.item_id, stage: r.stage, cycleKey: r.cycle_key, kind: r.kind }));
}

/** Opt-outs requested at or after `sinceIso` that name the email they came from. */
export async function readUnsubscribesSince(db: D1Database, sinceIso: string): Promise<LedgerUnsubscribe[]> {
  const { results } = await db
    .prepare(`SELECT item_id, stage, requested_at FROM stewardship_unsubscribes
              WHERE stage IS NOT NULL AND requested_at >= ?1
              ORDER BY requested_at, item_id`)
    .bind(sinceIso)
    .all<{ item_id: string; stage: StageKey; requested_at: string }>();
  return results.map((r) => ({ itemId: r.item_id, stage: r.stage, requestedAt: r.requested_at }));
}

/** Every saved board item, keyed `${stage}|${month}`. */
export async function readResultItems(db: D1Database): Promise<Map<string, string>> {
  const { results } = await db
    .prepare(`SELECT stage, month, item_id FROM email_results_items`)
    .all<{ stage: string; month: string; item_id: string }>();
  return new Map(results.map((r) => [`${r.stage}|${r.month}`, r.item_id]));
}

/** Remember the board item for (stage, month); a second save for the same key replaces the id. */
export async function saveResultItem(
  db: D1Database, stage: StageKey, month: string, itemId: string, nowIso: string,
): Promise<void> {
  await db
    .prepare(`INSERT INTO email_results_items (stage, month, item_id, updated_at) VALUES (?1, ?2, ?3, ?4)
              ON CONFLICT (stage, month) DO UPDATE SET item_id = excluded.item_id, updated_at = excluded.updated_at`)
    .bind(stage, month, itemId, nowIso)
    .run();
}
