// Wrong sign-in code guesses per address. Kept apart from magic_link_tokens, whose rows are purged
// once expired (15 minutes in) — that would reset a 24-hour count. Slots are reserved by
// MagicLinkTokenStore.takeCodeAttempt, in the same transaction that counts the try.
export interface CodeFailureStore {
  // Gives a reserved slot back (the guess turned out right).
  releaseFailure(id: number): Promise<void>;
  // Wrong guesses across every address since the cutoff (the global alert in verifyCode).
  countSince(sinceISO: string): Promise<number>;
}

export class D1CodeFailureStore implements CodeFailureStore {
  constructor(private db: D1Database) {}

  async releaseFailure(id: number): Promise<void> {
    await this.db.prepare('DELETE FROM code_failures WHERE id = ?1').bind(id).run();
  }

  // idx_code_failures_failed_at (migrations/0007) covers this.
  async countSince(sinceISO: string): Promise<number> {
    const row = await this.db.prepare('SELECT COUNT(*) AS n FROM code_failures WHERE failed_at >= ?1').bind(sinceISO).first<{ n: number }>();
    return row?.n ?? 0;
  }
}
