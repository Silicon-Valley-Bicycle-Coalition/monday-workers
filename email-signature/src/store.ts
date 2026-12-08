import { pacificDate } from '../public/signature.mjs';

// The template's versions (append-only), the one shared draft and the images a template may use.
// Plain SQL over the D1 binding; the migration is migrations/0001_template.sql.

export type Template = { campaign?: { enabled?: boolean; endsOn?: string | null } | null } & Record<string, unknown>;

export interface Current {
  version: number;
  template: Template;
  publishedAt: string;
}
export interface HistoryRow {
  version: number;
  publishedAt: string;
  publishedBy: string;
  restoredFrom: number | null;
}
export interface Draft {
  template: Template;
  baseVersion: number;
  revision: number;
  updatedAt: string;
}
export interface ImageRow {
  key: string;
  url: string;
  kind: 'banner' | 'logo';
  contentType: string;
  width: number;
  height: number;
}

// conflict: another admin saved first (revision). staleBase: a version was published since the
// caller loaded, so a draft on its base would be stuck.
export type SaveResult =
  | { ok: true; revision: number }
  | { ok: false; conflict: { updatedAt: string } }
  | { ok: false; staleBase: { version: number; publishedAt: string } };
export type PublishResult = { ok: true; version: number } | { ok: false; conflict: { version: number } };
// draftConflict: the draft is not at the revision the admin previewed (saved over, or gone).
export type PublishDraftResult = PublishResult | { ok: false; draftConflict: { updatedAt: string } };

export class TemplateStore {
  constructor(private db: D1Database) {}

  async current(): Promise<Current> {
    const row = await this.db
      .prepare('SELECT version, template, published_at AS publishedAt FROM template_versions ORDER BY version DESC LIMIT 1')
      .first<{ version: number; template: string; publishedAt: string }>();
    if (!row) throw new Error('template_versions is empty: the migration seeds version 1');
    return { version: row.version, template: JSON.parse(row.template), publishedAt: row.publishedAt };
  }

  async history(): Promise<HistoryRow[]> {
    const { results } = await this.db
      .prepare('SELECT version, published_at AS publishedAt, published_by AS publishedBy, restored_from AS restoredFrom FROM template_versions ORDER BY version DESC')
      .all<HistoryRow>();
    return results;
  }

  async version(n: number): Promise<(Current & { publishedBy: string; restoredFrom: number | null }) | null> {
    const row = await this.db
      .prepare('SELECT version, template, published_at AS publishedAt, published_by AS publishedBy, restored_from AS restoredFrom FROM template_versions WHERE version = ?')
      .bind(n)
      .first<{ version: number; template: string; publishedAt: string; publishedBy: string; restoredFrom: number | null }>();
    return row ? { ...row, template: JSON.parse(row.template) } : null;
  }

  async draft(): Promise<Draft | null> {
    const row = await this.db
      .prepare('SELECT template, base_version AS baseVersion, revision, updated_at AS updatedAt FROM template_draft WHERE id = 1')
      .first<{ template: string; baseVersion: number; revision: number; updatedAt: string }>();
    return row ? { ...row, template: JSON.parse(row.template) } : null;
  }

  // `revision` is the one the caller loaded (0 when there was no draft). The write is conditional on
  // it, so two admins saving from the same load cannot both win.
  async saveDraft(template: unknown, o: { baseVersion: number; revision: number; by: string; at: string }): Promise<SaveResult> {
    const json = JSON.stringify(template);
    // Both writes are conditional on baseVersion still being the newest version, in the same
    // statement, so a publish that lands between a read and the write cannot slip a stale draft in.
    const current = '(SELECT MAX(version) FROM template_versions) = ?';
    const write =
      o.revision === 0
        ? this.db
            .prepare(`INSERT INTO template_draft (id, template, base_version, revision, updated_by, updated_at) SELECT 1, ?, ?, 1, ?, ? WHERE ${current} ON CONFLICT(id) DO NOTHING`)
            .bind(json, o.baseVersion, o.by, o.at, o.baseVersion)
        : this.db
            .prepare(`UPDATE template_draft SET template = ?, base_version = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = 1 AND revision = ? AND ${current}`)
            .bind(json, o.baseVersion, o.by, o.at, o.revision, o.baseVersion);
    const { meta } = await write.run();
    if (meta.changes === 1) return { ok: true, revision: o.revision + 1 };
    const cur = await this.current();
    if (cur.version !== o.baseVersion) return { ok: false, staleBase: { version: cur.version, publishedAt: cur.publishedAt } };
    // The draft that won (or, if a publish cleared it, now).
    const winner = await this.draft();
    return { ok: false, conflict: { updatedAt: winner?.updatedAt ?? o.at } };
  }

  // Appends version baseVersion + 1 and clears the draft in one batch. The primary key makes two
  // racing publishes of the same base collide: the loser's batch rolls back whole.
  async publish(template: unknown, o: { baseVersion: number; by: string; at: string; restoredFrom?: number }): Promise<PublishResult> {
    const before = await this.current();
    if (before.version !== o.baseVersion) return { ok: false, conflict: { version: before.version } };
    const next = o.baseVersion + 1;
    try {
      await this.db.batch([
        this.db
          .prepare('INSERT INTO template_versions (version, template, published_by, published_at, restored_from) VALUES (?, ?, ?, ?, ?)')
          .bind(next, JSON.stringify(template), o.by, o.at, o.restoredFrom ?? null),
        this.db.prepare('DELETE FROM template_draft WHERE id = 1'),
      ]);
    } catch (err) {
      const now = await this.current();
      if (now.version !== o.baseVersion) return { ok: false, conflict: { version: now.version } };
      throw err;
    }
    return { ok: true, version: next };
  }

  // Publishes the draft as it stood at `revision`, the one the admin previewed. Both statements are
  // conditional on that revision in the same batch: a save that lands after the route read the draft
  // makes the INSERT select nothing and the DELETE match nothing, so it is neither published nor lost.
  async publishDraft(o: { baseVersion: number; revision: number; by: string; at: string }): Promise<PublishDraftResult> {
    const before = await this.current();
    if (before.version !== o.baseVersion) return { ok: false, conflict: { version: before.version } };
    const next = o.baseVersion + 1;
    let changes: number;
    try {
      const [insert] = await this.db.batch([
        this.db
          .prepare('INSERT INTO template_versions (version, template, published_by, published_at, restored_from) SELECT ?, template, ?, ?, NULL FROM template_draft WHERE id = 1 AND revision = ?')
          .bind(next, o.by, o.at, o.revision),
        this.db.prepare('DELETE FROM template_draft WHERE id = 1 AND revision = ?').bind(o.revision),
      ]);
      changes = insert!.meta.changes;
    } catch (err) {
      const now = await this.current();
      if (now.version !== o.baseVersion) return { ok: false, conflict: { version: now.version } };
      throw err;
    }
    if (changes === 0) {
      const d = await this.draft();
      return { ok: false, draftConflict: { updatedAt: d?.updatedAt ?? o.at } };
    }
    return { ok: true, version: next };
  }

  async images(): Promise<ImageRow[]> {
    const { results } = await this.db
      .prepare('SELECT key, url, kind, content_type AS contentType, width, height FROM images ORDER BY uploaded_at DESC, key')
      .all<ImageRow>();
    return results;
  }

  async image(url: string): Promise<ImageRow | null> {
    return this.db.prepare('SELECT key, url, kind, content_type AS contentType, width, height FROM images WHERE url = ?').bind(url).first<ImageRow>();
  }

  // Keyed by content hash, so a second add of the same key is the same image: left as it was.
  async addImage(row: ImageRow & { bytes: number; uploadedBy: string; uploadedAt: string }): Promise<void> {
    await this.db
      .prepare('INSERT INTO images (key, url, kind, content_type, width, height, bytes, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .bind(row.key, row.url, row.kind, row.contentType, row.width, row.height, row.bytes, row.uploadedBy, row.uploadedAt)
      .run();
  }
}

// Keeps only the keys a template defines, so a client can't park other data in the shared draft or
// have it served to staff. Values are left as sent: validateTemplate judges them.
export function pickTemplate(t: Record<string, unknown>): Record<string, unknown> {
  const pick = (v: unknown, keys: string[]): unknown => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(keys.filter((k) => k in v).map((k) => [k, (v as Record<string, unknown>)[k]]));
  };
  const out: Record<string, unknown> = {};
  if ('orgName' in t) out.orgName = t.orgName;
  if ('website' in t) out.website = pick(t.website, ['label', 'url']);
  if ('socials' in t) out.socials = Array.isArray(t.socials) ? t.socials.map((s) => pick(s, ['label', 'url'])) : t.socials;
  if ('logo' in t) out.logo = pick(t.logo, ['url', 'width', 'height', 'alt']);
  if ('campaign' in t) {
    out.campaign = pick(t.campaign, ['enabled', 'url', 'bannerUrl', 'bannerWidth', 'bannerHeight', 'bannerAlt', 'cta', 'endsOn']);
  }
  return out;
}

// A disabled campaign is not in the signature, so its endsOn passing changes nothing.
const hasEnded = (t: Template, today: string): boolean => {
  const endsOn = t.campaign?.endsOn;
  return t.campaign?.enabled === true && typeof endsOn === 'string' && today > endsOn;
};

// What the staff page compares to know its copy is stale: the version, plus "-ended" once the
// campaign's last day has passed (no new publish happens then, but the signature changes).
export function revisionOf(current: Pick<Current, 'version' | 'template'>, today: string): string {
  return hasEnded(current.template, today) ? `${current.version}-ended` : String(current.version);
}

// The date the signature last changed: the publish date (Pacific), or the day after the campaign's
// endsOn once it has ended, whichever is later.
export function changedOn(current: Current, today: string): string {
  const published = pacificDate(new Date(current.publishedAt));
  if (!hasEnded(current.template, today)) return published;
  const after = new Date(`${current.template.campaign!.endsOn}T00:00:00Z`);
  after.setUTCDate(after.getUTCDate() + 1);
  const dayAfter = after.toISOString().slice(0, 10);
  return dayAfter > published ? dayAfter : published;
}
