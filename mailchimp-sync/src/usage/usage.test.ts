import { describe, it, expect } from 'vitest';
import { readUsage } from './usage';

const BASE = 'https://us9.api.mailchimp.com/3.0';
const NOW = new Date('2026-11-30T23:40:00Z');

// Routes each GET to a canned body; records the URLs and auth headers it saw.
function fakeMailchimp(bodies: Record<string, unknown>, status = 200) {
  const seen: { url: string; auth: string | null }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    seen.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    const path = url.slice(BASE.length);
    const key = Object.keys(bodies).find((k) => path.startsWith(k));
    if (status !== 200 || key === undefined) return new Response('{"detail":"a@b.org"}', { status: key === undefined ? 404 : status });
    return Response.json(bodies[key]);
  }) as typeof fetch;
  return { fetchFn, seen };
}

const TWO_AUDIENCES = {
  '/lists?': { lists: [{ id: 'main' }, { id: 'side' }] },
  '/lists/main/members?status=subscribed': { total_items: 22_933 },
  '/lists/main/members?status=unsubscribed': { total_items: 40 },
  '/lists/main/members?status=transactional': { total_items: 4 },
  '/lists/side/members?status=subscribed': { total_items: 100 },
  '/lists/side/members?status=unsubscribed': { total_items: 7 },
  '/lists/side/members?status=transactional': { total_items: 0 },
  '/reports?': { reports: [{ emails_sent: 22_970 }, { emails_sent: 306 }] },
};

describe('readUsage', () => {
  it('sums each basis over every audience and the month’s campaign sends', async () => {
    const { fetchFn } = fakeMailchimp(TWO_AUDIENCES);
    expect(await readUsage(BASE, 'key-us9', NOW, fetchFn)).toEqual({
      subscribed: 23_033,
      contacts: 23_033 + 47 + 4,
      audiences: 2,
      sendsThisMonth: 23_276,
      monthStart: '2026-11-01T00:00:00.000Z',
      readAt: '2026-11-30T23:40:00.000Z',
    });
  });

  it('asks for campaigns since the start of the UTC month', async () => {
    const { fetchFn, seen } = fakeMailchimp(TWO_AUDIENCES);
    await readUsage(BASE, 'key-us9', new Date('2026-12-01T00:10:00Z'), fetchFn);
    expect(seen.at(-1)!.url).toContain('since_send_time=2026-12-01T00%3A00%3A00.000Z');
  });

  it('authenticates with the key as the Basic password', async () => {
    const { fetchFn, seen } = fakeMailchimp(TWO_AUDIENCES);
    await readUsage(BASE, 'key-us9', NOW, fetchFn);
    expect(seen.every((s) => s.auth === `Basic ${btoa('anystring:key-us9')}`)).toBe(true);
  });

  it('throws on a failed read without echoing the response body', async () => {
    const { fetchFn } = fakeMailchimp(TWO_AUDIENCES, 401);
    const err = await readUsage(BASE, 'key-us9', NOW, fetchFn).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Mailchimp GET /lists failed: HTTP 401');
    expect((err as Error).message).not.toContain('@');
  });

  it('counts zero for an account with no audiences', async () => {
    const { fetchFn } = fakeMailchimp({ '/lists?': { lists: [] }, '/reports?': { reports: [] } });
    const usage = await readUsage(BASE, 'key-us9', NOW, fetchFn);
    expect([usage.subscribed, usage.contacts, usage.audiences, usage.sendsThisMonth]).toEqual([0, 0, 0, 0]);
  });
});
