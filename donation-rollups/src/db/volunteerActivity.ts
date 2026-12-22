// Event Registrations check-ins (and the 2014-2020 Volunteers board, loaded once) as
// membership activity — spec 2026-10-09 "Volunteer activity in D1". One row per registration
// item; the consumer folds qualifying rows into the owner's runs next to their gifts.
export type VolunteerSource = 'webhook' | 'sweep' | 'historical';

export interface VolunteerActivityRow {
  registrationItemId: string;
  boardId: string;
  ownerItemId: string | null;
  ownerBoardId: string | null;
  activityDateISO: string | null;
  hours: number | null;
  qualifies: boolean;
  source: VolunteerSource;
  // A Volunteers-board sign-up still to come (historicalShiftPending): it never counts as
  // activity, only toward the Pending status. Absent = false.
  pending?: boolean;
}

export interface VolunteerActivityStore {
  // Returns the owner the row pointed at before, when this write moved it to someone else —
  // the consumer recomputes that person too (same shape as a Donor-link re-point).
  upsert(row: VolunteerActivityRow, now: string): Promise<{ previousOwner: { ownerItemId: string; ownerBoardId: string } | null }>;
  // Bulk path for the membership duty's load phase; one D1 batch per 50 rows keeps the full load
  // inside the per-invocation subrequest budget.
  upsertMany(rows: VolunteerActivityRow[], now: string): Promise<void>;
  forOwner(ownerItemId: string): Promise<VolunteerActivityRow[]>;
  // Whether the owner has a pending sign-up row (migration 0017).
  hasPendingSignUp(ownerItemId: string): Promise<boolean>;
  // Every stored row of one board, qualifying or not — the nightly Volunteers-board load compares
  // what Monday says now against it to find the rows that are new or changed.
  forBoard(boardId: string): Promise<VolunteerActivityRow[]>;
  // A deleted registration: keep the row, stop it counting, and say who it counted for.
  markRemoved(registrationItemId: string, now: string): Promise<{ ownerItemId: string; ownerBoardId: string } | null>;
  // Distinct owners with at least one qualifying or pending row, cursored by owner id — the
  // membership duty's "people with check-ins (or sign-ups) but no gift" source.
  ownersWithActivity(afterOwnerId: string, limit: number): Promise<{ ownerItemId: string; ownerBoardId: string | null }[]>;
  // Qualifying rows per owner on the given boards, dated inside [startISO, endISO] — the tiers
  // duty's season shift count. Unlinked rows and rows with no date never count.
  seasonShiftCounts(boardIds: string[], startISO: string, endISO: string): Promise<{ ownerItemId: string; ownerBoardId: string | null; shifts: number }[]>;
}

interface D1Row {
  registration_item_id: string; board_id: string; owner_item_id: string | null; owner_board_id: string | null;
  activity_date: string | null; hours: number | null; qualifies: number; source: VolunteerSource; pending?: number | null;
}

const fromRow = (r: D1Row): VolunteerActivityRow => ({
  registrationItemId: r.registration_item_id, boardId: r.board_id,
  ownerItemId: r.owner_item_id, ownerBoardId: r.owner_board_id,
  activityDateISO: r.activity_date, hours: r.hours, qualifies: r.qualifies === 1, source: r.source,
  pending: r.pending === 1,
});

const CHUNK = 50;

const UPSERT_SQL = `INSERT INTO volunteer_activity (registration_item_id, board_id, owner_item_id, owner_board_id,
                  activity_date, hours, qualifies, source, updated_at, pending)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
                ON CONFLICT (registration_item_id) DO UPDATE SET
                  board_id = excluded.board_id, owner_item_id = excluded.owner_item_id,
                  owner_board_id = excluded.owner_board_id, activity_date = excluded.activity_date,
                  hours = excluded.hours, qualifies = excluded.qualifies, source = excluded.source,
                  updated_at = excluded.updated_at, pending = excluded.pending`;

export class D1VolunteerActivityStore implements VolunteerActivityStore {
  constructor(private db: D1Database) {}

  async upsert(row: VolunteerActivityRow, now: string) {
    const before = await this.db
      .prepare(`SELECT owner_item_id, owner_board_id FROM volunteer_activity WHERE registration_item_id = ?1`)
      .bind(row.registrationItemId)
      .first<{ owner_item_id: string | null; owner_board_id: string | null }>();
    await this.db
      .prepare(UPSERT_SQL)
      .bind(row.registrationItemId, row.boardId, row.ownerItemId, row.ownerBoardId,
        row.activityDateISO, row.hours, row.qualifies ? 1 : 0, row.source, now, row.pending ? 1 : 0)
      .run();
    const moved = before !== null && before.owner_item_id !== null && before.owner_item_id !== row.ownerItemId;
    return { previousOwner: moved ? { ownerItemId: before.owner_item_id!, ownerBoardId: before.owner_board_id ?? '' } : null };
  }

  async upsertMany(rows: VolunteerActivityRow[], now: string): Promise<void> {
    for (let i = 0; i < rows.length; i += CHUNK) {
      await this.db.batch(rows.slice(i, i + CHUNK).map((row) => this.db
        .prepare(UPSERT_SQL)
        .bind(row.registrationItemId, row.boardId, row.ownerItemId, row.ownerBoardId,
          row.activityDateISO, row.hours, row.qualifies ? 1 : 0, row.source, now, row.pending ? 1 : 0)));
    }
  }

  async forOwner(ownerItemId: string): Promise<VolunteerActivityRow[]> {
    const res = await this.db
      .prepare(`SELECT registration_item_id, board_id, owner_item_id, owner_board_id, activity_date, hours, qualifies, source
                FROM volunteer_activity WHERE owner_item_id = ?1 AND qualifies = 1
                ORDER BY activity_date, registration_item_id`)
      .bind(ownerItemId)
      .all<D1Row>();
    return res.results.map(fromRow);
  }

  async hasPendingSignUp(ownerItemId: string): Promise<boolean> {
    const r = await this.db
      .prepare(`SELECT 1 AS one FROM volunteer_activity WHERE owner_item_id = ?1 AND pending = 1 LIMIT 1`)
      .bind(ownerItemId)
      .first<{ one: number }>();
    return r !== null;
  }

  async forBoard(boardId: string): Promise<VolunteerActivityRow[]> {
    const res = await this.db
      .prepare(`SELECT registration_item_id, board_id, owner_item_id, owner_board_id, activity_date, hours, qualifies, source, pending
                FROM volunteer_activity WHERE board_id = ?1`)
      .bind(boardId)
      .all<D1Row>();
    return res.results.map(fromRow);
  }

  async markRemoved(registrationItemId: string, now: string) {
    const r = await this.db
      .prepare(`SELECT owner_item_id, owner_board_id FROM volunteer_activity WHERE registration_item_id = ?1`)
      .bind(registrationItemId)
      .first<{ owner_item_id: string | null; owner_board_id: string | null }>();
    if (r === null) return null;
    await this.db
      .prepare(`UPDATE volunteer_activity SET qualifies = 0, pending = 0, updated_at = ?2 WHERE registration_item_id = ?1`)
      .bind(registrationItemId, now)
      .run();
    return r.owner_item_id === null ? null : { ownerItemId: r.owner_item_id, ownerBoardId: r.owner_board_id ?? '' };
  }

  async seasonShiftCounts(boardIds: string[], startISO: string, endISO: string) {
    if (boardIds.length === 0) return [];
    const marks = boardIds.map((_, i) => `?${i + 3}`).join(', ');
    // activity_date may be a date or a timestamp; compare its date part.
    const res = await this.db
      .prepare(`SELECT owner_item_id, MIN(owner_board_id) AS owner_board_id, COUNT(*) AS shifts FROM volunteer_activity
                WHERE qualifies = 1 AND owner_item_id IS NOT NULL AND activity_date IS NOT NULL
                  AND substr(activity_date, 1, 10) BETWEEN ?1 AND ?2 AND board_id IN (${marks})
                GROUP BY owner_item_id ORDER BY owner_item_id`)
      .bind(startISO, endISO, ...boardIds)
      .all<{ owner_item_id: string; owner_board_id: string | null; shifts: number }>();
    return res.results.map((r) => ({ ownerItemId: r.owner_item_id, ownerBoardId: r.owner_board_id, shifts: r.shifts }));
  }

  async ownersWithActivity(afterOwnerId: string, limit: number) {
    const res = await this.db
      .prepare(`SELECT owner_item_id, MIN(owner_board_id) AS owner_board_id FROM volunteer_activity
                WHERE (qualifies = 1 OR pending = 1) AND owner_item_id IS NOT NULL AND owner_item_id > ?1
                GROUP BY owner_item_id ORDER BY owner_item_id LIMIT ?2`)
      .bind(afterOwnerId, limit)
      .all<{ owner_item_id: string; owner_board_id: string | null }>();
    return res.results.map((r) => ({ ownerItemId: r.owner_item_id, ownerBoardId: r.owner_board_id }));
  }
}
