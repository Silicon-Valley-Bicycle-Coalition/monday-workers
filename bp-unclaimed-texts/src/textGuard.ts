// Per-guest send guard, in D1 (migrations/0001_create_texts.sql). The bike status on the board is
// the staff-facing record, but anyone holding WEBHOOK_SECRET could fire the webhook again before
// the status write lands, or staff could set it back by mistake. A guest is texted at most once:
// unlike bp-feedback-notify's guard there is no cooldown.
//
// A claim is taken before the send and kept on success. A failed send releases its own claim, so a
// retry from the board still reaches that guest. If the isolate dies mid-send the claim stays:
// that errs toward not texting twice.

/** Atomically claims `checkInId`. True when it was never claimed; false when it already was. */
export async function claimText(db: D1Database, checkInId: number, eventId: number, nowMs: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO texts (checkin_id, event_id, claimed_at) VALUES (?1, ?2, ?3)
       ON CONFLICT (checkin_id) DO NOTHING
       RETURNING checkin_id`,
    )
    .bind(checkInId, eventId, nowMs)
    .first();
  return row !== null;
}

/** Drops the claim taken at `claimedAt` after a failed send. A newer claim is left alone. */
export async function releaseText(db: D1Database, checkInId: number, claimedAt: number): Promise<void> {
  await db.prepare('DELETE FROM texts WHERE checkin_id = ?1 AND claimed_at = ?2').bind(checkInId, claimedAt).run();
}
