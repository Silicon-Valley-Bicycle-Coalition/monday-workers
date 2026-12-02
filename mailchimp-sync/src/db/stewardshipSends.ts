// The never-twice ledger for stewardship emails: one row per (item, stage, cycle). The claim is
// the lock. Each step is a single statement, so two overlapping runs cannot both claim a send
// (D1 is strongly consistent). The daily run claims before sending, marks the row sent after the
// provider accepts, and marks it written once the Monday write-back is confirmed. A row left
// `pending` (a crash between claim and send) is never re-claimed automatically, because the email
// may have gone out; `stuckSends` surfaces it for a person to look at.

import type { StageKey } from '../stewardship/emails';

export type SendState = 'pending' | 'sent' | 'failed' | 'written';

export interface SendKey {
  itemId: string;
  stage: StageKey;
  cycleKey: string;
}

export interface SendRow extends SendKey {
  state: SendState;
  attempts: number;
  error: string | null;
  createdAt: string;
  sentAt: string | null;
  writtenAt: string | null;
  // The copy's version as sent (StewardshipCopy.version); null on rows from before it was kept.
  copyVersion: string | null;
  // The provider's id for the message and the keyed fingerprint of the address it went to
  // (stewardship/addressHash.ts); null on rows from before they were kept. What a bounce event
  // is matched by (stewardship/bounces.ts).
  messageId: string | null;
  addressHash: string | null;
}

/** A failed send is retried until it has been attempted this many times. */
export const MAX_SEND_ATTEMPTS = 3;
const STUCK_AFTER = '-1 hour';

interface RawRow {
  item_id: string; stage: StageKey; cycle_key: string; state: SendState; attempts: number;
  error: string | null; created_at: string; sent_at: string | null; written_at: string | null;
  copy_version: string | null; message_id: string | null; address_hash: string | null;
}

const toRow = (r: RawRow): SendRow => ({
  itemId: r.item_id, stage: r.stage, cycleKey: r.cycle_key, state: r.state, attempts: r.attempts,
  error: r.error, createdAt: r.created_at, sentAt: r.sent_at, writtenAt: r.written_at,
  copyVersion: r.copy_version, messageId: r.message_id ?? null, addressHash: r.address_hash ?? null,
});

/** 'claimed' when this caller may send; 'exists' when the key is taken (or out of attempts). */
export async function claimSend(db: D1Database, key: SendKey, nowISO: string): Promise<'claimed' | 'exists'> {
  const insert = await db
    .prepare(`INSERT INTO stewardship_sends (item_id, stage, cycle_key, state, attempts, created_at)
              VALUES (?1, ?2, ?3, 'pending', 1, ?4) ON CONFLICT (item_id, stage, cycle_key) DO NOTHING`)
    .bind(key.itemId, key.stage, key.cycleKey, nowISO)
    .run();
  if ((insert.meta.changes ?? 0) > 0) return 'claimed';

  const retry = await db
    .prepare(`UPDATE stewardship_sends SET state = 'pending', attempts = attempts + 1, created_at = ?4
              WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'failed' AND attempts < ?5`)
    .bind(key.itemId, key.stage, key.cycleKey, nowISO, MAX_SEND_ATTEMPTS)
    .run();
  return (retry.meta.changes ?? 0) > 0 ? 'claimed' : 'exists';
}

/**
 * The provider accepted the email, rendered from `copyVersion`. Only a pending row moves to sent.
 * `delivery` is what a later bounce event is matched by.
 */
export async function markSent(
  db: D1Database, key: SendKey, nowISO: string, copyVersion: string,
  delivery?: { messageId: string | null; addressHash: string },
): Promise<void> {
  await db
    .prepare(`UPDATE stewardship_sends SET state = 'sent', sent_at = ?4, copy_version = ?5, error = NULL, message_id = ?6, address_hash = ?7
              WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'pending'`)
    .bind(key.itemId, key.stage, key.cycleKey, nowISO, copyVersion, delivery?.messageId ?? null, delivery?.addressHash ?? null)
    .run();
}

/** The send the provider gave this message id, if any. */
export async function findSendByMessageId(db: D1Database, messageId: string): Promise<SendRow | null> {
  const row = await db.prepare(`SELECT * FROM stewardship_sends WHERE message_id = ?1 LIMIT 1`).bind(messageId).first<RawRow>();
  return row === null ? null : toRow(row);
}

/**
 * The latest accepted send to this address fingerprint, sent no more than `withinDays` before
 * `beforeISO` (an hour's slack after it, for clocks). For a bounce event whose message id matches
 * no row.
 */
export async function findRecentSendByAddressHash(db: D1Database, addressHash: string, beforeISO: string, withinDays: number): Promise<SendRow | null> {
  const row = await db
    .prepare(`SELECT * FROM stewardship_sends
              WHERE address_hash = ?1 AND state IN ('sent', 'written')
                AND sent_at >= strftime('%Y-%m-%dT%H:%M:%fZ', ?2, ?3) AND sent_at <= strftime('%Y-%m-%dT%H:%M:%fZ', ?2, '+1 hour')
              ORDER BY sent_at DESC LIMIT 1`)
    .bind(addressHash, beforeISO, `-${withinDays} days`)
    .first<RawRow>();
  return row === null ? null : toRow(row);
}

/** The person renewed: every renewal reminder and lapsed email they were sent and not yet credited is marked. */
export async function markRenewed(db: D1Database, itemId: string, nowISO: string): Promise<number> {
  const result = await db
    .prepare(`UPDATE stewardship_sends SET renewed_at = ?2
              WHERE item_id = ?1 AND stage IN ('renewal3Weeks', 'renewal1Week', 'renewalDayOf', 'lapsed')
                AND state IN ('sent', 'written') AND renewed_at IS NULL`)
    .bind(itemId, nowISO)
    .run();
  return result.meta.changes ?? 0;
}

/**
 * The send threw. Only a pending row moves to failed. `error` is the provider's code, then its
 * message; the caller scrubs addresses from it first (run.ts), since none may be stored here.
 */
export async function markFailed(db: D1Database, key: SendKey, error: string): Promise<number | null> {
  const row = await db
    .prepare(`UPDATE stewardship_sends SET state = 'failed', error = ?4
              WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'pending'
              RETURNING attempts`)
    .bind(key.itemId, key.stage, key.cycleKey, error)
    .first<{ attempts: number }>();
  return row?.attempts ?? null;
}

/**
 * The send was refused for good (the address is on Cloudflare's suppression list after a hard
 * bounce or a complaint): failed, with no attempts left, so it is never tried again.
 */
export async function markUndeliverable(db: D1Database, key: SendKey, error: string): Promise<void> {
  await db
    .prepare(`UPDATE stewardship_sends SET state = 'failed', error = ?4, attempts = MAX(attempts, ?5)
              WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'pending'`)
    .bind(key.itemId, key.stage, key.cycleKey, error, MAX_SEND_ATTEMPTS)
    .run();
}

/** The Monday write-back is confirmed. Only a sent row moves to written. */
export async function markWritten(db: D1Database, key: SendKey, nowISO: string): Promise<void> {
  await db
    .prepare(`UPDATE stewardship_sends SET state = 'written', written_at = ?4
              WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'sent'`)
    .bind(key.itemId, key.stage, key.cycleKey, nowISO)
    .run();
}

/** Drop a claim taken this run when the send was classified `stop`; deletes only a pending row. */
export async function releaseClaim(db: D1Database, key: SendKey): Promise<void> {
  await db
    .prepare(`DELETE FROM stewardship_sends WHERE item_id = ?1 AND stage = ?2 AND cycle_key = ?3 AND state = 'pending'`)
    .bind(key.itemId, key.stage, key.cycleKey)
    .run();
}

/** Sent emails whose Monday write-back is still owed, oldest first, leaving out `skipStages`. */
export async function unwrittenSends(db: D1Database, limit: number, skipStages: readonly string[] = []): Promise<SendRow[]> {
  const skip = skipStages.length === 0 ? '' : ` AND stage NOT IN (${skipStages.map((_, i) => `?${i + 2}`).join(', ')})`;
  const { results } = await db
    .prepare(`SELECT * FROM stewardship_sends WHERE state = 'sent'${skip} ORDER BY sent_at, item_id LIMIT ?1`)
    .bind(limit, ...skipStages)
    .all<RawRow>();
  return results.map(toRow);
}

/**
 * Every welcome 1 (`welcomeDayAfter`) row, whatever its state: the run reads when each was claimed
 * to find the welcomes that went late. `createdAt` is the latest claim (claimSend rewrites it on a
 * retry).
 */
export async function welcomeClaims(db: D1Database): Promise<{ itemId: string; cycleKey: string; createdAt: string }[]> {
  const { results } = await db
    .prepare(`SELECT item_id, cycle_key, created_at FROM stewardship_sends WHERE stage = 'welcomeDayAfter'`)
    .all<Pick<RawRow, 'item_id' | 'cycle_key' | 'created_at'>>();
  return results.map((r) => ({ itemId: r.item_id, cycleKey: r.cycle_key, createdAt: r.created_at }));
}

/** Claims left pending for over an hour: a run died between claim and outcome. */
export async function stuckSends(db: D1Database): Promise<SendRow[]> {
  const { results } = await db
    .prepare(`SELECT * FROM stewardship_sends
              WHERE state = 'pending' AND created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?1)
              ORDER BY created_at, item_id`)
    .bind(STUCK_AFTER)
    .all<RawRow>();
  return results.map(toRow);
}
