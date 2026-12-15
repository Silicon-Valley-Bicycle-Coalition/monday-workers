// Reads donation-rollups' membership_runs table (its migration 0016). This Worker binds that
// database only to read it: every statement here is a SELECT, and nothing else in the Worker
// touches DB.
import type { Period } from '../list/members';

interface Row { owner_item_id: string; start_date: string; end_date: string | null }

/** Every current membership period, grouped by People item id, oldest first. */
export async function readPeriods(db: D1Database): Promise<Map<string, Period[]>> {
  const { results } = await db
    .prepare('SELECT owner_item_id, start_date, end_date FROM membership_runs WHERE removed_at IS NULL ORDER BY owner_item_id, start_date')
    .all<Row>();
  const out = new Map<string, Period[]>();
  for (const r of results) {
    const list = out.get(r.owner_item_id) ?? [];
    list.push({ start: r.start_date, end: r.end_date });
    out.set(r.owner_item_id, list);
  }
  return out;
}
