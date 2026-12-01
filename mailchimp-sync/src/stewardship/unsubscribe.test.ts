import { describe, it, expect, vi, afterEach } from 'vitest';
import { createUnsubscribeApp, emailSettingsUrl, unsubscribeToken, unsubscribeUrl, verifyUnsubscribeToken } from './unsubscribe';
import type { WriteMode } from '../flags';

const SECRET = 'test-secret';
const PATH = '/stewardship/unsubscribe';
const SUCCESS = "You won't get member emails from SVBC. You'll still get the newsletter if you're subscribed.";

afterEach(() => vi.restoreAllMocks());

describe('unsubscribe tokens', () => {
  it('round-trips an item id', async () => {
    const token = await unsubscribeToken(SECRET, '12345');
    expect(token).toMatch(/^12345\.[A-Za-z0-9_-]{43}$/);
    expect(await verifyUnsubscribeToken(SECRET, token)).toBe('12345');
  });

  it('is deterministic per secret and id', async () => {
    expect(await unsubscribeToken(SECRET, '7')).toBe(await unsubscribeToken(SECRET, '7'));
    expect(await unsubscribeToken(SECRET, '7')).not.toBe(await unsubscribeToken(SECRET, '8'));
  });

  it('rejects a changed id, a truncated mac, another secret and junk', async () => {
    const token = await unsubscribeToken(SECRET, '12345');
    const mac = token.slice(token.indexOf('.') + 1);
    expect(await verifyUnsubscribeToken(SECRET, `12346.${mac}`)).toBeNull();
    expect(await verifyUnsubscribeToken(SECRET, token.slice(0, -1))).toBeNull();
    expect(await verifyUnsubscribeToken('other-secret', token)).toBeNull();
    // One character of the mac changed.
    const flipped = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect(await verifyUnsubscribeToken(SECRET, flipped)).toBeNull();
    for (const junk of ['', '12345', '12345.', `.${mac}`, `abc.${mac}`, `12345.${mac}.x`, `${token} `]) {
      expect(await verifyUnsubscribeToken(SECRET, junk)).toBeNull();
    }
  });

  it('refuses an empty secret both ways', async () => {
    await expect(unsubscribeToken('', '1')).rejects.toThrow();
    const token = await unsubscribeToken(SECRET, '1');
    expect(await verifyUnsubscribeToken('', token)).toBeNull();
  });

  it('only signs a Monday item id', async () => {
    await expect(unsubscribeToken(SECRET, 'a@b.org')).rejects.toThrow('item id');
  });

  it('builds the URL, with or without a trailing slash on the base', () => {
    expect(unsubscribeUrl('https://email.example.org', '1.abc')).toBe('https://email.example.org/stewardship/unsubscribe?t=1.abc');
    expect(unsubscribeUrl('https://email.example.org/', '1.abc')).toBe('https://email.example.org/stewardship/unsubscribe?t=1.abc');
    expect(unsubscribeUrl('https://email.example.org', '1.abc', 'renewalDayOf')).toBe('https://email.example.org/stewardship/unsubscribe?t=1.abc&e=renewal-day-of');
  });
});

function app(overrides: { secret?: string | undefined; mode?: WriteMode; write?: () => Promise<void>; record?: () => Promise<void> } = {}) {
  const setMemberEmailsOff = vi.fn(overrides.write ?? (async () => undefined));
  const recordUnsubscribe = vi.fn(overrides.record ?? (async () => undefined));
  const markApplied = vi.fn(async () => undefined);
  const deps = {
    secret: 'secret' in overrides ? overrides.secret : SECRET,
    setMemberEmailsOff,
    recordUnsubscribe,
    markApplied,
    writeMode: async () => overrides.mode ?? 'on',
    environment: 'sandbox',
  };
  return { app: createUnsubscribeApp(deps), setMemberEmailsOff, recordUnsubscribe, markApplied };
}

const url = (token: string) => `https://email.example.org${PATH}?t=${encodeURIComponent(token)}`;
const oneClick = (token: string) => new Request(url(token), {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: 'List-Unsubscribe=One-Click',
});

describe('GET /stewardship/unsubscribe', () => {
  it('shows the confirm form for a valid token and writes nothing', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const token = await unsubscribeToken(SECRET, '42');
    const res = await a.request(url(token));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form method="post"');
    expect(html).toContain(`name="t" value="${token}"`);
    expect(html).toContain('Unsubscribe from member emails');
    expect(html).toContain("You'll stop getting SVBC's membership emails, like welcome notes and renewal reminders. The newsletter isn't affected.");
    expect(html).toContain('>Unsubscribe</button>');
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
  });

  it('serves a noindex, uncached, design-system page with no external fonts or scripts', async () => {
    const { app: a } = app();
    const res = await a.request(url(await unsubscribeToken(SECRET, '42')));
    expect(res.headers.get('Content-Type')).toContain('text/html');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    const html = await res.text();
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('#F0EBE8');
    expect(html).toContain('#303030');
    expect(html).toContain('https://member.bikesiliconvalley.org/email/logo.png');
    expect(html).not.toMatch(/fonts\.googleapis|@font-face|<script|<link/i);
  });

  it('says the link is not valid for a bad token, and writes nothing', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const res = await a.request(url('42.not-a-real-mac'));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This unsubscribe link isn't valid. Reply to the email and we'll take you off the list.");
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
  });

  it('treats a missing token as a bad one', async () => {
    const { app: a } = app();
    expect((await a.request(`https://email.example.org${PATH}`)).status).toBe(400);
  });
});

describe('POST /stewardship/unsubscribe', () => {
  it('ticks Member Emails Off once for a one-click POST', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const res = await a.request(oneClick(await unsubscribeToken(SECRET, '42')));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SUCCESS);
    expect(setMemberEmailsOff).toHaveBeenCalledTimes(1);
    expect(setMemberEmailsOff).toHaveBeenCalledWith('42');
  });

  it('takes the token from the page form', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const token = await unsubscribeToken(SECRET, '43');
    const res = await a.request(`https://email.example.org${PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ t: token }).toString(),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SUCCESS);
    expect(setMemberEmailsOff).toHaveBeenCalledWith('43');
  });

  it('refuses a bad token without writing', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const good = await unsubscribeToken(SECRET, '42');
    const res = await a.request(oneClick(`43${good.slice(2)}`));
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("This unsubscribe link isn't valid.");
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
  });

  it('refuses a token signed with another secret', async () => {
    const { app: a, setMemberEmailsOff } = app();
    const res = await a.request(oneClick(await unsubscribeToken('other-secret', '42')));
    expect(res.status).toBe(400);
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
  });

  it('saves the opt-out first and still answers unsubscribed when the Monday write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { app: a, setMemberEmailsOff, recordUnsubscribe, markApplied } = app({ write: async () => { throw new Error('monday down'); } });
    const res = await a.request(oneClick(await unsubscribeToken(SECRET, '42')));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SUCCESS);
    expect(recordUnsubscribe).toHaveBeenCalledWith('42', null, 'link');
    expect(setMemberEmailsOff).toHaveBeenCalledTimes(1);
    // Left unapplied: the daily run ticks the box.
    expect(markApplied).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('returns 503 and asks to try again only when nothing could be saved', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app: a, setMemberEmailsOff } = app({ record: async () => { throw new Error('d1 down'); } });
    const res = await a.request(oneClick(await unsubscribeToken(SECRET, '42')));
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Something went wrong. Please try again in a few minutes.');
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
  });

  it.each(['on', 'off'] as const)('writes under %s (an opt-out is never dropped) and marks it applied', async (mode) => {
    const { app: a, setMemberEmailsOff, markApplied } = app({ mode });
    const res = await a.request(oneClick(await unsubscribeToken(SECRET, '42')));
    expect(res.status).toBe(200);
    expect(setMemberEmailsOff).toHaveBeenCalledTimes(1);
    expect(markApplied).toHaveBeenCalledWith('42');
  });

  it.each(['hold', 'unknown'] as const)('saves the opt-out under %s and leaves Monday to the daily run', async (mode) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { app: a, setMemberEmailsOff, recordUnsubscribe } = app({ mode });
    const res = await a.request(oneClick(await unsubscribeToken(SECRET, '42')));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(SUCCESS);
    expect(recordUnsubscribe).toHaveBeenCalledTimes(1);
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('records which email the link came from, ignoring an unknown one', async () => {
    const { app: a, recordUnsubscribe } = app();
    const token = await unsubscribeToken(SECRET, '42');
    await a.request(new Request(unsubscribeUrl('https://email.example.org', token, 'renewal1Week'), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' }));
    expect(recordUnsubscribe).toHaveBeenLastCalledWith('42', 'renewal1Week', 'link');
    await a.request(new Request(`${url(token)}&e=bogus`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' }));
    expect(recordUnsubscribe).toHaveBeenLastCalledWith('42', null, 'link');
  });
});

describe('missing secret', () => {
  it.each([undefined, ''])('fails closed (503) on GET and POST when the secret is %j', async (secret) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { app: a, setMemberEmailsOff } = app({ secret });
    const token = await unsubscribeToken(SECRET, '42');
    expect((await a.request(url(token))).status).toBe(503);
    expect((await a.request(oneClick(token))).status).toBe(503);
    expect(setMemberEmailsOff).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(2);
    expect(String(error.mock.calls[0]![0])).toContain('STEWARDSHIP_UNSUBSCRIBE_SECRET');
  });
});

describe('logging', () => {
  it('logs the item id and outcome, never the token', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'info'] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args.map(String).join(' ')));
    }
    const token = await unsubscribeToken(SECRET, '42');
    const { app: ok } = app();
    await ok.request(oneClick(token));
    const { app: failing } = app({ write: async () => { throw new Error('boom'); } });
    await failing.request(oneClick(token));
    const { app: held } = app({ mode: 'hold' });
    await held.request(oneClick(token));
    await ok.request(oneClick('42.forged'));
    expect(lines.length).toBeGreaterThanOrEqual(4);
    const mac = token.slice(token.indexOf('.') + 1);
    for (const line of lines) {
      expect(line).not.toContain(mac);
      expect(line).not.toContain('forged');
    }
    expect(lines.some((l) => l.includes('"itemId":"42"') && l.includes('"outcome":"unsubscribed"'))).toBe(true);
  });
});

describe('emailSettingsUrl', () => {
  it("is the portal's email-settings page with the token, and the email's slug when known", () => {
    expect(emailSettingsUrl('https://member.bikesiliconvalley.org/', '5.abc', 'renewalDayOf')).toBe('https://member.bikesiliconvalley.org/email-settings?lang=en&t=5.abc&e=renewal-day-of');
    expect(emailSettingsUrl('https://member.bikesiliconvalley.org', '5.abc')).toBe('https://member.bikesiliconvalley.org/email-settings?lang=en&t=5.abc');
  });
});
