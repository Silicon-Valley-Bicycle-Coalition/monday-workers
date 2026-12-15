// Every membership run of every owner (migration 0016, plan "Membership on any date"). The
// recompute replaces one owner's runs at once; the Membership Terms board mirrors them, one item
// per run, and staff filter that board by date to answer "who was a member on date D".
import type { MembershipRun, RunKind } from '../membership/derive';

export interface StoredRun extends MembershipRun {
  ownerItemId: string;
  ownerBoardId: string;
  termItemId: string | null;     // Membership Terms board item; null = not mirrored yet
  mirroredHash: string | null;   // what the board item last got; null = write it
  removed: boolean;              // no longer derived: its board item is to be archived
}

export interface MembershipRunsStore {
  // Current and removed rows of one owner, oldest start first.
  forOwner(ownerItemId: string): Promise<StoredRun[]>;
  // Make the owner's current runs exactly `runs`: insert new ones, update changed ones (and clear
  // their mirrored hash), mark the rest removed. Rows already right are not written. Returns how
  // many rows it wrote.
  replaceForOwner(ownerItemId: string, ownerBoardId: string, runs: MembershipRun[], now: string): Promise<{ changed: number }>;
  // The board item now holds `hash` for this run.
  markMirrored(ownerItemId: string, start: string, termItemId: string, hash: string): Promise<void>;
  // A removed run whose board item is archived (or never existed): forget it.
  forget(ownerItemId: string, start: string): Promise<void>;
}

interface D1Row {
  owner_item_id: string; owner_board_id: string; start_date: string; end_date: string | null; kind: RunKind;
  activities: number; term_item_id: string | null; mirrored_hash: string | null; removed_at: string | null;
}

const fromRow = (r: D1Row): StoredRun => ({
  ownerItemId: r.owner_item_id, ownerBoardId: r.owner_board_id, start: r.start_date, end: r.end_date, kind: r.kind,
  activities: r.activities, termItemId: r.term_item_id, mirroredHash: r.mirrored_hash, removed: r.removed_at !== null,
});

const sameRun = (a: MembershipRun, b: StoredRun): boolean =>
  !b.removed && a.end === b.end && a.kind === b.kind && a.activities === b.activities;

export class D1MembershipRunsStore implements MembershipRunsStore {
  constructor(private db: D1Database) {}

  async forOwner(ownerItemId: string): Promise<StoredRun[]> {
    const res = await this.db
      .prepare(`SELECT owner_item_id, owner_board_id, start_date, end_date, kind, activities, term_item_id, mirrored_hash, removed_at
                FROM membership_runs WHERE owner_item_id = ?1 ORDER BY start_date`)
      .bind(ownerItemId)
      .all<D1Row>();
    return res.results.map(fromRow);
  }

  async replaceForOwner(ownerItemId: string, ownerBoardId: string, runs: MembershipRun[], now: string): Promise<{ changed: number }> {
    const stored = new Map((await this.forOwner(ownerItemId)).map((r) => [r.start, r]));
    const statements: D1PreparedStatement[] = [];
    for (const run of runs) {
      const was = stored.get(run.start);
      stored.delete(run.start);
      if (was !== undefined && sameRun(run, was) && was.ownerBoardId === ownerBoardId) continue;
      statements.push(this.db
        .prepare(`INSERT INTO membership_runs (owner_item_id, owner_board_id, start_date, end_date, kind, activities, updated_at)
                  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                  ON CONFLICT (owner_item_id, start_date) DO UPDATE SET
                    owner_board_id = excluded.owner_board_id, end_date = excluded.end_date, kind = excluded.kind,
                    activities = excluded.activities, updated_at = excluded.updated_at,
                    mirrored_hash = NULL, removed_at = NULL`)
        .bind(ownerItemId, ownerBoardId, run.start, run.end, run.kind, run.activities, now));
    }
    for (const gone of stored.values()) {
      if (gone.removed) continue;
      statements.push(this.db
        .prepare(`UPDATE membership_runs SET removed_at = ?3, mirrored_hash = NULL, updated_at = ?3
                  WHERE owner_item_id = ?1 AND start_date = ?2`)
        .bind(ownerItemId, gone.start, now));
    }
    if (statements.length > 0) await this.db.batch(statements);
    return { changed: statements.length };
  }

  async markMirrored(ownerItemId: string, start: string, termItemId: string, hash: string): Promise<void> {
    await this.db
      .prepare(`UPDATE membership_runs SET term_item_id = ?3, mirrored_hash = ?4 WHERE owner_item_id = ?1 AND start_date = ?2`)
      .bind(ownerItemId, start, termItemId, hash)
      .run();
  }

  async forget(ownerItemId: string, start: string): Promise<void> {
    await this.db
      .prepare(`DELETE FROM membership_runs WHERE owner_item_id = ?1 AND start_date = ?2 AND removed_at IS NOT NULL`)
      .bind(ownerItemId, start)
      .run();
  }
}
