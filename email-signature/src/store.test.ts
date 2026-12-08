import { describe, expect, it } from 'vitest';
import { createD1 } from '../test/d1';
import defaultTemplate from '../config/template.default.json';
import { TemplateStore, changedOn, revisionOf } from './store';
import { displaySize, lookupIn, templateImageProblems } from './images';

const tpl = (over: Record<string, unknown> = {}) => ({ ...structuredClone(defaultTemplate), ...over });

describe('seed', () => {
  it('version 1 deep-equals config/template.default.json', async () => {
    const store = new TemplateStore(createD1());
    const cur = await store.current();
    expect(cur.version).toBe(1);
    expect(cur.template).toEqual(defaultTemplate);
    expect(cur.publishedAt).toBe('2026-12-08T00:00:00Z');
    expect((await store.history())[0]).toEqual({ version: 1, publishedAt: '2026-12-08T00:00:00Z', publishedBy: 'seed', restoredFrom: null });
  });

  it('seeds the two hosted images, and the default template points at them at their display size', async () => {
    const store = new TemplateStore(createD1());
    const images = await store.images();
    expect(images.map((i) => [i.kind, i.contentType, i.width, i.height]).sort()).toEqual([
      ['banner', 'image/png', 812, 533],
      ['logo', 'image/png', 316, 138],
    ]);
    expect(templateImageProblems(defaultTemplate, lookupIn(images))).toEqual([]);
    expect(displaySize(812, 533)).toEqual({ width: 300, height: 197 });
    expect(displaySize(316, 138)).toEqual({ width: 158, height: 69 });
  });
});

describe('imageProblems', () => {
  it('refuses a url that is not an uploaded image, or a size that is not its display size', async () => {
    const images = await new TemplateStore(createD1()).images();
    const stray = tpl({ logo: { ...defaultTemplate.logo, url: 'https://evil.example/x.png' } });
    expect(templateImageProblems(stray, lookupIn(images))).toEqual(['"template.logo.url" must be an uploaded image']);
    const sized = tpl({ campaign: { ...defaultTemplate.campaign, bannerWidth: 400 } });
    expect(templateImageProblems(sized, lookupIn(images))).toEqual(['"template.campaign" size must be 300 \u00d7 197, the image\'s display size']);
    const swapped = tpl({ logo: { ...defaultTemplate.logo, url: defaultTemplate.campaign.bannerUrl } });
    expect(templateImageProblems(swapped, lookupIn(images))[0]).toContain('template.logo.url');
  });

  it('does not throw on a malformed template', async () => {
    const images = await new TemplateStore(createD1()).images();
    expect(() => templateImageProblems(null, lookupIn(images))).not.toThrow();
    expect(() => templateImageProblems({ logo: 5, campaign: 'x' }, lookupIn(images))).not.toThrow();
  });
});

describe('publish', () => {
  it('appends v2 and clears the draft', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl({ orgName: 'Changed' }), { baseVersion: 1, revision: 0, by: 'a@x.org', at: '2026-12-09T10:00:00Z' });
    expect(await store.draft()).not.toBeNull();
    const r = await store.publish(tpl({ orgName: 'Changed' }), { baseVersion: 1, by: 'a@x.org', at: '2026-12-09T11:00:00Z' });
    expect(r).toEqual({ ok: true, version: 2 });
    expect(await store.draft()).toBeNull();
    const cur = await store.current();
    expect(cur.version).toBe(2);
    expect((cur.template as { orgName: string }).orgName).toBe('Changed');
    expect((await store.history()).map((h) => h.version)).toEqual([2, 1]);
    expect((await store.history())[0]).toMatchObject({ publishedBy: 'a@x.org', restoredFrom: null });
  });

  it('refuses a stale baseVersion with the current version, and writes nothing', async () => {
    const store = new TemplateStore(createD1());
    await store.publish(tpl({ orgName: 'Two' }), { baseVersion: 1, by: 'a', at: '2026-12-09T11:00:00Z' });
    await store.saveDraft(tpl({ orgName: 'Draft' }), { baseVersion: 2, revision: 0, by: 'b', at: '2026-12-09T11:30:00Z' });
    const r = await store.publish(tpl({ orgName: 'Late' }), { baseVersion: 1, by: 'b', at: '2026-12-09T12:00:00Z' });
    expect(r).toEqual({ ok: false, conflict: { version: 2 } });
    expect((await store.history()).length).toBe(2);
    expect((await store.current()).template).toMatchObject({ orgName: 'Two' });
    expect(await store.draft()).not.toBeNull(); // not cleared by a failed publish
  });

  it('restoring v1 creates v3 with restoredFrom 1', async () => {
    const store = new TemplateStore(createD1());
    await store.publish(tpl({ orgName: 'Two' }), { baseVersion: 1, by: 'a', at: '2026-12-09T11:00:00Z' });
    const v1 = await store.version(1);
    expect(v1?.template).toEqual(defaultTemplate);
    const r = await store.publish(v1!.template, { baseVersion: 2, by: 'a', at: '2026-12-09T12:00:00Z', restoredFrom: 1 });
    expect(r).toEqual({ ok: true, version: 3 });
    expect((await store.current()).template).toEqual(defaultTemplate);
    expect((await store.history())[0]).toMatchObject({ version: 3, restoredFrom: 1 });
  });

  it('version(n) is null for a version that does not exist', async () => {
    expect(await new TemplateStore(createD1()).version(99)).toBeNull();
  });
});

describe('draft', () => {
  const by = 'a@x.org';
  it('saves, bumps the revision, and returns it with the base version', async () => {
    const store = new TemplateStore(createD1());
    expect(await store.draft()).toBeNull();
    expect(await store.saveDraft(tpl({ orgName: 'A' }), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' })).toEqual({ ok: true, revision: 1 });
    expect(await store.saveDraft(tpl({ orgName: 'B' }), { baseVersion: 1, revision: 1, by, at: '2026-12-09T10:05:00Z' })).toEqual({ ok: true, revision: 2 });
    expect(await store.draft()).toEqual({ template: tpl({ orgName: 'B' }), baseVersion: 1, revision: 2, updatedAt: '2026-12-09T10:05:00Z' });
  });

  it('refuses a stale revision with the time of the save it lost to, keeping the first save', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl({ orgName: 'First' }), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' });
    const lost = await store.saveDraft(tpl({ orgName: 'Second' }), { baseVersion: 1, revision: 0, by: 'b@x.org', at: '2026-12-09T10:01:00Z' });
    expect(lost).toEqual({ ok: false, conflict: { updatedAt: '2026-12-09T10:00:00Z' } });
    expect((await store.draft())?.template).toMatchObject({ orgName: 'First' });
    await store.saveDraft(tpl({ orgName: 'Third' }), { baseVersion: 1, revision: 1, by, at: '2026-12-09T10:02:00Z' });
    expect(await store.saveDraft(tpl({ orgName: 'Stale' }), { baseVersion: 1, revision: 1, by, at: '2026-12-09T10:03:00Z' })).toMatchObject({ ok: false });
  });

  it('a draft loaded before a publish cannot be saved over the cleared draft', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl(), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' });
    await store.publish(tpl(), { baseVersion: 1, by, at: '2026-12-09T10:01:00Z' });
    expect(await store.saveDraft(tpl(), { baseVersion: 1, revision: 1, by, at: '2026-12-09T10:02:00Z' })).toMatchObject({ ok: false });
  });
});

describe('publishDraft', () => {
  const by = 'a@x.org';
  it('publishes the draft at the revision named and clears it', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl({ orgName: 'Drafted' }), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' });
    expect(await store.publishDraft({ baseVersion: 1, revision: 1, by: 'p@x.org', at: '2026-12-09T11:00:00Z' })).toEqual({ ok: true, version: 2 });
    expect(await store.draft()).toBeNull();
    const cur = await store.current();
    expect((cur.template as { orgName: string }).orgName).toBe('Drafted');
    expect((await store.history())[0]).toMatchObject({ version: 2, publishedBy: 'p@x.org', restoredFrom: null });
  });

  it('inserts nothing and deletes nothing when the draft moved to another revision', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl({ orgName: 'A' }), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' });
    await store.saveDraft(tpl({ orgName: 'B' }), { baseVersion: 1, revision: 1, by, at: '2026-12-09T10:05:00Z' });
    const r = await store.publishDraft({ baseVersion: 1, revision: 1, by, at: '2026-12-09T11:00:00Z' });
    expect(r).toEqual({ ok: false, draftConflict: { updatedAt: '2026-12-09T10:05:00Z' } });
    expect((await store.current()).version).toBe(1);
    expect(await store.draft()).toMatchObject({ revision: 2, template: { orgName: 'B' } });
  });

  it('refuses when there is no draft at all', async () => {
    const store = new TemplateStore(createD1());
    expect(await store.publishDraft({ baseVersion: 1, revision: 1, by, at: '2026-12-09T11:00:00Z' })).toMatchObject({ ok: false });
    expect((await store.current()).version).toBe(1);
  });

  it('a racing publish of the same base still loses on the version key', async () => {
    const store = new TemplateStore(createD1());
    await store.saveDraft(tpl(), { baseVersion: 1, revision: 0, by, at: '2026-12-09T10:00:00Z' });
    await store.publish(tpl({ orgName: 'Other' }), { baseVersion: 1, by: 'b', at: '2026-12-09T10:30:00Z' });
    expect(await store.publishDraft({ baseVersion: 1, revision: 1, by, at: '2026-12-09T11:00:00Z' })).toEqual({ ok: false, conflict: { version: 2 } });
  });
});

describe('saveDraft against a newer version', () => {
  it('refuses a stale baseVersion, writing nothing, and accepts the current one', async () => {
    const store = new TemplateStore(createD1());
    await store.publish(tpl({ orgName: 'Two' }), { baseVersion: 1, by: 'b', at: '2026-12-09T11:00:00Z' });
    expect(await store.saveDraft(tpl(), { baseVersion: 1, revision: 0, by: 'a', at: '2026-12-09T11:05:00Z' })).toEqual({
      ok: false,
      staleBase: { version: 2, publishedAt: '2026-12-09T11:00:00Z' },
    });
    expect(await store.draft()).toBeNull();
    expect(await store.saveDraft(tpl(), { baseVersion: 2, revision: 0, by: 'a', at: '2026-12-09T11:06:00Z' })).toEqual({ ok: true, revision: 1 });
    await store.publish(tpl({ orgName: 'Three' }), { baseVersion: 2, by: 'b', at: '2026-12-09T11:07:00Z' });
    expect(await store.saveDraft(tpl(), { baseVersion: 2, revision: 1, by: 'a', at: '2026-12-09T11:08:00Z' })).toMatchObject({ ok: false, staleBase: { version: 3 } });
  });
});

describe('revisionOf and changedOn', () => {
  const cur = (endsOn: string | null) => ({
    version: 2,
    publishedAt: '2026-12-09T20:00:00Z',
    template: tpl({ campaign: { ...defaultTemplate.campaign, endsOn } }),
  });
  it('revisionOf is the version, with -ended once endsOn has passed', () => {
    expect(revisionOf(cur(null), '2027-06-01')).toBe('2');
    expect(revisionOf(cur('2026-12-31'), '2026-12-31')).toBe('2');
    expect(revisionOf(cur('2026-12-31'), '2027-01-01')).toBe('2-ended');
    expect(revisionOf({ ...cur(null), template: tpl({ campaign: null }) }, '2027-01-01')).toBe('2');
  });
  it('a disabled campaign with a past endsOn is not ended: plain revision and the publish date', () => {
    const off = { ...cur('2026-12-05'), template: tpl({ campaign: { ...defaultTemplate.campaign, enabled: false, endsOn: '2026-12-05' } }) };
    expect(revisionOf(off, '2027-01-01')).toBe('2');
    expect(changedOn(off, '2027-01-01')).toBe('2026-12-09');
  });
  it('changedOn is the publish date (Pacific), or the day after endsOn once ended', () => {
    expect(changedOn(cur('2026-12-31'), '2026-12-31')).toBe('2026-12-09');
    expect(changedOn(cur(null), '2027-06-01')).toBe('2026-12-09');
    expect(changedOn(cur('2026-12-31'), '2027-01-01')).toBe('2027-01-01');
    expect(changedOn(cur('2026-12-31'), '2027-03-01')).toBe('2027-01-01');
  });
  it('a publish after the campaign ended is the change, not the day after endsOn', () => {
    expect(changedOn({ ...cur('2026-12-05'), publishedAt: '2026-12-09T20:00:00Z' }, '2026-12-10')).toBe('2026-12-09');
  });
});
