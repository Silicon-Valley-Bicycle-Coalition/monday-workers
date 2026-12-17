import { describe, it, expect } from 'vitest';
import { renderPromptEmail } from './email';
import type { OutreachConfig } from '../config';
import type { PromptVariant } from './employers';
import { rawOutreach } from '../../test/outreach';

const cfg = rawOutreach() as OutreachConfig;
const [google, apple] = cfg.matchingEmployers as [OutreachConfig['matchingEmployers'][0], OutreachConfig['matchingEmployers'][0]];
const known = (employer = google): PromptVariant => ({ kind: 'known', employer });
const ask: PromptVariant = { kind: 'ask' };
const render = (over: Partial<Parameters<typeof renderPromptEmail>[0]> = {}, c = cfg) =>
  renderPromptEmail({ variant: known(), firstName: 'Pat', amount: 50, giftDate: '2026-10-30', ...over }, c);

describe('renderPromptEmail', () => {
  it('a known employer', () => {
    const mail = render();
    expect(mail.subject).toBe('Can Google match your gift?');
    expect(mail.text).toBe(`Hi Pat,

We're so thankful for your recent donation to our organization! Your generosity is already making a difference.

You have a unique opportunity to make your gift go twice as far. Your employer, Google, offers a matching gift program, meaning they'll match employee donations to organizations like ours!

Would you take 5 minutes to double the impact of your recent $50.00 gift at no extra cost to you?

1. Sign in to Google's giving portal and choose to request a match for a donation made elsewhere.
2. Search for Silicon Valley Bicycle Coalition (EIN 12-3456789).
3. Enter $50.00, dated October 30, 2026, and attach this email or your receipt.

Google accepts requests by the end of the following calendar year.

Request your match: https://give.example.com/google

Thank you again for your incredible support.

Gratefully,

Clarrissa Cabansagan
Silicon Valley Bicycle Coalition, Executive Director

You're getting this because you gave to SVBC on October 30, 2026. Reply to this email to stop matching-gift emails.
1 Example St, San Jose, CA 95113

--
Silicon Valley Bicycle Coalition · bikesiliconvalley.org`);
    expect(mail.html).toContain('<strong>Your employer, Google, offers a matching gift program');
    expect(mail.html).toContain('Clarrissa Cabansagan<br>Silicon Valley Bicycle Coalition, Executive Director');
  });

  it('a donor with no employer on file is asked where they work', () => {
    const mail = render({ variant: ask });
    expect(mail.subject).toBe('Could your gift go further with a company match?');
    expect(mail.text).toBe(`Hi Pat,

We're so thankful for your recent donation to our organization! I am reaching out because you might have an opportunity to double the impact of your $50.00 gift without spending another cent.

Many people don't realize that thousands of companies, large and small, will match donations made by their employees as an employee benefit. It's extra money set aside specifically to be allocated to causes of your choosing! Even if you are retired, or if your spouse/partner is currently working, your gift could be eligible for a match.

Will you take a quick look to see if your gift can be doubled?

Tell us where you work, and we'll let you know if your company matches.

Tell us where you work: https://member.example.org/en/portal/info?field=employer

Thank you for everything you do. We truly appreciate your support!

Gratefully,

Clarrissa Cabansagan
Silicon Valley Bicycle Coalition, Executive Director

You're getting this because you gave to SVBC on October 30, 2026. Reply to this email to stop matching-gift emails.
1 Example St, San Jose, CA 95113

--
Silicon Valley Bicycle Coalition · bikesiliconvalley.org`);
  });

  it('keeps an employer name on one line in the subject', () => {
    expect(render({ variant: known({ ...google, name: 'Acme\r\nBcc: x' }) }).subject).toBe('Can Acme Bcc: x match your gift?');
  });

  it('drops the deadline and the button when the employer has neither', () => {
    const mail = render({ variant: known(apple) });
    expect(mail.text).not.toContain('accepts requests');
    expect(mail.text).not.toContain('Request your match');
    expect(mail.html).not.toContain('Request your match');
    expect(mail.html).not.toContain('null');
  });

  it('greets a donor with no first name', () => {
    expect(render({ firstName: '  ' }).text).toMatch(/^Hi there,/);
    expect(render({ firstName: '' }).html).toContain('Hi there,');
  });

  it('escapes the donor name in html and leaves it plain in text', () => {
    const mail = render({ firstName: '<b>A&B</b>' });
    expect(mail.html).toContain('Hi &lt;b&gt;A&amp;B&lt;/b&gt;,');
    expect(mail.html).not.toContain('<b>A');
    expect(mail.text).toMatch(/^Hi <b>A&B<\/b>,/);
  });

  it('keeps a name with line breaks on one line', () => {
    expect(render({ firstName: 'Pat\r\nBcc: x' }).text).toMatch(/^Hi Pat Bcc: x,\n/);
  });

  it('escapes config values in html', () => {
    const employer = { ...google, name: 'A&T <Co>', deadlineNote: 'by "June"', requestUrl: 'https://give.example.com/?a=1&b="2"' };
    const { html } = render({ variant: known(employer) });
    expect(html).toContain('A&amp;T &lt;Co&gt;');
    expect(html).toContain('https://give.example.com/?a=1&amp;b=&quot;2&quot;');
    expect(html).not.toContain('<Co>');
  });

  it.each([[50, '$50.00'], [1234.5, '$1,234.50'], [0.1 + 0.2, '$0.30']])('formats %d as %s', (amount, shown) => {
    expect(render({ amount }).text).toContain(`your recent ${shown} gift`);
    expect(render({ amount, variant: ask }).text).toContain(`your ${shown} gift`);
  });

  it.each([['2026-01-01', 'January 1, 2026'], ['2026-12-31', 'December 31, 2026']])('dates %s without a timezone shift', (giftDate, shown) => {
    expect(render({ giftDate }).text).toContain(`dated ${shown},`);
    expect(render({ giftDate, variant: ask }).text).toContain(`SVBC on ${shown}.`);
  });

  it('puts the footer in both parts of both emails', () => {
    for (const variant of [known(), ask]) {
      const mail = render({ variant });
      for (const part of [mail.html, mail.text]) {
        expect(part).toContain('1 Example St, San Jose, CA 95113');
        expect(part).toContain('Reply to this email to stop matching-gift emails.');
        expect(part).toContain('you gave to SVBC on October 30, 2026');
      }
    }
  });

  it('refuses to ask with nowhere to send the donor', () => {
    expect(() => render({ variant: ask }, { ...cfg, employerFormUrl: null })).toThrow(/employerFormUrl/);
  });
});
