import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  SAMPLE_DETAILS,
  draftProblems,
  formFromTemplate,
  historyRows,
  problemText,
  templateFromForm,
  templateFileName,
} from '../public/admin/admin-logic.mjs';
import * as renderer from '../public/signature.mjs';

const ADMIN = new URL('../public/admin/', import.meta.url);
const template = JSON.parse(readFileSync(new URL('../config/template.default.json', import.meta.url), 'utf8'));

// The two seeded images, as GET /api/admin/images returns them.
const LOGO = 'https://images.bikesiliconvalley.org/email/signature-logo-28ad5fb8d8d72247.png';
const BANNER = 'https://images.bikesiliconvalley.org/email/signature-donate-eoy-2026-4b569359358487ba.png';
const UPLOADED = 'https://images.bikesiliconvalley.org/email/signature-banner-0123456789abcdef.png';
const images = [
  { url: UPLOADED, kind: 'banner', width: 1200, height: 400, display: { width: 300, height: 100 } },
  { url: LOGO, kind: 'logo', width: 316, height: 138, display: { width: 158, height: 69 } },
  { url: BANNER, kind: 'banner', width: 812, height: 533, display: { width: 300, height: 197 } },
];
const TODAY = '2026-12-08';

test('the default template survives the form and back', () => {
  assert.deepEqual(templateFromForm(formFromTemplate(template), images), template);
});

test('form values round-trip through a template', () => {
  const values = formFromTemplate(template);
  const edited = {
    ...values,
    campaignUrl: 'https://bikesiliconvalley.org/spring',
    bannerUrl: UPLOADED,
    bannerAlt: 'Spring ride',
    cta: 'Ride with us this spring',
    endsOn: '2027-04-30',
  };
  const back = formFromTemplate(templateFromForm(edited, images));
  assert.deepEqual(back, { ...edited, bannerWidth: 300, bannerHeight: 100 });
});

test('picking the seeded banner sets its display size, 300 × 197', () => {
  const values = { ...formFromTemplate(template), bannerUrl: BANNER, bannerWidth: 1, bannerHeight: 1 };
  const t = templateFromForm(values, images);
  assert.equal(t.campaign.bannerWidth, 300);
  assert.equal(t.campaign.bannerHeight, 197);
});

test('picking an uploaded banner takes that image\'s display size', () => {
  const t = templateFromForm({ ...formFromTemplate(template), bannerUrl: UPLOADED }, images);
  assert.deepEqual([t.campaign.bannerWidth, t.campaign.bannerHeight], [300, 100]);
});

test('an image the list lacks keeps the size it had', () => {
  const t = templateFromForm({ ...formFromTemplate(template), bannerUrl: 'https://images.bikesiliconvalley.org/email/x.png' }, []);
  assert.deepEqual([t.campaign.bannerWidth, t.campaign.bannerHeight], [300, 197]);
  assert.deepEqual([t.logo.width, t.logo.height], [158, 69]);
});

test('the form always has three social rows, and empty rows are dropped', () => {
  const values = formFromTemplate(template);
  assert.equal(values.socials.length, 3);
  assert.deepEqual(values.socials[1], { label: '', url: '' });
  const t = templateFromForm({ ...values, socials: [{ label: '', url: '' }, { label: ' Bluesky ', url: 'https://bsky.app/x' }, { label: ' ', url: '' }] }, images);
  assert.deepEqual(t.socials, [{ label: 'Bluesky', url: 'https://bsky.app/x' }]);
});

test('a half-filled social row is kept for the problems list to flag', () => {
  const t = templateFromForm({ ...formFromTemplate(template), socials: [{ label: 'Bluesky', url: '' }, { label: '', url: '' }, { label: '', url: '' }] }, images);
  assert.deepEqual(t.socials, [{ label: 'Bluesky', url: '' }]);
  assert.ok(renderer.validateTemplate(t).some((p) => p.includes('socials[0].url')));
});

test('text is trimmed and a blank end date is null', () => {
  const t = templateFromForm({ ...formFromTemplate(template), orgName: '  SVBC  ', endsOn: '' }, images);
  assert.equal(t.orgName, 'SVBC');
  assert.equal(t.campaign.endsOn, null);
});

test('a switched-off campaign with nothing filled in is no campaign', () => {
  const blank = { ...formFromTemplate({ ...template, campaign: null }) };
  assert.equal(blank.campaignEnabled, false);
  assert.equal(templateFromForm(blank, images).campaign, null);
  const off = templateFromForm({ ...formFromTemplate(template), campaignEnabled: false }, images);
  assert.equal(off.campaign.enabled, false);
  assert.equal(off.campaign.url, template.campaign.url);
});

test('history rows: Pacific time, who published, and a restore note', () => {
  const rows = historyRows([
    { version: 3, publishedAt: '2026-12-09T21:05:00Z', publishedBy: 'admin@bikesiliconvalley.org', restoredFrom: 1 },
    { version: 1, publishedAt: '2026-12-08T00:00:00Z', publishedBy: 'seed', restoredFrom: null },
  ]);
  assert.deepEqual(rows.map((r) => r.version), [3, 1]);
  assert.match(rows[0].when, /^Dec 9, 2026, 1:05\sPM$/u);
  assert.match(rows[1].when, /^Dec 7, 2026, 4:00\sPM$/u);
  assert.equal(rows[0].by, 'admin@bikesiliconvalley.org');
  assert.equal(rows[0].note, 'Restored from version 1');
  assert.equal(rows[1].note, '');
});

test('the sample details render with the default template', () => {
  assert.deepEqual(renderer.validateDetails(SAMPLE_DETAILS), []);
  const { full, reply } = renderer.renderSignatures(SAMPLE_DETAILS, template, { today: TODAY });
  assert.match(full, /signature-donate-eoy/);
  assert.match(reply, /Silicon Valley Bicycle Coalition/);
});

test('draft problems: none for the default, and they cover validation, images and Gmail\'s limit', () => {
  assert.deepEqual(draftProblems(template, images, TODAY, renderer), []);
  assert.ok(draftProblems({ ...template, orgName: '' }, images, TODAY, renderer).some((p) => p.includes('orgName')));
  const notUploaded = { ...template, logo: { ...template.logo, url: 'https://images.bikesiliconvalley.org/email/other.png' } };
  assert.deepEqual(draftProblems(notUploaded, images, TODAY, renderer), ['"template.logo.url" must be an uploaded image']);
  const wrongSize = { ...template, campaign: { ...template.campaign, bannerWidth: 200 } };
  assert.deepEqual(draftProblems(wrongSize, images, TODAY, renderer), ['"template.campaign" size must be 300 × 197, the image\'s display size']);
  const huge = { ...template, campaign: { ...template.campaign, cta: 'x'.repeat(9000) } };
  assert.ok(draftProblems(huge, images, TODAY, renderer).some((p) => /Gmail allows/.test(p)));
});

test('problems read as form labels, not JSON paths', () => {
  assert.equal(problemText('"template.campaign.url" is required'), 'Campaign link is required');
  assert.equal(problemText('"template.socials[1].url" must be an https URL'), 'Social link 2 URL must be an https URL');
  assert.equal(problemText('The full signature is 10200 characters; Gmail allows 10000'), 'The full signature is 10200 characters; Gmail allows 10000');
});

test('the download is named for its version', () => {
  assert.equal(templateFileName(4), 'signature-template-v4.json');
});

test('every module the admin page imports resolves under /admin/', () => {
  const modules = readdirSync(ADMIN).filter((f) => f.endsWith('.mjs'));
  assert.ok(modules.includes('admin.mjs') && modules.includes('admin-logic.mjs'));
  for (const file of modules) {
    const text = readFileSync(new URL(file, ADMIN), 'utf8');
    const specs = [...text.matchAll(/^\s*(?:import|export)\b[^'"]*from\s*['"]([^'"]+)['"]/gm), ...text.matchAll(/\bimport\(\s*['"]([^'"]+)/g)].map((m) => m[1]);
    for (const spec of specs) {
      assert.ok(!/^[a-z]+:/i.test(spec), `${file} imports ${spec}`);
      assert.ok(new URL(spec, `https://signature.example/admin/${file}`).pathname.startsWith('/admin/'), `${file} imports ${spec}`);
    }
  }
  const html = readFileSync(new URL('index.html', ADMIN), 'utf8');
  assert.match(html, /<script type="module" src="admin\.mjs"><\/script>/);
  assert.match(readFileSync(new URL('admin.mjs', ADMIN), 'utf8'), /from '\.\/signature\.mjs'/);
});
