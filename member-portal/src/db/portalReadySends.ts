// One row per person the "Your Portal is ready" run has emailed or tried to (migration 0012).
// The row is the dedupe: a person with any row is never emailed again by the run.
export type PortalReadySendStatus = 'sending' | 'sent' | 'skipped';

export interface PortalReadySendStore {
  // Every person item id with a row, any status: the run's pre-check.
  listPersonItemIds(): Promise<Set<string>>;
  // Inserts a 'sending' row; false when the person already has one (another run got there).
  claim(personItemId: string, nowISO: string): Promise<boolean>;
  // Deletes a 'sending' row, only when the send itself failed, so tomorrow's run tries again.
  release(personItemId: string): Promise<void>;
  markSent(personItemId: string, nowISO: string): Promise<void>;
  // A row that is never sent: no usable address, or the person opted out of email.
  markSkipped(personItemId: string, nowISO: string): Promise<void>;
  getStatus(personItemId: string): Promise<PortalReadySendStatus | null>;
}

export class D1PortalReadySendStore implements PortalReadySendStore {
  constructor(private db: D1Database) {}

  async listPersonItemIds(): Promise<Set<string>> {
    const result = await this.db.prepare(`SELECT person_item_id FROM portal_ready_sends`).all<{ person_item_id: string }>();
    return new Set(result.results.map((row) => row.person_item_id));
  }

  async claim(personItemId: string, nowISO: string): Promise<boolean> {
    const result = await this.db
      .prepare(`INSERT OR IGNORE INTO portal_ready_sends (person_item_id, status, created_at) VALUES (?1, 'sending', ?2)`)
      .bind(personItemId, nowISO)
      .run();
    return result.meta.changes > 0;
  }

  async release(personItemId: string): Promise<void> {
    await this.db.prepare(`DELETE FROM portal_ready_sends WHERE person_item_id = ?1 AND status = 'sending'`).bind(personItemId).run();
  }

  async markSent(personItemId: string, nowISO: string): Promise<void> {
    await this.db
      .prepare(`UPDATE portal_ready_sends SET status = 'sent', sent_at = ?2 WHERE person_item_id = ?1`)
      .bind(personItemId, nowISO)
      .run();
  }

  async markSkipped(personItemId: string, nowISO: string): Promise<void> {
    await this.db
      .prepare(`UPDATE portal_ready_sends SET status = 'skipped', sent_at = ?2 WHERE person_item_id = ?1`)
      .bind(personItemId, nowISO)
      .run();
  }

  async getStatus(personItemId: string): Promise<PortalReadySendStatus | null> {
    const row = await this.db
      .prepare(`SELECT status FROM portal_ready_sends WHERE person_item_id = ?1`)
      .bind(personItemId)
      .first<{ status: PortalReadySendStatus }>();
    return row?.status ?? null;
  }
}
