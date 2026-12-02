import type { OrgGrant } from '../orgs/grants';

// 'full': a sign-in. 'email': opened by an email's unsubscribe link, and good for that person's
// email settings only (src/emailSettings/). Routes read sessions through routes.ts getSessionInfo,
// which answers null for an 'email' one, so a route is closed to it unless it asks otherwise.
export type SessionScope = 'full' | 'email';

export interface NewSession {
  sessionHash: string;
  donorItemIds: string[];
  expiresAt: string;
  emailHash: string | null;
  orgGrants: OrgGrant[];
  // Default 'full'.
  scope?: SessionScope;
  // The slug of the email an 'email' session's link came in; null otherwise.
  linkStage?: string | null;
}

export interface SessionInfo {
  donorItemIds: string[];
  emailHash: string | null;
  orgGrants: OrgGrant[];
  scope: SessionScope;
  linkStage: string | null;
}

export interface SessionStore {
  createSession(params: NewSession): Promise<void>;
  getSession(sessionHash: string, nowISO: string): Promise<SessionInfo | null>;
  deleteSession(sessionHash: string): Promise<void>;
}

export class D1SessionStore implements SessionStore {
  constructor(private db: D1Database) {}

  async createSession(params: NewSession): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO sessions (session_hash, donor_item_ids, expires_at, email_hash, org_grants, scope, link_stage)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`
      )
      .bind(params.sessionHash, JSON.stringify(params.donorItemIds), params.expiresAt, params.emailHash, JSON.stringify(params.orgGrants), params.scope ?? 'full', params.linkStage ?? null)
      .run();
  }

  async getSession(sessionHash: string, nowISO: string): Promise<SessionInfo | null> {
    const row = await this.db
      .prepare(`SELECT donor_item_ids, email_hash, org_grants, scope, link_stage FROM sessions WHERE session_hash = ?1 AND expires_at > ?2`)
      .bind(sessionHash, nowISO)
      .first<{ donor_item_ids: string; email_hash: string | null; org_grants: string | null; scope: string; link_stage: string | null }>();
    return row === null
      ? null
      : { donorItemIds: JSON.parse(row.donor_item_ids) as string[], emailHash: row.email_hash ?? null,
          orgGrants: row.org_grants === null ? [] : (JSON.parse(row.org_grants) as OrgGrant[]),
          // Anything but 'full' is the narrow scope, so a value this code doesn't know opens nothing more.
          scope: row.scope === 'full' ? 'full' : 'email',
          linkStage: row.link_stage ?? null,
        };
  }

  async deleteSession(sessionHash: string): Promise<void> {
    await this.db.prepare(`DELETE FROM sessions WHERE session_hash = ?1`).bind(sessionHash).run();
  }
}
