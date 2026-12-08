import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { campaignActive, fitsGmail, LIMITS, pacificDate, readTemplate, renderPreview, renderSignatures, validateDetails, validateTemplate } from './build-email-signature.mjs';

const EXAMPLE_DIR = new URL('../docs/email-branding/signature/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('example.json', EXAMPLE_DIR), 'utf8'));
// The default template (the CLI's, and version 1 of the published one). Only the committed example
// and the file's own validity depend on it, so editing its campaign doesn't break the other tests.
const template = readTemplate();
// A fixed template for everything else.
const TEMPLATE = {
  orgName: 'Silicon Valley Bicycle Coalition',
  website: { label: 'bikesiliconvalley.org', url: 'https://bikesiliconvalley.org' },
  socials: [{ label: 'Instagram @bikesiliconvalley', url: 'https://www.instagram.com/bikesiliconvalley' }],
  logo: { url: 'https://images.bikesiliconvalley.org/email/signature-logo-28ad5fb8d8d72247.png', width: 158, height: 69, alt: 'Silicon Valley Bicycle Coalition' },
  campaign: {
    enabled: true,
    url: 'https://bikesiliconvalley.org/yearend',
    bannerUrl: 'https://images.bikesiliconvalley.org/email/signature-donate-eoy-2026-4b569359358487ba.png',
    bannerWidth: 300,
    bannerHeight: 197,
    bannerAlt: "Donate today: support SVBC's end-of-year campaign",
    cta: 'Donate to help us reach our end-of-year goals!',
    endsOn: null,
  },
};
const TODAY = '2026-12-08';
const ORG_NAME = TEMPLATE.orgName;
const without = (t, patch) => ({ ...t, campaign: { ...t.campaign, ...patch } });
const read = (name) => readFileSync(new URL(name, EXAMPLE_DIR), 'utf8');
const minimal = { name: 'Sam Rider', title: 'Volunteer', email: 'sam@bikesiliconvalley.org', phone: '408 555 0100' };
const messages = (problems) => problems.map((p) => p.message);

test('the committed example signatures are up to date', () => {
  const signatures = renderSignatures(example, template, { today: TODAY });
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
  assert.ok(template.logo.url.endsWith(`-${hash}.png`), `${template.logo.url} should end in -${hash}.png`);
});

test('the full signature has the org name in text, a tap-to-call link and alt text on every image', () => {
  const { full } = renderSignatures(example, TEMPLATE, { today: TODAY });
  assert.ok(full.includes(`<br>${ORG_NAME}<br>`));
  assert.ok(full.includes('href="tel:+14082877259,200"'));
  assert.ok(full.includes('408-287-7259 ext.&nbsp;200'));
  assert.ok(full.includes('>Instagram @bikesiliconvalley</a>'));
  for (const img of full.match(/<img [^>]*>/g)) assert.match(img, / alt="[^"]+"/);
  assert.ok(full.includes('width="300" height="197"'));
});

test('the reply signature has no images and no campaign', () => {
  const { reply } = renderSignatures(example, TEMPLATE, { today: TODAY });
  assert.ok(!reply.includes('<img'));
  assert.ok(!reply.includes(TEMPLATE.campaign.url));
  assert.ok(reply.includes(ORG_NAME));
});

test('optional parts are left out when not given', () => {
  const { full, reply } = renderSignatures(minimal, TEMPLATE, { today: TODAY });
  assert.ok(!full.includes('Schedule a meeting'));
  assert.ok(!full.includes('ext.'));
  assert.ok(full.includes('href="tel:+14085550100"'));
  assert.ok(!reply.includes('('), 'no pronouns');
});

test('with no campaign running there is no banner', () => {
  for (const details of [minimal, example]) {
    const { full } = renderSignatures(details, { ...TEMPLATE, campaign: null }, { today: TODAY });
    assert.equal(full.match(/<img /g).length, 1, 'logo only, no banner');
    assert.ok(!full.includes(TEMPLATE.campaign.cta));
  }
});

test('a meeting link is added when given', () => {
  const { full } = renderSignatures({ ...minimal, meetingUrl: 'https://cal.example/sam' }, { ...TEMPLATE, campaign: null });
  assert.ok(full.includes('href="https://cal.example/sam"'));
});

test('text is escaped', () => {
  const { full } = renderSignatures({ ...minimal, name: 'Sam <b>& Co</b>' }, { ...TEMPLATE, campaign: null });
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
  assert.throws(() => renderSignatures({ ...minimal, name: '' }, TEMPLATE), /"name" is required/);
});

test('a campaign in the details file is refused: it comes from the template', () => {
  assert.deepEqual(validateDetails({ ...minimal, campaign: {} }), [
    { field: 'campaign', message: '"campaign" comes from the published template (or --template <file> for the CLI); remove it from the details file' },
  ]);
});

test('details have length limits', () => {
  assert.deepEqual(LIMITS, { name: 60, pronouns: 20, title: 100, email: 100, meetingUrl: 300 });
  assert.deepEqual(validateDetails({ ...minimal, title: 'x'.repeat(101) }), [{ field: 'title', message: '"title" must be at most 100 characters' }]);
  assert.deepEqual(validateDetails({ ...minimal, title: 'x'.repeat(100) }), []);
});

test('the org lines come from the template', () => {
  const t = { ...TEMPLATE, orgName: 'Test Org', logo: { ...TEMPLATE.logo, alt: 'Test Org' } };
  for (const html of Object.values(renderSignatures(minimal, t, { today: TODAY }))) {
    assert.ok(html.includes('Test Org'));
    assert.ok(!html.includes('Silicon Valley Bicycle Coalition'));
  }
});

test('with no socials only the website link shows', () => {
  const { full } = renderSignatures(minimal, { ...TEMPLATE, socials: [] }, { today: TODAY });
  assert.ok(full.includes('>bikesiliconvalley.org</a>'));
  assert.ok(!full.includes('Instagram'));
});

test('a campaign is active until its end date, inclusive, and only while enabled', () => {
  assert.equal(campaignActive(without(TEMPLATE, { endsOn: TODAY }), TODAY), true);
  assert.equal(campaignActive(without(TEMPLATE, { endsOn: '2026-12-07' }), TODAY), false);
  assert.equal(campaignActive(without(TEMPLATE, { endsOn: null }), TODAY), true);
  assert.equal(campaignActive(without(TEMPLATE, { enabled: false }), TODAY), false);
  assert.equal(campaignActive({ ...TEMPLATE, campaign: null }, TODAY), false);
});

test('the banner is left out once the campaign has ended', () => {
  const ended = without(TEMPLATE, { endsOn: '2026-12-31' });
  assert.ok(!renderSignatures(minimal, ended, { today: '2099-01-01' }).full.includes(TEMPLATE.campaign.bannerUrl));
  assert.ok(renderSignatures(minimal, ended, { today: '2026-12-31' }).full.includes(TEMPLATE.campaign.bannerUrl));
});

test('pacificDate is the date in Pacific time', () => {
  assert.equal(pacificDate(new Date('2026-12-09T07:30:00Z')), '2026-12-08');
  assert.equal(pacificDate(new Date('2026-12-09T08:30:00Z')), '2026-12-09');
});

test('the default template is valid, and the longest details fit Gmail', () => {
  assert.deepEqual(validateTemplate(template), []);
  assert.deepEqual(validateTemplate(TEMPLATE), []);
  assert.deepEqual(validateTemplate({ ...TEMPLATE, campaign: null }), []);
  assert.deepEqual(fitsGmail(template, TODAY), []);
});

test('a template needs https links, alt text, a pixel size and at most 3 socials', () => {
  const social = { label: 'x', url: 'https://example.org/x' };
  const bad = { ...TEMPLATE, socials: [social, social, social, social], logo: { ...TEMPLATE.logo, url: 'http://x', alt: '' } };
  assert.deepEqual(validateTemplate(bad), [
    '"template.socials" allows at most 3 links',
    '"template.logo.alt" is required',
    '"template.logo.url" must be an https URL',
  ]);
  assert.deepEqual(validateTemplate(without(TEMPLATE, { bannerUrl: 'http://x', bannerAlt: '', bannerWidth: 1000, endsOn: 'soon' })), [
    '"template.campaign.bannerAlt" is required',
    '"template.campaign.bannerUrl" must be an https URL',
    '"template.campaign.bannerWidth" must be a whole number of pixels, 50 to 600',
    '"template.campaign.endsOn" must be a date like 2026-12-31, or null',
  ]);
  assert.throws(() => renderSignatures(minimal, bad), /"template.logo.alt" is required/);
});

test('an impossible endsOn date is a message, not an exception', () => {
  for (const endsOn of ['2026-13-45', '2026-02-30']) {
    assert.deepEqual(validateTemplate(without(TEMPLATE, { endsOn })), ['"template.campaign.endsOn" must be a date like 2026-12-31, or null']);
  }
  assert.deepEqual(validateTemplate(without(TEMPLATE, { endsOn: '2028-02-29' })), []);
});

test('a template that overflows Gmail at the longest details is reported, and refused at render', () => {
  const huge = { ...TEMPLATE, orgName: 'O'.repeat(12000) };
  assert.equal(fitsGmail(huge, TODAY).length, 2);
  assert.match(fitsGmail(huge, TODAY)[0], /^The full signature is \d+ characters; Gmail allows 10000$/);
  assert.throws(() => renderSignatures(minimal, huge, { today: TODAY }), /Gmail allows 10000/);
});

test('--template reads a template file', () => {
  const file = join(tmpdir(), `template-${process.pid}.json`);
  writeFileSync(file, JSON.stringify({ ...TEMPLATE, orgName: 'From File' }));
  assert.equal(readTemplate(file).orgName, 'From File');
  assert.equal(readTemplate().orgName, template.orgName);
});
