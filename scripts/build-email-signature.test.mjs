import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOGO_URL, ORG_NAME, renderPreview, renderSignatures, validateDetails } from './build-email-signature.mjs';

const EXAMPLE_DIR = new URL('../docs/email-branding/signature/', import.meta.url);
const example = JSON.parse(readFileSync(new URL('example.json', EXAMPLE_DIR), 'utf8'));
const read = (name) => readFileSync(new URL(name, EXAMPLE_DIR), 'utf8');
const minimal = { name: 'Sam Rider', title: 'Volunteer', email: 'sam@bikesiliconvalley.org', phone: '408 555 0100' };

test('the committed example signatures are up to date', () => {
  const signatures = renderSignatures(example);
  assert.equal(read('full.html'), `${signatures.full}\n`);
  assert.equal(read('reply.html'), `${signatures.reply}\n`);
  assert.equal(read('preview.html'), renderPreview(signatures));
});

test('the hosted logo name carries the hash of the committed logo', () => {
  const logo = readFileSync(new URL('../docs/design-system/assets/Logos/svbc-logo-signature.png', import.meta.url));
  const hash = createHash('sha256').update(logo).digest('hex').slice(0, 16);
  assert.ok(LOGO_URL.endsWith(`-${hash}.png`), `${LOGO_URL} should end in -${hash}.png`);
});

test('the full signature has the org name in text, a tap-to-call link and alt text on every image', () => {
  const { full } = renderSignatures(example);
  assert.ok(full.includes(`<br>${ORG_NAME}<br>`));
  assert.ok(full.includes('href="tel:+14082877259,200"'));
  assert.ok(full.includes('408-287-7259 ext.&nbsp;200'));
  assert.ok(full.includes('>Instagram @bikesiliconvalley</a>'));
  for (const img of full.match(/<img [^>]*>/g)) assert.match(img, / alt="[^"]+"/);
  assert.ok(full.includes('width="200" height="131"'));
});

test('the reply signature has no images and no campaign', () => {
  const { reply } = renderSignatures(example);
  assert.ok(!reply.includes('<img'));
  assert.ok(!reply.includes(example.campaign.url));
  assert.ok(reply.includes(ORG_NAME));
});

test('optional parts are left out when not given', () => {
  const { full, reply } = renderSignatures(minimal);
  assert.equal(full.match(/<img /g).length, 1, 'logo only, no banner');
  assert.ok(!full.includes('Schedule a meeting'));
  assert.ok(!full.includes('ext.'));
  assert.ok(full.includes('href="tel:+14085550100"'));
  assert.ok(!reply.includes('('), 'no pronouns');
});

test('a meeting link is added when given', () => {
  const { full } = renderSignatures({ ...minimal, meetingUrl: 'https://cal.example/sam' });
  assert.ok(full.includes('href="https://cal.example/sam"'));
});

test('text is escaped', () => {
  const { full } = renderSignatures({ ...minimal, name: 'Sam <b>& Co</b>' });
  assert.ok(full.includes('Sam &lt;b&gt;&amp; Co&lt;/b&gt;'));
});

test('invalid details are refused with every problem named', () => {
  assert.deepEqual(validateDetails(example), []);
  const problems = validateDetails({ ...minimal, title: '', email: 'nope', phone: '123', ext: 'x1', meetingUrl: 'http://cal.example' });
  assert.deepEqual(problems, [
    '"title" is required',
    '"email" is not an email address',
    '"phone" needs 10 digits (a US number)',
    '"ext" must be digits',
    '"meetingUrl" must be an https URL',
  ]);
  assert.throws(() => renderSignatures({ ...minimal, name: '' }), /"name" is required/);
});

test('a campaign needs https links, alt text and a pixel size', () => {
  const campaign = { ...example.campaign, url: 'http://bikesiliconvalley.org/yearend', bannerAlt: '', bannerWidth: 1000 };
  assert.deepEqual(validateDetails({ ...minimal, campaign }), [
    '"campaign.bannerAlt" is required',
    '"campaign.url" must be an https URL',
    '"campaign.bannerWidth" must be a whole number of pixels, 50 to 600',
  ]);
});
