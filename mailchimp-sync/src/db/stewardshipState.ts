// The stewardship run's cursor: the last SVBC-time day (YYYY-MM-DD) that finished cleanly.
// Stored as one row in stewardship_state; only runStewardship advances it.

const KEY = 'last_good_day';
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The stored day, or null when there is no row or the value isn't a YYYY-MM-DD date. */
export async function readLastGoodDay(db: D1Database): Promise<string | null> {
  const value = await db
    .prepare('SELECT value FROM stewardship_state WHERE key = ?1')
    .bind(KEY)
    .first<string>('value');
  return value !== null && DAY.test(value) ? value : null;
}

/** Upsert the day; never moves the stored value backwards (ISO dates compare as strings). */
export async function advanceLastGoodDay(db: D1Database, day: string, nowISO: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO stewardship_state (key, value, updated_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
       WHERE excluded.value > stewardship_state.value`,
    )
    .bind(KEY, day, nowISO)
    .run();
}
