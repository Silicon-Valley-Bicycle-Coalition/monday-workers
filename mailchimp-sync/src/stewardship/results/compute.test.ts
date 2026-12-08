import { describe, expect, it } from 'vitest';
import { computeResults, gaUrl, monthOf, recomputeMonths, type Gift, type Registration } from './compute';
import type { LedgerBounce, LedgerSend, LedgerUnsubscribe } from '../../db/emailResults';

const TZ = 'America/Los_Angeles';
const send = (o: Partial<LedgerSend> = {}): LedgerSend => ({
  itemId: 'p1', stage: 'renewal3Weeks', cycleKey: 'c1', sentAt: '2026-11-10T18:00:00Z', renewedAt: null, ...o,
});
const base = { bounces: [] as LedgerBounce[], unsubscribes: [] as LedgerUnsubscribe[], gifts: [] as Gift[],
  registrations: [] as Registration[], months: ['2026-11'], windowDays: 30, timeZone: TZ, existing: new Set<string>() };
const run = (o: Partial<Parameters<typeof computeResults>[0]> & { sends: LedgerSend[] }) => computeResults({ ...base, ...o });

describe('monthOf', () => {
  it('uses the zone, not UTC', () => {
    expect(monthOf('2026-12-01T07:30:00Z', TZ)).toBe('2026-11');
    expect(monthOf('2026-12-01T09:00:00Z', TZ)).toBe('2026-12');
  });
});

describe('recomputeMonths', () => {
  it('lists the newest month first', () => {
    expect(recomputeMonths('2026-12-08', 6)).toEqual(['2026-12', '2026-11', '2026-10', '2026-09', '2026-08', '2026-07']);
  });
  it('crosses a year boundary', () => {
    expect(recomputeMonths('2026-02-01', 3)).toEqual(['2026-02', '2026-01', '2025-12']);
  });
});

describe('computeResults', () => {
  it('counts distinct people sent per stage and month, and ignores other months', () => {
    const rows = run({ sends: [send(), send({ cycleKey: 'c2' }), send({ itemId: 'p2' }), send({ itemId: 'p3', sentAt: '2026-10-10T18:00:00Z' })] });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: 'renewal3Weeks', month: '2026-11', sent: 2 });
  });

  it('joins bounces and spam on item, stage and cycle', () => {
    const rows = run({
      sends: [send(), send({ itemId: 'p2' }), send({ itemId: 'p3' }), send({ itemId: 'p4' })],
      bounces: [
        { itemId: 'p1', stage: 'renewal3Weeks', cycleKey: 'c1', kind: 'hard' },
        { itemId: 'p2', stage: 'renewal3Weeks', cycleKey: 'c1', kind: 'soft' },
        { itemId: 'p3', stage: 'renewal3Weeks', cycleKey: 'c1', kind: 'complaint' },
        { itemId: 'p4', stage: 'renewal3Weeks', cycleKey: 'other', kind: 'hard' },
      ],
    });
    expect(rows[0]).toMatchObject({ sent: 4, bounced: 2, spam: 1 });
  });

  it('counts an unsubscribe of the same stage inside the window, inclusive', () => {
    const rows = run({
      sends: [send(), send({ itemId: 'p2' }), send({ itemId: 'p3' }), send({ itemId: 'p4' })],
      unsubscribes: [
        { itemId: 'p1', stage: 'renewal3Weeks', requestedAt: '2026-11-11T00:00:00Z' },
        { itemId: 'p2', stage: 'renewal3Weeks', requestedAt: '2026-12-10T18:00:00Z' },
        { itemId: 'p3', stage: 'renewal3Weeks', requestedAt: '2026-12-10T18:00:01Z' },
        { itemId: 'p4', stage: 'renewal1Week', requestedAt: '2026-11-11T00:00:00Z' },
      ],
    });
    expect(rows[0]?.unsubscribed).toBe(2);
  });

  it('counts renewals inside the window', () => {
    const rows = run({ sends: [send({ renewedAt: '2026-11-20T00:00:00Z' }), send({ itemId: 'p2', renewedAt: '2027-01-20T00:00:00Z' }), send({ itemId: 'p3' })] });
    expect(rows[0]?.renewed).toBe(1);
  });

  it('counts a person who got two reminders and renewed under both', () => {
    const renewedAt = '2026-11-25T00:00:00Z';
    const rows = run({
      sends: [send({ renewedAt }), send({ stage: 'renewal1Week', sentAt: '2026-11-17T18:00:00Z', renewedAt })],
    });
    expect(rows.map((r) => [r.stage, r.renewed])).toEqual([['renewal3Weeks', 1], ['renewal1Week', 1]]);
  });

  it('counts a gift with two donors once, and totals each gift once', () => {
    const rows = run({
      sends: [send({ itemId: 'p1' }), send({ itemId: 'p2' })],
      gifts: [
        { giftId: 'g1', donorIds: ['p1', 'p2'], date: '2026-11-15', amount: 100.1 },
        { giftId: 'g2', donorIds: ['p2'], date: '2026-11-16', amount: 50.2 },
      ],
    });
    expect(rows[0]?.gave).toBe(2);
    expect(rows[0]?.giftTotal).toBe(150.3);
  });

  it('does not count a gift 31 days after the send, or before it', () => {
    const rows = run({
      sends: [send()],
      gifts: [
        { giftId: 'g1', donorIds: ['p1'], date: '2026-12-11', amount: 10 },
        { giftId: 'g2', donorIds: ['p1'], date: '2026-11-09', amount: 10 },
        { giftId: 'g3', donorIds: ['p1'], date: '2026-12-10', amount: 5 },
      ],
    });
    expect(rows[0]).toMatchObject({ gave: 1, giftTotal: 5 });
  });

  it('counts registrations in the window', () => {
    const rows = run({
      sends: [send(), send({ itemId: 'p2' })],
      registrations: [
        { registrationId: 'r1', personIds: ['p1', 'p2'], createdAt: '2026-11-12T00:00:00Z' },
        { registrationId: 'r2', personIds: ['p2'], createdAt: '2027-02-01T00:00:00Z' },
      ],
    });
    expect(rows[0]?.registered).toBe(2);
  });

  it('yields a zero row for an existing key with no sends, and none for an unknown month', () => {
    const rows = run({ sends: [], existing: new Set(['lapsed|2026-11', 'lapsed|2025-01']) });
    expect(rows).toEqual([{ stage: 'lapsed', month: '2026-11', sent: 0, bounced: 0, spam: 0, unsubscribed: 0, renewed: 0, gave: 0, giftTotal: 0, registered: 0 }]);
  });

  it('orders by months as given, then stage order', () => {
    const rows = run({
      months: ['2026-12', '2026-11'],
      sends: [
        send({ stage: 'lapsed' }), send({ stage: 'welcomeDayAfter', itemId: 'p2' }),
        send({ itemId: 'p3', sentAt: '2026-12-02T18:00:00Z' }),
      ],
    });
    expect(rows.map((r) => `${r.month} ${r.stage}`)).toEqual(['2026-12 renewal3Weeks', '2026-11 welcomeDayAfter', '2026-11 lapsed']);
  });
});

describe('gaUrl', () => {
  it('fills the dates and encodes the campaign', () => {
    const t = 'https://x/?s={start}&e={end}&c={campaign}&c2={campaign}';
    expect(gaUrl(t, 'a b&c', '2026-12', 30)).toBe('https://x/?s=20261201&e=20270130&c=a%20b%26c&c2=a%20b%26c');
  });
});
