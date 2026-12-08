import { pacificDate } from '../public/signature.mjs';

// The template's versions (append-only), the one shared draft and the images a template may use.
// Plain SQL over the D1 binding; the migration is migrations/0001_template.sql.

export type Template = { campaign?: { endsOn?: string | null } | null } & Record<string, unknown>;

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

export type SaveResult = { ok: true; revision: number } | { ok: false; conflict: { updatedAt: string } };
export type PublishResult = { ok: true; version: number } | { ok: false; conflict: { version: number } };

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
    const write =
      o.revision === 0
        ? this.db
            .prepare('INSERT INTO template_draft (id, template, base_version, revision, updated_by, updated_at) VALUES (1, ?, ?, 1, ?, ?) ON CONFLICT(id) DO NOTHING')
            .bind(json, o.baseVersion, o.by, o.at)
        : this.db
            .prepare('UPDATE template_draft SET template = ?, base_version = ?, revision = revision + 1, updated_by = ?, updated_at = ? WHERE id = 1 AND revision = ?')
            .bind(json, o.baseVersion, o.by, o.at, o.revision);
    const { meta } = await write.run();
    if (meta.changes === 1) return { ok: true, revision: o.revision + 1 };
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

  async images(): Promise<ImageRow[]> {
    const { results } = await this.db
      .prepare('SELECT key, url, kind, content_type AS contentType, width, height FROM images ORDER BY uploaded_at DESC, key')
      .all<ImageRow>();
    return results;
  }
}

// The size an image shows at: half its pixels (a 2x image), at most 300 wide, aspect kept.
export function displaySize(width: number, height: number): { width: number; height: number } {
  const w = Math.round(Math.min(width / 2, 300));
  return { width: w, height: Math.round((height * w) / width) };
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

// An image is allowed only if it is one of the uploaded ones (of the right kind), shown at its
// display size. Tolerates a malformed template: validateTemplate reports that.
export function imageProblems(template: unknown, images: ImageRow[]): string[] {
  const problems: string[] = [];
  const t = (template && typeof template === 'object' ? template : {}) as Record<string, any>;
  const check = (url: unknown, kind: ImageRow['kind'], urlPath: string, w: unknown, h: unknown, sizeMessage: (s: { width: number; height: number }) => string) => {
    if (typeof url !== 'string' || url === '') return; // required-ness is validateTemplate's
    const row = images.find((i) => i.url === url);
    if (!row || row.kind !== kind) {
      problems.push(`"template.${urlPath}" must be one of the uploaded images`);
      return;
    }
    const want = displaySize(row.width, row.height);
    if (w !== want.width || h !== want.height) problems.push(sizeMessage(want));
  };
  const logo = t.logo && typeof t.logo === 'object' ? t.logo : {};
  check(logo.url, 'logo', 'logo.url', logo.width, logo.height, (s) => `"template.logo.width" and "height" must be the image's display size, ${s.width} x ${s.height}`);
  const c = t.campaign && typeof t.campaign === 'object' ? t.campaign : {};
  check(c.bannerUrl, 'banner', 'campaign.bannerUrl', c.bannerWidth, c.bannerHeight, (s) => `"template.campaign.bannerWidth" and "bannerHeight" must be the image's display size, ${s.width} x ${s.height}`);
  return problems;
}

const hasEnded = (t: Template, today: string): boolean => {
  const endsOn = t.campaign?.endsOn;
  return typeof endsOn === 'string' && today > endsOn;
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
