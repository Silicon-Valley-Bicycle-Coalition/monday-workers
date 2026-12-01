import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OUTPUT_DIR, renderPreview, SAMPLE_VALUES, STEWARDSHIP_STAGES } from './build-stewardship-emails.mjs';

const SEQUENCES = ['Welcome: day after', 'Welcome: 3 weeks', 'Renewal: 3 weeks before', 'Renewal: 1 week before', 'Renewal: day of', 'Lapsed: 1 week after'];
const count = (text, part) => text.split(part).length - 1;

test('covers the six emails, in order', () => {
  assert.deepEqual(STEWARDSHIP_STAGES.map((stage) => stage.sequence), SEQUENCES);
});

for (const stage of STEWARDSHIP_STAGES) {
  test(`${stage.sequence}: the committed preview is up to date`, () => {
    assert.equal(readFileSync(new URL(`${stage.slug}.html`, OUTPUT_DIR), 'utf8'), renderPreview(stage));
  });

  test(`${stage.sequence}: the preview has the sample values and one unsubscribe link`, () => {
    const html = renderPreview(stage);
    assert.ok(html.includes('Dear Jordan,'));
    assert.equal(count(html, '>Unsubscribe from member emails</a>'), 1);
    assert.ok(html.includes(`href="${SAMPLE_VALUES.unsubscribeUrl}"`));
    assert.ok(!html.includes('{pulse.'));
  });

  test(`${stage.sequence}: every site link carries the email's own campaign`, () => {
    const links = [...renderPreview(stage).matchAll(/href="(https:\/\/bikesiliconvalley\.org[^"]*)"/g)].map((match) => match[1]);
    assert.ok(links.length > 0);
    for (const link of links) {
      assert.ok(link.endsWith(`?utm_source=membership&amp;utm_medium=email&amp;utm_campaign=${stage.campaign}`), link);
    }
  });
}

test('the lapsed preview names a Member Until in the past; the others one ahead', () => {
  for (const stage of STEWARDSHIP_STAGES) {
    const html = renderPreview(stage);
    if (stage.key === 'lapsed') {
      assert.ok(html.includes('ended on <strong>Nov 20, 2026</strong>'));
      assert.ok(!html.includes('Jan 15, 2027'));
    } else {
      assert.ok(!html.includes('Nov 20, 2026'));
    }
  }
});

test('every image has alt text', () => {
  for (const stage of STEWARDSHIP_STAGES) {
    const images = renderPreview(stage).match(/<img [^>]*>/g);
    assert.equal(images.length, 8); // logo, photo, six social icons
    for (const image of images) assert.match(image, / alt="[^"]+"/);
  }
});
