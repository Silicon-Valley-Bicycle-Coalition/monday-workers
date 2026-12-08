import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOGO_URL, ORG_NAME, readCampaign, renderPreview, renderSignatures, validateCampaign, validateDetails } from './build-email-signature.mjs';

const EXAMPLE_DIR = new URL('../docs/email-branding/signature/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('example.json', EXAMPLE_DIR), 'utf8'));
// The live campaign (campaign.json): an object, or null when none is running. Only the committed
// example and the file's own validity depend on it, so ending a campaign doesn't break these tests.
const campaign = readCampaign();
// A fixed campaign for the banner tests.
const BANNER = {
  url: 'https://bikesiliconvalley.org/yearend',
  bannerUrl: 'https://images.bikesiliconvalley.org/email/signature-donate-eoy-2026-4b569359358487ba.png',
  bannerWidth: 200,
  bannerHeight: 131,
  bannerAlt: "Donate today: support SVBC's end-of-year campaign",
  cta: 'Donate to help us reach our end-of-year goals!',
};
const read = (name) => readFileSync(new URL(name, EXAMPLE_DIR), 'utf8');
const minimal = { name: 'Sam Rider', title: 'Volunteer', email: 'sam@bikesiliconvalley.org', phone: '408 555 0100' };
const messages = (problems) => problems.map((p) => p.message);

test('the committed example signatures are up to date', () => {
  const signatures = renderSignatures(example, campaign);
  assert.equal(read('full.html'), `${signatures.full}\n`);
  assert.equal(read('reply.html'), `${signatures.reply}\n`);
  assert.equal(read('preview.html'), renderPreview(signatures));
});

test('the renderer the page loads has no Node imports', () => {
  const src = readFileSync(new URL('../email-signature/public/signature.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from ['"]node:/);
});

test('the hosted logo name carries the hash of the committed logo', () => {
  const logo = readFileSync(new URL('../docs/design-system/assets/Logos/svbc-logo-signature.png', import.meta.url));
  const hash = createHash('sha256').update(logo).digest('hex').slice(0, 16);
  assert.ok(LOGO_URL.endsWith(`-${hash}.png`), `${LOGO_URL} should end in -${hash}.png`);
});

test('the full signature has the org name in text, a tap-to-call link and alt text on every image', () => {
  const { full } = renderSignatures(example, BANNER);
  assert.ok(full.includes(`<br>${ORG_NAME}<br>`));
  assert.ok(full.includes('href="tel:+14082877259,200"'));
  assert.ok(full.includes('408-287-7259 ext.&nbsp;200'));
  assert.ok(full.includes('>Instagram @bikesiliconvalley</a>'));
  for (const img of full.match(/<img [^>]*>/g)) assert.match(img, / alt="[^"]+"/);
  assert.ok(full.includes('width="200" height="131"'));
});

test('the reply signature has no images and no campaign', () => {
  const { reply } = renderSignatures(example, BANNER);
  assert.ok(!reply.includes('<img'));
  assert.ok(!reply.includes(BANNER.url));
  assert.ok(reply.includes(ORG_NAME));
});

test('optional parts are left out when not given', () => {
  const { full, reply } = renderSignatures(minimal, BANNER);
  assert.ok(!full.includes('Schedule a meeting'));
  assert.ok(!full.includes('ext.'));
  assert.ok(full.includes('href="tel:+14085550100"'));
  assert.ok(!reply.includes('('), 'no pronouns');
});

test('with no campaign running there is no banner', () => {
  for (const details of [minimal, example]) {
    const { full } = renderSignatures(details, null);
    assert.equal(full.match(/<img /g).length, 1, 'logo only, no banner');
    assert.ok(!full.includes(BANNER.cta));
  }
});

test('a meeting link is added when given', () => {
  const { full } = renderSignatures({ ...minimal, meetingUrl: 'https://cal.example/sam' }, null);
  assert.ok(full.includes('href="https://cal.example/sam"'));
});

test('text is escaped', () => {
  const { full } = renderSignatures({ ...minimal, name: 'Sam <b>& Co</b>' }, null);
  assert.ok(full.includes('Sam &lt;b&gt;&amp; Co&lt;/b&gt;'));
});

test('invalid details are refused with every problem named, by field', () => {
  assert.deepEqual(validateDetails(example), []);
  const problems = validateDetails({ ...minimal, title: '', email: 'nope', phone: '123', ext: 'x1', meetingUrl: 'http://cal.example' });
  assert.deepEqual(problems, [
    { field: 'title', message: '"title" is required' },
    { field: 'email', message: '"email" is not an email address' },
    { field: 'phone', message: '"phone" needs 10 digits (a US number)' },
    { field: 'ext', message: '"ext" must be digits' },
    { field: 'meetingUrl', message: '"meetingUrl" must be an https URL' },
  ]);
  assert.throws(() => renderSignatures({ ...minimal, name: '' }, null), /"name" is required/);
});

test('a campaign in the details file is refused: it comes from campaign.json', () => {
  assert.deepEqual(validateDetails({ ...minimal, campaign: {} }), [
    { field: 'campaign', message: '"campaign" now comes from email-signature/public/campaign.json; remove it from the details file' },
  ]);
});

test('the committed campaign is valid, and none is valid too', () => {
  assert.deepEqual(validateCampaign(campaign), []);
  assert.deepEqual(validateCampaign(BANNER), []);
  assert.deepEqual(validateCampaign(null), []);
});

test('a campaign needs https links, alt text and a pixel size', () => {
  const bad = { ...BANNER, url: 'http://bikesiliconvalley.org/yearend', bannerUrl: 'http://x', bannerAlt: '', bannerWidth: 1000 };
  assert.deepEqual(validateCampaign(bad), [
    '"campaign.bannerAlt" is required',
    '"campaign.url" must be an https URL',
    '"campaign.bannerUrl" must be an https URL',
    '"campaign.bannerWidth" must be a whole number of pixels, 50 to 600',
  ]);
  assert.throws(() => renderSignatures(minimal, bad), /"campaign.bannerAlt" is required/);
  assert.deepEqual(messages(validateDetails(minimal)), []);
});
