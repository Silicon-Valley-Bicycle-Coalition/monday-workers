import { describe, expect, it } from 'vitest';
import { renderStewardshipEmail } from './copy';
import type { EmailValues, StageKey } from './emails';

const STAGES: { stage: StageKey; subject: string; campaign: string }[] = [
  { stage: 'welcomeDayAfter', subject: 'You’re Making a Difference—Welcome to SVBC!', campaign: 'new-member-welcome-1' },
  { stage: 'welcome3Weeks', subject: 'Together, We’re Building a Community', campaign: 'new-member-welcome-2' },
  { stage: 'renewal3Weeks', subject: 'Your Continued Support Makes Safer Streets Possible', campaign: 'membership-renewal-3wk' },
  { stage: 'renewal1Week', subject: 'Renew Your Support. Move Our Mission Forward.', campaign: 'membership-renewal-1wk' },
  { stage: 'renewalDayOf', subject: 'Today, Your Support Moves Us Forward', campaign: 'membership-renewal-dayof' },
  { stage: 'lapsed', subject: 'We Miss You on the Road—Renew Your Support of SVBC', campaign: 'membership-lapsed' },
];

const UNSUBSCRIBE = 'https://email.bikesiliconvalley.org/stewardship/unsubscribe?t=abc123';
const values: EmailValues = {
  firstName: 'Jordan',
  lastGiftAmount: '$50.00',
  memberUntil: 'Aug 12, 2026',
  unsubscribeUrl: UNSUBSCRIBE,
};
const count = (text: string, part: string) => text.split(part).length - 1;

describe.each(STAGES)('$stage', ({ stage, subject, campaign }) => {
  const email = renderStewardshipEmail(stage, values);

  it('has the agreed subject', () => {
    expect(email.subject).toBe(subject);
  });

  it('greets "Dear" by first name, or "Friend" when blank', () => {
    expect(email.html).toContain('Dear Jordan,');
    expect(email.text).toContain('Dear Jordan,');
    const blank = renderStewardshipEmail(stage, { ...values, firstName: '' });
    expect(blank.html).toContain('Dear Friend,');
    expect(blank.text).toContain('Dear Friend,');
  });

  it('links SVBC’s social accounts in the footer: icons in HTML, names in text', () => {
    for (const href of [
      'https://www.facebook.com/BikeSiliconValley',
      'https://www.instagram.com/bikesiliconvalley/',
      'https://www.linkedin.com/company/silicon-valley-bicycle-coalition/',
      'https://www.youtube.com/channel/UCp3awtOgzavPIVLWfjKGA9Q',
      'https://www.tiktok.com/@bikesiliconvalley',
      'https://www.eventbrite.com/o/silicon-valley-bicycle-coalition-21763925459?aff=membership',
    ]) {
      expect(email.html).toContain(`href="${href}"`);
      expect(email.text).toContain(`(${href})`);
    }
    for (const name of ['Facebook', 'Instagram', 'LinkedIn', 'YouTube', 'TikTok', 'Eventbrite']) {
      expect(email.html).toMatch(new RegExp(`<img src="https://images\\.bikesiliconvalley\\.org/email/social-${name.toLowerCase()}-[0-9a-f]{16}\\.png" width="32" height="32" alt="${name}"`));
      expect(email.text).toContain(`${name} (https://`);
    }
  });

  it('names SVBC as a 501(c)(3) with its EIN in the footer', () => {
    expect(email.html).toContain('A 501(c)(3) nonprofit organization · <span style="white-space:nowrap;">EIN 77-0338658</span>');
    expect(email.text).toContain('A 501(c)(3) nonprofit organization · EIN 77-0338658');
  });

  it('has one plain unsubscribe link to the given URL and no Monday leftovers', () => {
    expect(count(email.html, '>Unsubscribe from member emails</a>')).toBe(1);
    expect(email.html).toContain(`<a href="${UNSUBSCRIBE}" style="color:#666666;">Unsubscribe from member emails</a>`);
    expect(email.html).not.toContain('{pulse.');
    expect(email.html).not.toContain('data-unsubscribe');
    expect(email.text).toContain(UNSUBSCRIBE);
  });

  it('tags every bikesiliconvalley.org link with its own campaign', () => {
    const links = [...email.html.matchAll(/href="(https:\/\/bikesiliconvalley\.org[^"]*)"/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.endsWith(`utm_campaign=${campaign}`)).toBe(true);
    }
  });

  it('escapes HTML in the first name', () => {
    const hostile = renderStewardshipEmail(stage, { ...values, firstName: '<b>&' });
    expect(hostile.html).toContain('Dear &lt;b&gt;&amp;,');
    expect(hostile.html).not.toContain('<b>&');
    expect(hostile.text).toContain('Dear <b>&,');
  });

  it('is a single-line English document that fits phones', () => {
    expect(email.html).not.toContain('\n');
    expect(email.html.startsWith('<!doctype html><html lang="en"><head>')).toBe(true);
    expect(email.html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(email.html).toContain(`<title>${subject}</title>`);
    expect(email.html).toContain('@media (prefers-color-scheme: dark)');
    expect(email.html).toContain('@media (max-width: 480px)');
    expect(email.html.endsWith('</body></html>')).toBe(true);
  });

  it('has one h1 (the band headline) and an h2 for each shaded box', () => {
    expect(count(email.html, '<h1 ')).toBe(1);
    expect(count(email.html, '<h2 ')).toBe(count(email.html, 'class="em-panel'));
    expect(count(email.html, '<h2 ')).toBeGreaterThan(0);
  });

  it('has a hidden inbox preview line that stays out of the plain text', () => {
    const preview = email.html.match(/<body[^>]*><div style="display:none;[^"]*">([^<&]+)&zwnj;/)?.[1] ?? '';
    expect(preview.length).toBeGreaterThan(20);
    expect(email.text.startsWith(preview)).toBe(false);
    expect(email.text).not.toMatch(/zwnj|\u200c/);
  });

  it('keeps the ZIP and EIN from breaking across lines', () => {
    expect(email.html).toContain('<span style="white-space:nowrap;">CA 95113</span>');
    expect(email.text).toContain('San Jose, CA 95113');
  });
});

describe('merge values', () => {
  it('puts the last gift in the welcome-day-after email, as given', () => {
    const email = renderStewardshipEmail('welcomeDayAfter', values);
    expect(email.html).toContain('$50.00');
    expect(email.html).not.toContain('$$');
    expect(email.text).toContain('$50.00');
  });

  it.each(['renewal3Weeks', 'renewal1Week', 'renewalDayOf'] as const)('puts Member Until in %s', (stage) => {
    const email = renderStewardshipEmail(stage, values);
    expect(email.html).toContain('Aug 12, 2026');
    expect(email.text).toContain('Aug 12, 2026');
  });

  it('names the end date and last gift in the lapsed email, in the body and the preheader', () => {
    const email = renderStewardshipEmail('lapsed', { ...values, memberUntil: 'Dec 1, 2026' });
    expect(email.html).toContain('ended on <strong>Dec 1, 2026</strong>');
    expect(email.html).toContain('Your last gift of <strong>$50.00</strong>');
    expect(email.html).toContain('Your SVBC membership ended on Dec 1, 2026. Renew today to keep safer streets moving forward.');
    expect(email.html).toContain('Already renewed?');
    expect(email.html).toContain('utm_campaign=membership-lapsed');
    expect(email.html).not.toContain('utm_campaign=membership-renewal');
  });

  it('escapes a < in the first name of the lapsed email', () => {
    const email = renderStewardshipEmail('lapsed', { ...values, firstName: 'A<b>' });
    expect(email.html).toContain('Dear A&lt;b&gt;,');
    expect(email.html).not.toContain('A<b>');
  });

  it('escapes the unsubscribe URL attribute', () => {
    const email = renderStewardshipEmail('renewalDayOf', { ...values, unsubscribeUrl: 'https://x.test/u?a=1&b="2"' });
    expect(email.html).toContain('href="https://x.test/u?a=1&amp;b=&quot;2&quot;"');
    expect(email.text).toContain('https://x.test/u?a=1&b="2"');
  });
});

describe('text part', () => {
  it('is plain text with link targets and no markup or entities', () => {
    const email = renderStewardshipEmail('welcome3Weeks', values);
    expect(email.text).not.toMatch(/<[a-z/]/i);
    expect(email.text).not.toContain('&amp;');
    expect(email.text).toContain('Development & Engagement Team');
    expect(email.text).toContain('John F. Kennedy\n\nJoin and Support');
    expect(email.text).toContain('https://bikesiliconvalley.org/learn-ride?utm_source=');
  });
});
