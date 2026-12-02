import { describe, expect, it } from 'vitest';
import { parseStewardshipCopy, preheaderText, STEWARDSHIP_STAGES, type StewardshipCopySources } from './emails';
import { STEWARDSHIP_COPY } from './copy';

// The real files, as the Worker loads them: every check below starts from copy that parses.
const real = (): StewardshipCopySources => ({
  stages: Object.fromEntries(STEWARDSHIP_COPY.map((c) => [c.slug, c.source])),
  signature: 'With gratitude,\n\n**Felicia Ward**\\\nDevelopment Director\\\nSilicon Valley Bicycle Coalition\n',
});
const withBody = (slug: string, edit: (source: string) => string): StewardshipCopySources => {
  const s = real();
  s.stages[slug] = edit(s.stages[slug]!);
  return s;
};

describe('the copy files', () => {
  it('parse, one per email, in send order', () => {
    expect(STEWARDSHIP_COPY.map((c) => c.key)).toEqual(STEWARDSHIP_STAGES.map((s) => s.key));
  });

  it('name the values each email needs', () => {
    expect(Object.fromEntries(STEWARDSHIP_COPY.map((c) => [c.key, c.placeholders]))).toEqual({
      welcomeDayAfter: ['lastGiftAmount'],
      welcome3Weeks: [],
      renewal3Weeks: ['memberUntil'],
      renewal1Week: ['memberUntil'],
      renewalDayOf: ['memberUntil'],
      lapsed: ['lastGiftAmount', 'memberUntil'],
    });
  });

  it('give each email a version that changes with its words or the signature, and only then', () => {
    const before = parseStewardshipCopy(real());
    expect(new Set(before.map((c) => c.version)).size).toBe(6);
    const edited = parseStewardshipCopy(withBody('renewal-day-of', (s) => s.replace('Every gift moves us forward.', 'Every gift counts.')));
    expect(edited.map((c) => c.version === before.find((b) => b.key === c.key)!.version)).toEqual([true, true, true, true, false, true]);
    const signed = parseStewardshipCopy({ ...real(), signature: real().signature.replace('Felicia Ward', 'Someone Else') });
    expect(signed.every((c, i) => c.version !== before[i]!.version)).toBe(true);
  });
});

describe('parseStewardshipCopy refuses', () => {
  const cases: [string, StewardshipCopySources, RegExp][] = [
    ['an unknown placeholder', withBody('welcome-3-weeks', (s) => `${s}\nHi {{lastName}}\n`), /welcome-3-weeks\.md: unknown placeholder \{\{lastName\}\}/],
    ['a link with a query', withBody('welcome-3-weeks', (s) => `${s}\n[x](https://bikesiliconvalley.org/?a=1)\n`), /plain https:\/\/ address/],
    ['a non-https link', withBody('welcome-3-weeks', (s) => `${s}\n[x](http://bikesiliconvalley.org)\n`), /plain https:\/\/ address/],
    ['an unclosed panel', withBody('welcome-3-weeks', (s) => `${s}\n::: panel Oops\nText\n`), /not closed/],
    ['a stray :::', withBody('welcome-3-weeks', (s) => `${s}\n:::\n`), /closes nothing/],
    ['an unknown block', withBody('welcome-3-weeks', (s) => `${s}\n::: banner\n`), /unknown block/],
    ['unfinished bold', withBody('welcome-3-weeks', (s) => `${s}\nSome **bold\n`), /unfinished formatting/],
    ['a missing subject', withBody('welcome-3-weeks', (s) => s.replace(/^subject: .*\n/m, '')), /"subject" is missing/],
    ['an unknown setting', withBody('welcome-3-weeks', (s) => s.replace('---\n\n', 'colour: red\n---\n\n')), /unknown setting "colour"/],
    ['an unknown placeholder in the preheader', withBody('lapsed', (s) => s.replace('{{memberUntil}}. Renew', '{{endDate}}. Renew')), /lapsed\.md: unknown placeholder \{\{endDate\}\} in preheader/],
    ['formatting in the preheader', withBody('lapsed', (s) => s.replace(/^preheader: .*$/m, 'preheader: **Renew** today')), /preheader is plain text/],
    ['formatting in the subject', withBody('welcome-3-weeks', (s) => s.replace(/^subject: .*$/m, 'subject: Hi {{firstName}}')), /subject is plain text/],
    ['a missing file', { ...real(), stages: { ...real().stages, 'renewal-day-of': undefined as unknown as string } }, /renewal-day-of\.md: is missing/],
    ['a repeated campaign', withBody('renewal-day-of', (s) => s.replace('membership-renewal-dayof', 'membership-renewal-1wk')), /used by another email/],
  ];
  it.each(cases)('%s', (_name, sources, message) => {
    expect(() => parseStewardshipCopy(sources)).toThrow(message);
  });
});

describe('the preheader', () => {
  it('may name a value, filled at render time or shown by name where unknown', () => {
    const lapsed = STEWARDSHIP_COPY.find((c) => c.key === 'lapsed')!;
    expect(lapsed.preheader).toBe('Your SVBC membership ended on {{memberUntil}}. Renew today to keep safer streets moving forward.');
    expect(preheaderText(lapsed, { memberUntil: 'Nov 20, 2026' })).toBe('Your SVBC membership ended on Nov 20, 2026. Renew today to keep safer streets moving forward.');
    expect(preheaderText(lapsed, null)).toBe('Your SVBC membership ended on [Member Until]. Renew today to keep safer streets moving forward.');
  });
});

describe('the copy format', () => {
  const one = (body: string) => parseStewardshipCopy(withBody('welcome-3-weeks', (s) => s.replace(/---\n\n[\s\S]*$/, `---\n\n${body}\n`))).find((c) => c.slug === 'welcome-3-weeks')!;

  it('escapes text and joins wrapped lines, with a trailing backslash as a line break', () => {
    const copy = one('Tom & Jerry <b>\nride on\\\ntogether');
    expect(copy.body[0]).toEqual({ type: 'p', text: 'Tom &amp; Jerry &lt;b&gt; ride on<br>together' });
  });

  it('reads panels, a button and a postscript', () => {
    const copy = one('Intro\n\n::: button [Give](https://bikesiliconvalley.org/give)\n\n::: panel Title & more\nA\n\nB\n:::\n\n::: postscript\nP.S.\n:::');
    expect(copy.body.slice(0, 3).map((b) => b.type)).toEqual(['p', 'button', 'panel']);
    expect(copy.body[2]).toMatchObject({ title: 'Title &amp; more', paragraphs: ['A', 'B'] });
    expect(copy.postscript).toEqual(['P.S.']);
  });
});
