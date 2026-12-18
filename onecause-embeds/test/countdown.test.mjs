import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { countdownState, EVENT_START, EVENT_END } from '../public/countdown.js';

test('before the event it counts days, hours and minutes, rounding down', () => {
  const now = EVENT_START - (2 * 24 * 3600 + 3 * 3600 + 4 * 60 + 59) * 1000;
  assert.deepEqual(countdownState(now), { phase: 'before', days: 2, hours: 3, minutes: 4 });
});

test('the event starts at 5:30 PM Pacific on March 26, 2027', () => {
  assert.equal(new Date(EVENT_START).toISOString(), '2027-03-27T00:30:00.000Z');
  assert.equal(new Date(EVENT_END).toISOString(), '2027-03-27T04:00:00.000Z');
});

test('live from the start to the end, inclusive, then after', () => {
  assert.equal(countdownState(EVENT_START - 1).phase, 'before');
  assert.equal(countdownState(EVENT_START).phase, 'live');
  assert.equal(countdownState(EVENT_END).phase, 'live');
  assert.equal(countdownState(EVENT_END + 1).phase, 'after');
});

test('countdown.html has every element countdown.js writes to', async () => {
  const html = await readFile(new URL('../public/countdown.html', import.meta.url), 'utf8');
  for (const id of ['before', 'live', 'after', 'days', 'days-label', 'hours', 'hours-label', 'minutes', 'minutes-label']) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
});

test('tabs.html finds its image', async () => {
  const html = await readFile(new URL('../public/tabs.html', import.meta.url), 'utf8');
  assert.match(html, /src="paddles\.png"/);
  await readFile(new URL('../public/paddles.png', import.meta.url));
});

test('both pages load the GA4 tag and analytics.js', async () => {
  const { MEASUREMENT_ID } = await import('../public/analytics.js');
  for (const page of ['countdown.html', 'tabs.html']) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), 'utf8');
    assert.ok(html.includes(`googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}`), page);
    assert.ok(html.includes('src="analytics.js"'), page);
  }
});
