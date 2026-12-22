import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import {
  createStewardshipMonday, emailValues, runStewardship, stewardshipEmailBinding,
  type StewardshipDeps, type StewardshipRunMonday,
  unsubscribeEntry,
} from './run';
import { stewardshipCopy } from './copy';
import { addressHash } from './addressHash';
import { recordUnsubscribe } from '../db/stewardshipUnsubscribes';
import { recordBounce } from '../db/stewardshipBounces';
import type { StewardshipPerson, StewardshipWrite } from './plan';
import type { StewardshipConfig } from '../types';
import type { BatchSkipContext } from '../writeSwitch';
import type { WriteMode } from '../flags';
import type { GraphQLRequest } from '../consent/sources';
import type { TimelineEntry } from '../journeyLog/monday';
import { SANDBOX_ORIGINAL_RECIPIENT_HEADER } from '../email/sandboxBinding';
import { AmbiguousWriteError, MondayApiError } from '../monday/graphql';
import { advanceLastGoodDay, readLastGoodDay } from '../db/stewardshipState';

const settings: StewardshipConfig = {
  send: true,
  boardId: 100,
  columns: {
    email: 'email', label: 'label', membershipStatus: 'ms', membershipTier: 'tier', memberType: 'type',
    memberSince: 'since', memberUntil: 'until', hasActiveRecurringGift: 'recurring', doNotSolicit: 'dns', lastGiftAmount: 'gift',
    firstName: 'first', memberEmailsOff: 'off', emailConsent: 'consent',
  },
  plan: {
    labels: {
      welcomeDayAfter: 'Welcome: day after', welcome3Weeks: 'Welcome: 3 weeks',
      renewal3Weeks: 'Renewal: 3 weeks before', renewal1Week: 'Renewal: 1 week before', renewalDayOf: 'Renewal: day of',
      lapsed: 'Lapsed: 1 week after',
    },
    activeStatusValue: 'Active', lifetimeTierValue: 'Lifetime', newMemberTypeValue: 'New', catchUpDays: 2, renewalMonthsEarly: 0, renewalMinGapDays: 3,
    welcomeMaxDaysLate: 60, catchUpFrom: '2026-11-01', undeliverableConsentValue: 'Cleaned',
    lapsedStatusValue: 'Lapsed', lapsedDaysAfter: 7, lapsedMaxDaysAfter: 60,
  },
  email: {
    from: 'membership@x.org', fromName: 'SVBC', replyTo: 'membership@x.org', unsubscribeBaseUrl: 'https://email.x.org', sandboxSink: null,
  },
  maxSendsPerRun: 10,
  timelineActivityId: 'activity-1',
  copySourceUrl: 'https://github.com/x/y/blob/main/copy',
  results: null,
};
const gate = (mode: WriteMode, environment: 'production' | 'sandbox' = 'production'): BatchSkipContext =>
  ({ worker: 'mailchimp-sync', environment, mode, logLevel: 'normal', piiKeys: [] });
// 2026-12-01 09:00 Pacific.
const now = () => new Date('2026-12-01T17:00:00Z');
const SENT_AT = '2026-12-01T17:00:00.000Z';

const base: StewardshipPerson = {
  itemId: '1', email: 'due@x.org', firstName: 'Ada', memberEmailsOff: false, label: '', membershipStatus: 'Active', membershipTier: 'Member', memberType: 'Continuing',
  memberSince: '2025-12-22', memberUntil: '2026-12-22', hasActiveRecurringGift: false, doNotSolicit: false, lastGiftAmount: '50', lastGiftDate: '', emailConsent: 'Subscribed',
};
const people: StewardshipPerson[] = [
  base,                                                                                      // renewal, 3 weeks
  { ...base, itemId: '2', email: 'optout@x.org', memberEmailsOff: true },                                         // renewal, opted out
  { ...base, itemId: '3', email: 'renewed@x.org', memberUntil: '2027-12-01', label: 'Renewal: day of' }, // clear
  { ...base, itemId: '4', email: 'new@x.org', memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' }, // welcome
  { ...base, itemId: '5', email: 'quiet@x.org', memberUntil: '2027-06-01' },                 // nothing
];

type FakeMonday = StewardshipRunMonday & {
  readPeople: ReturnType<typeof vi.fn>; writeLabel: ReturnType<typeof vi.fn>; createTimelineItem: ReturnType<typeof vi.fn>; readLabels: ReturnType<typeof vi.fn>;
  setMemberEmailsOff: ReturnType<typeof vi.fn>;
};
// A stateful board: a written label is what the next run reads back.
const monday = (from: StewardshipPerson[] = people): FakeMonday => {
  const board = new Map(from.map((p) => [p.itemId, { ...p }]));
  return {
    readPeople: vi.fn(async () => [...board.values()].map((p) => ({ ...p }))),
    writeLabel: vi.fn(async (_s: StewardshipConfig, w: Pick<StewardshipWrite, 'itemId' | 'label'>) => {
      const p = board.get(w.itemId);
      if (p !== undefined) p.label = w.label;
    }),
    setMemberEmailsOff: vi.fn(async (_s: StewardshipConfig, itemId: string) => {
      const p = board.get(itemId);
      if (p !== undefined) p.memberEmailsOff = true;
    }),
    createTimelineItem: vi.fn(async () => 'timeline-1'),
    // Every configured label exists on the board.
    readLabels: vi.fn(async (s: StewardshipConfig) => Object.values(s.plan.labels)),
  };
};
const binding = () => ({ send: vi.fn(async (_m: EmailMessageBuilder) => ({ messageId: 'm' })) });
type FakeBinding = ReturnType<typeof binding>;
const deps = (m: StewardshipRunMonday, extra: Omit<Partial<StewardshipDeps>, 'email'> & { email?: FakeBinding | SendEmail } = {}): StewardshipDeps => ({
  settings, monday: m, db: env.DB, email: binding() as unknown as SendEmail, unsubscribeSecret: 'secret', isOutage: () => false, now, ...extra,
} as StewardshipDeps);
const sentTo = (b: FakeBinding) => b.send.mock.calls.map(([m]) => m.to);
const rows = async () => (await env.DB.prepare('SELECT item_id, stage, cycle_key, state, attempts, error FROM stewardship_sends ORDER BY item_id').all<{
  item_id: string; stage: string; cycle_key: string; state: string; attempts: number; error: string | null;
}>()).results;
// env.DB, recording each statement's SQL.
const recordingDb = () => {
  const sql: string[] = [];
  const db = { prepare: (q: string) => { sql.push(q); return env.DB.prepare(q); } } as unknown as D1Database;
  return { db, sql };
};
// env.DB, but a statement whose SQL matches `pattern` throws.
const failingDb = (pattern: RegExp) => ({
  prepare: (q: string) => { if (pattern.test(q)) throw new Error('D1 is down'); return env.DB.prepare(q); },
}) as unknown as D1Database;
const sendError = (code: string) => Object.assign(new Error(`failed for due@x.org (${code})`), { code });

// Every console line of a run, parsed where it is JSON.
function captureLogs() {
  const spies = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  return {
    lines: () => spies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line))),
    events: () => spies.flatMap((spy) => spy.mock.calls.flatMap(([line]) => {
      try { return [JSON.parse(String(line)) as Record<string, unknown>]; } catch { return []; }
    })),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM stewardship_sends').run();
  await env.DB.prepare('DELETE FROM stewardship_state').run();
  await env.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
  await env.DB.prepare('DELETE FROM stewardship_bounces').run();
});

describe('runStewardship: bounced addresses', () => {
  const bounce = async (itemId: string, address: string, kind: 'hard' | 'soft' | 'complaint') => recordBounce(env.DB, {
    eventId: `ev-${itemId}-${kind}`, itemId, stage: 'renewal3Weeks', cycleKey: '2025-12-22', addressHash: await addressHash('secret', address), kind, reason: null, bouncedAt: '2026-11-01T00:00:00.000Z',
  });

  it('skips a send to an address that hard-bounced, claiming nothing and still advancing the cursor', async () => {
    await bounce('1', 'DUE@x.org', 'hard');
    const email = binding();
    const logs = captureLogs();
    try {
      const summary = await runStewardship(gate('on'), deps(monday(), { email }));
      expect(summary).toMatchObject({ outcome: 'done', skippedBounced: 1, planned: 2, sent: 1, welcome: 1, renewal: 0, cleared: 1, deferred: 0, cursorAdvanced: true });
      expect(logs.events().filter((e) => e.event === 'stewardship-skipped-bounced')).toEqual([expect.objectContaining({ itemId: '1', stage: 'renewal3Weeks' })]);
    } finally { logs.restore(); }
    expect(sentTo(email)).toEqual(['new@x.org']);
    expect((await rows()).map((r) => r.item_id)).toEqual(['4']);
  });

  it('emails the person again once their Personal Email is a different address', async () => {
    await bounce('1', 'old@x.org', 'hard');
    const email = binding();
    expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ skippedBounced: 0, sent: 2 });
    expect(sentTo(email)).toEqual(['due@x.org', 'new@x.org']);
  });

  it('skips every item that shares the bounced address', async () => {
    await bounce('1', 'due@x.org', 'hard');
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(monday([...people, { ...base, itemId: '6', email: 'Due@X.org' }]), { email }));
    expect(summary).toMatchObject({ skippedBounced: 2, sent: 1 });
    expect(sentTo(email)).toEqual(['new@x.org']);
  });

  it('keeps skipping a person who reported an email as spam, whatever their address now', async () => {
    await bounce('1', 'old@x.org', 'complaint');
    const email = binding();
    expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ skippedBounced: 1, sent: 1 });
    expect(sentTo(email)).toEqual(['new@x.org']);
  });

  it('does not pause for a soft bounce', async () => {
    await bounce('1', 'due@x.org', 'soft');
    const email = binding();
    expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ skippedBounced: 0, sent: 2 });
  });

  it('still clears the label of a paused person who renewed', async () => {
    await bounce('3', 'renewed@x.org', 'hard');
    expect(await runStewardship(gate('on'), deps(monday()))).toMatchObject({ cleared: 1, skippedBounced: 0 });
  });

  it('sends nothing and holds the cursor when the pauses cannot be read', async () => {
    await bounce('1', 'due@x.org', 'hard');
    const email = binding();
    const logs = captureLogs();
    try {
      const summary = await runStewardship(gate('on'), deps(monday(), { email, db: failingDb(/FROM stewardship_bounces/) }));
      expect(summary).toMatchObject({ sent: 0, cleared: 1, deferred: 2, cursorAdvanced: false });
      expect(logs.events().some((e) => e.event === 'stewardship-pauses-read-failed')).toBe(true);
    } finally { logs.restore(); }
    expect(email.send).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });
});

describe('runStewardship', () => {
  it("keeps the provider's message id and a fingerprint of the address with each send, never the address", async () => {
    const email = { send: vi.fn(async (m: EmailMessageBuilder) => ({ messageId: `msg-${String(m.to)}` })) };
    await runStewardship(gate('on'), deps(monday(), { email }));
    const kept = (await env.DB.prepare('SELECT item_id, message_id, address_hash FROM stewardship_sends ORDER BY item_id').all<{ item_id: string; message_id: string; address_hash: string }>()).results;
    expect(kept.map((r) => [r.item_id, r.message_id])).toEqual([['1', 'msg-due@x.org'], ['4', 'msg-new@x.org']]);
    expect(kept[0]!.address_hash).toBe(await addressHash('secret', 'due@x.org'));
    expect(kept[1]!.address_hash).toBe(await addressHash('secret', 'NEW@x.org '));
    expect(JSON.stringify(kept.map((r) => r.address_hash))).not.toContain('@');
  });

  it('claims, sends once, records, labels and logs each planned email, and clears without D1', async () => {
    const m = monday();
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(m, { email }));
    expect(summary).toMatchObject({ outcome: 'done', people: 5, planned: 3, renewal: 1, welcome: 1, cleared: 1, skippedOptOut: 1, failed: 0, sent: 2, rejected: 0 });

    expect(sentTo(email)).toEqual(['due@x.org', 'new@x.org']);
    const [renewal, welcome] = email.send.mock.calls.map(([msg]) => msg);
    expect(renewal!.subject).toBe('Your Continued Support Makes Safer Streets Possible');
    expect(renewal!.from).toEqual({ email: 'membership@x.org', name: 'SVBC' });
    expect(renewal!.text).toContain('Dear Ada,');
    expect(renewal!.text).toContain('Dec 22, 2026');
    expect(renewal!.headers!['List-Unsubscribe']).toMatch(/^<https:\/\/email\.x\.org\/stewardship\/unsubscribe\?t=1\.[A-Za-z0-9_-]{43}&e=renewal-3-weeks>$/);
    expect(welcome!.subject).toBe('You’re Making a Difference—Welcome to SVBC!');
    expect(welcome!.text).toContain('$50.00');

    expect(m.writeLabel.mock.calls.map(([, w]) => [w.itemId, w.label])).toEqual([
      ['1', 'Renewal: 3 weeks before'],
      ['3', ''],
      ['4', 'Welcome: day after'],
    ]);
    expect(m.createTimelineItem.mock.calls.map(([e]) => e)).toEqual([
      { itemId: '1', customActivityId: 'activity-1', title: 'Your Continued Support Makes Safer Streets Possible', summary: 'Renewal: 3 weeks before', content: expect.stringContaining('Support active through: Dec 22, 2026') as string, timestamp: SENT_AT },
      { itemId: '4', customActivityId: 'activity-1', title: 'You’re Making a Difference—Welcome to SVBC!', summary: 'Welcome: day after', content: expect.stringContaining('Gift thanked for: $50.00') as string, timestamp: SENT_AT },
    ] satisfies TimelineEntry[]);
    const [entry] = m.createTimelineItem.mock.calls[0] as [TimelineEntry];
    expect(entry.content).toContain(`Copy version ${stewardshipCopy('renewal3Weeks').version}.`);
    expect(entry.content).toContain('<a href="https://email.x.org/stewardship/emails/renewal-3-weeks">See this email</a>');
    expect(entry.content).not.toContain('due@x.org');
    expect(await rows()).toEqual([
      { item_id: '1', stage: 'renewal3Weeks', cycle_key: '2026-12-22', state: 'written', attempts: 1, error: null },
      { item_id: '4', stage: 'welcomeDayAfter', cycle_key: '2026-11-30', state: 'written', attempts: 1, error: null },
    ]);
  });

  it('sends nothing on a second run the same day, even if the labels read back unchanged', async () => {
    const m = monday();
    await runStewardship(gate('on'), deps(m));
    const again = binding();
    expect(await runStewardship(gate('on'), deps(m, { email: again }))).toMatchObject({ sent: 0, planned: 0 });
    expect(again.send).not.toHaveBeenCalled();

    // The ledger holds even when the board doesn't show the label (a stale read, a staff edit).
    const stale = binding();
    expect(await runStewardship(gate('on'), deps(monday(), { email: stale }))).toMatchObject({ sent: 0 });
    expect(stale.send).not.toHaveBeenCalled();
  });

  it('marks a rejected send failed, writes no label for it, and carries on', async () => {
    const m = monday();
    const email = binding();
    email.send.mockRejectedValueOnce(sendError('E_VALIDATION_ERROR'));
    expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ rejected: 1, suppressed: 0, sent: 1, renewal: 0, welcome: 1 });
    expect(m.writeLabel.mock.calls.map(([, w]) => w.itemId)).toEqual(['3', '4']);
    expect(m.createTimelineItem.mock.calls.map(([e]) => e.itemId)).toEqual(['4']);
    // The code, then the provider's message with the address scrubbed: the code alone didn't say
    // why production's first run was rejected (2026-12-01).
    const row = (await rows())[0]!;
    expect(row).toMatchObject({ item_id: '1', state: 'failed', attempts: 1 });
    expect(row.error).toMatch(/^E_VALIDATION_ERROR: failed for <member [0-9a-f]{32}> \(E_VALIDATION_ERROR\)$/);
  });

  it('logs a rejected send with its message, the address scrubbed, and caps what it stores', async () => {
    const m = monday();
    const email = binding();
    email.send.mockRejectedValueOnce(Object.assign(new Error(`bad header for due@x.org ${'x'.repeat(600)}`), { code: 'E_VALIDATION_ERROR' }));
    const logs = captureLogs();
    try {
      await runStewardship(gate('on'), deps(m, { email }));
      const line = logs.lines().find((l) => l.includes('stewardship-send-rejected'))!;
      expect(JSON.parse(line)).toMatchObject({ error: 'E_VALIDATION_ERROR', message: expect.stringMatching(/^bad header for <member [0-9a-f]{32}> x+$/) });
      expect(logs.lines().join('\n')).not.toContain('due@x.org');
    } finally {
      logs.restore();
    }
    const stored = (await rows())[0]!.error as string;
    expect(stored.startsWith('E_VALIDATION_ERROR: bad header for <member ')).toBe(true);
    expect(stored.length).toBeLessThanOrEqual(500);
  });

  it('releases the claim and stops on a stop error, costing no attempt', async () => {
    const m = monday();
    const email = binding();
    email.send.mockRejectedValueOnce(sendError('E_DAILY_LIMIT_EXCEEDED'));
    expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ sent: 0, rejected: 0, deferred: 3 });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([]);
    expect(m.writeLabel).not.toHaveBeenCalled();

    const next = binding();
    expect(await runStewardship(gate('on'), deps(m, { email: next }))).toMatchObject({ sent: 2 });
    expect((await rows()).map((r) => [r.item_id, r.attempts])).toEqual([['1', 1], ['4', 1]]);
  });

  it('leaves an unknown failure pending, stops, and later reports it stuck without resending', async () => {
    const m = monday();
    const email = binding();
    email.send.mockRejectedValueOnce(new Error('connection reset'));
    expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ sent: 0, failed: 1, deferred: 2 });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([expect.objectContaining({ item_id: '1', state: 'pending' })]);
    expect(m.writeLabel).not.toHaveBeenCalled();

    // An hour on, the claim reads as stuck.
    await env.DB.prepare("UPDATE stewardship_sends SET created_at = '2026-01-01T00:00:00.000Z'").run();
    const logs = captureLogs();
    const next = binding();
    try {
      expect(await runStewardship(gate('on'), deps(m, { email: next }))).toMatchObject({ stuck: 1, sent: 1 });
      expect(sentTo(next)).toEqual(['new@x.org']);
      expect(logs.events().filter((e) => e.event === 'stewardship-stuck')).toEqual([
        expect.objectContaining({ itemId: '1', stage: 'renewal3Weeks' }),
      ]);
    } finally {
      logs.restore();
    }
    const later = binding();
    await runStewardship(gate('on'), deps(m, { email: later }));
    expect(later.send).not.toHaveBeenCalled();
  });

  it('leaves a send whose label write threw as sent, and repairs it next run without sending', async () => {
    const m = monday();
    m.writeLabel.mockRejectedValueOnce(new Error('bad'));
    const first = await runStewardship(gate('on'), deps(m));
    expect(first).toMatchObject({ sent: 2, repaired: 0 });
    expect((await rows()).map((r) => [r.item_id, r.state])).toEqual([['1', 'sent'], ['4', 'written']]);
    expect(m.createTimelineItem.mock.calls.map(([e]) => e.itemId)).toEqual(['4']);

    m.writeLabel.mockClear();
    m.createTimelineItem.mockClear();
    const next = binding();
    expect(await runStewardship(gate('on'), deps(m, { email: next }))).toMatchObject({ repaired: 1, sent: 0, planned: 0 });
    expect(next.send).not.toHaveBeenCalled();
    expect(m.writeLabel.mock.calls.map(([, w]) => [w.itemId, w.label])).toEqual([['1', 'Renewal: 3 weeks before']]);
    expect(m.createTimelineItem.mock.calls.map(([e]) => e)).toEqual([
      { itemId: '1', customActivityId: 'activity-1', title: 'Your Continued Support Makes Safer Streets Possible', summary: 'Renewal: 3 weeks before', content: expect.stringContaining(`Copy version ${stewardshipCopy('renewal3Weeks').version}.`) as string, timestamp: SENT_AT },
    ]);
    // A repair has no merge values to show.
    expect((m.createTimelineItem.mock.calls[0] as [TimelineEntry])[0].content).not.toContain('Support active through');
    expect((await rows()).map((r) => r.state)).toEqual(['written', 'written']);
  });

  it('leaves a send whose timeline write failed as sent, and a repair whose label write then fails as sent too', async () => {
    const m = monday();
    m.createTimelineItem.mockRejectedValueOnce(new Error('bad'));
    await runStewardship(gate('on'), deps(m));
    expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'sent' });
    m.writeLabel.mockRejectedValueOnce(new Error('bad'));
    expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ repaired: 0, sent: 0 });
    expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'sent' });
  });

  it('settles a repair whose People item is gone, and keeps any other failure owed', async () => {
    for (const code of ['InvalidItemIdException', 'ResourceNotFoundException']) {
      await env.DB.prepare('DELETE FROM stewardship_sends').run();
      const m = monday();
      m.writeLabel.mockRejectedValueOnce(new Error('bad'));
      await runStewardship(gate('on'), deps(m));
      expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'sent' });

      m.writeLabel.mockRejectedValueOnce(new MondayApiError('no such item', { code }));
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ gone: 1, repaired: 0, failed: 0 });
        expect(logs.events().filter((e) => e.event === 'stewardship-repair-gone')).toEqual([
          expect.objectContaining({ itemId: '1', stage: 'renewal3Weeks' }),
        ]);
      } finally {
        logs.restore();
      }
      expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'written' });
    }

    // The same code on the timeline write, after the label write just succeeded, is not gone:
    // the item existed a moment ago, so the row stays owed.
    await env.DB.prepare('DELETE FROM stewardship_sends').run();
    const t = monday();
    t.createTimelineItem.mockRejectedValueOnce(new Error('bad'));
    await runStewardship(gate('on'), deps(t));
    t.createTimelineItem.mockRejectedValueOnce(new MondayApiError('no such item', { code: 'InvalidItemIdException' }));
    expect(await runStewardship(gate('on'), deps(t))).toMatchObject({ gone: 0, repaired: 0, failed: 1 });
    expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'sent' });

    // Anything else (another code, an ambiguous write, a plain error) stays sent.
    for (const err of [
      new MondayApiError('denied', { code: 'UserUnauthorizedException' }),
      new AmbiguousWriteError('maybe', { code: 'InvalidItemIdException' }),
      Object.assign(new Error('x'), { code: 'InvalidItemIdException' }),
    ]) {
      await env.DB.prepare('DELETE FROM stewardship_sends').run();
      const m = monday();
      m.writeLabel.mockRejectedValueOnce(new Error('bad'));
      await runStewardship(gate('on'), deps(m));
      m.writeLabel.mockRejectedValueOnce(err);
      expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ gone: 0, repaired: 0, failed: 1 });
      expect((await rows())[0]).toMatchObject({ item_id: '1', state: 'sent' });
    }
  });

  it('stops at a Monday outage after a send, leaving it sent for the repair', async () => {
    const m = monday();
    m.writeLabel.mockRejectedValue(new Error('429'));
    const email = binding();
    expect(await runStewardship(gate('on'), deps(m, { email, isOutage: () => true }))).toMatchObject({ sent: 1, deferred: 2 });
    expect(email.send).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([expect.objectContaining({ item_id: '1', state: 'sent' })]);
  });

  it('under off, logs what it would send, writes only the cursor and leaves the binding alone', async () => {
    const m = monday();
    const email = binding();
    const { db, sql } = recordingDb();
    const logs = captureLogs();
    try {
      expect(await runStewardship(gate('off'), deps(m, { email, db }))).toMatchObject({ dryRun: true, renewal: 1, welcome: 1, cleared: 1, sent: 0, cursorAdvanced: true });
      expect(logs.events().filter((e) => e.event === 'stewardship-would-send').map((e) => [e.itemId, e.stage])).toEqual([
        ['1', 'renewal3Weeks'], ['4', 'welcomeDayAfter'],
      ]);
    } finally {
      logs.restore();
    }
    expect(email.send).not.toHaveBeenCalled();
    expect(m.writeLabel).not.toHaveBeenCalled();
    expect(m.createTimelineItem).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    // D1 under off: the two opt-out reads, then the cursor upsert; no repair, ledger or stuck read.
    expect(sql).toHaveLength(3);
    expect(sql[0]).toMatch(/FROM stewardship_unsubscribes/);
    expect(sql[1]).toMatch(/FROM stewardship_unsubscribes/);
    expect(sql[2]).toMatch(/INSERT INTO stewardship_state/);
    // D1 is read for open opt-outs; if it can't be, nothing goes, dry run or not, and the cursor stays.
    const throwing = { prepare: vi.fn(() => { throw new Error('no D1'); }) } as unknown as D1Database;
    const quiet = captureLogs();
    try {
      expect(await runStewardship(gate('off'), deps(monday(), { db: throwing }))).toMatchObject({ outcome: 'read-failed', cursorAdvanced: false });
    } finally {
      quiet.restore();
    }
  });

  it('finishes a saved opt-out: ticks the box, logs it on the timeline, and sends that person nothing', async () => {
    await recordUnsubscribe(env.DB, '1', 'renewal1Week', '2026-11-30T12:00:00.000Z');
    const m = monday();
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(m, { email }));
    expect(summary).toMatchObject({ unsubscribesApplied: 1, skippedOptOut: 2 });
    expect(m.setMemberEmailsOff).toHaveBeenCalledWith(settings, '1');
    expect(sentTo(email)).toEqual(['new@x.org']);
    expect(m.createTimelineItem.mock.calls[0]![0]).toMatchObject({
      itemId: '1', title: 'Unsubscribed from member emails', summary: 'From the “Renewal: 1 week before” email', timestamp: '2026-11-30T12:00:00.000Z',
    });
    const row = await env.DB.prepare('SELECT applied_at, logged_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('1').first<{ applied_at: string; logged_at: string }>();
    expect(row).toEqual({ applied_at: SENT_AT, logged_at: SENT_AT });
    // Done once: the next run has nothing to finish.
    m.setMemberEmailsOff.mockClear();
    expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ unsubscribesApplied: 0 });
    expect(m.setMemberEmailsOff).not.toHaveBeenCalled();
  });

  it('an opt-out whose Monday write fails does not use up the send budget', async () => {
    await recordUnsubscribe(env.DB, '1', null, '2026-11-30T12:00:00.000Z');
    const m = monday();
    m.setMemberEmailsOff = vi.fn(async () => { throw new Error('column not found on this board'); });
    const email = binding();
    const logs = captureLogs();
    try {
      // Budget 1: the stuck opt-out is tried and fails, and the one send due still goes.
      expect(await runStewardship(gate('on'), deps(m, { email, settings: { ...settings, maxSendsPerRun: 1 } }))).toMatchObject({ unsubscribesApplied: 0, failed: 1, sent: 1 });
    } finally {
      logs.restore();
    }
    expect(sentTo(email)).toEqual(['new@x.org']);
  });

  it('an opt-out stops mail to every People item with the same address', async () => {
    await recordUnsubscribe(env.DB, '1', null, '2026-11-30T12:00:00.000Z');
    // A second item for the same person: same address in another case, also due a renewal email.
    const twin: StewardshipPerson = { ...base, itemId: '7', email: 'Due@X.org' };
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(monday([...people, twin]), { email }));
    expect(sentTo(email)).toEqual(['new@x.org']);
    expect(summary.skippedOptOut).toBeGreaterThanOrEqual(2);
  });

  it('keeps an opt-out open, and still sends that person nothing, when Monday fails', async () => {
    await recordUnsubscribe(env.DB, '1', null, '2026-11-30T12:00:00.000Z');
    const m = monday();
    m.setMemberEmailsOff = vi.fn(async () => { throw new Error('down'); });
    const email = binding();
    const logs = captureLogs();
    try {
      expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ unsubscribesApplied: 0, failed: 1 });
    } finally {
      logs.restore();
    }
    expect(sentTo(email)).toEqual(['new@x.org']);
    const row = await env.DB.prepare('SELECT applied_at, logged_at FROM stewardship_unsubscribes WHERE item_id = ?1').bind('1').first();
    expect(row).toEqual({ applied_at: null, logged_at: null });
  });

  it('never retries a send to a suppressed address, and notes it on the timeline', async () => {
    const email = binding();
    email.send.mockRejectedValueOnce(sendError('E_RECIPIENT_SUPPRESSED'));
    const m = monday([base]);
    const logs = captureLogs();
    try {
      expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ rejected: 1, suppressed: 1, sent: 0 });
    } finally {
      logs.restore();
    }
    expect(m.createTimelineItem.mock.calls[0]![0]).toMatchObject({ itemId: '1', title: 'Not delivered: Your Continued Support Makes Safer Streets Possible' });
    expect(await rows()).toMatchObject([{ item_id: '1', state: 'failed', attempts: 3, error: expect.stringMatching(/^E_RECIPIENT_SUPPRESSED: /) }]);
    const again = binding();
    await runStewardship(gate('on'), deps(monday([base]), { email: again }));
    expect(again.send).not.toHaveBeenCalled();
  });

  it('skips an address that bounces', async () => {
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(monday([{ ...base, emailConsent: 'Cleaned' }]), { email }));
    expect(summary).toMatchObject({ skippedUndeliverable: 1, sent: 0 });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('credits the reminders when a person renews, once', async () => {
    const m = monday([{ ...base, itemId: '1' }]);
    await runStewardship(gate('on'), deps(m));
    // Renewed: Member Until moves on a year.
    const renewed = monday([{ ...base, itemId: '1', memberUntil: '2027-12-22', label: 'Renewal: 3 weeks before' }]);
    const summary = await runStewardship(gate('on'), deps(renewed));
    expect(summary).toMatchObject({ cleared: 1, renewedAfterReminder: 1 });
    expect(renewed.createTimelineItem.mock.calls[0]![0]).toMatchObject({ itemId: '1', title: 'Renewed after a reminder', summary: 'Last reminder: Renewal: 3 weeks before' });
    const row = await env.DB.prepare('SELECT renewed_at FROM stewardship_sends WHERE item_id = ?1').bind('1').first<{ renewed_at: string | null }>();
    expect(row?.renewed_at).toBe(SENT_AT);
  });

  it('records the copy version each email was sent with', async () => {
    await runStewardship(gate('on'), deps(monday()));
    const versions = (await env.DB.prepare('SELECT stage, copy_version FROM stewardship_sends ORDER BY item_id').all<{ stage: 'renewal3Weeks' | 'welcomeDayAfter'; copy_version: string }>()).results;
    for (const v of versions) expect(v.copy_version).toBe(stewardshipCopy(v.stage).version);
  });

  it('skips the day under hold', async () => {
    const held = monday();
    const email = binding();
    expect((await runStewardship(gate('hold'), deps(held, { email }))).outcome).toBe('skipped');
    expect(held.readPeople).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('sends nothing without the unsubscribe secret', async () => {
    const m = monday();
    const email = binding();
    const logs = captureLogs();
    try {
      expect((await runStewardship(gate('on'), deps(m, { email, unsubscribeSecret: '' }))).outcome).toBe('skipped');
      expect(logs.events().filter((e) => e.event === 'stewardship-no-secret')).toHaveLength(1);
    } finally {
      logs.restore();
    }
    expect(email.send).not.toHaveBeenCalled();
    expect(m.writeLabel).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it('is off without settings, and writes nothing on a failed read', async () => {
    expect((await runStewardship(gate('on'), deps(monday(), { settings: null }))).outcome).toBe('disabled');
    const m = monday();
    m.readPeople = vi.fn(async () => { throw new Error('boom'); });
    expect((await runStewardship(gate('on'), deps(m))).outcome).toBe('read-failed');
    expect(m.writeLabel).not.toHaveBeenCalled();
  });

  it('sends at most maxSendsPerRun', async () => {
    const email = binding();
    expect(await runStewardship(gate('on'), deps(monday(), { email, settings: { ...settings, maxSendsPerRun: 1 } }))).toMatchObject({ renewal: 1, sent: 1, cleared: 1, deferred: 1 });
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('does nothing but open opt-outs and log stewardship-sending-off when send is false', async () => {
    const m = monday();
    const email = binding();
    const logs = captureLogs();
    try {
      const summary = await runStewardship(gate('on'), deps(m, { email, settings: { ...settings, send: false } }));
      expect(summary).toMatchObject({ outcome: 'sending-off', sent: 0, cleared: 0, repaired: 0 });
      expect(logs.events().map((e) => e.event)).toEqual(['stewardship-sending-off']);
    } finally {
      logs.restore();
    }
    expect(m.readPeople).not.toHaveBeenCalled();
    expect(m.writeLabel).not.toHaveBeenCalled();
    expect(m.createTimelineItem).not.toHaveBeenCalled();
    expect(email.send).not.toHaveBeenCalled();
  });

  it('takes repairs out of the same maxSendsPerRun budget before sending', async () => {
    const m = monday();
    m.writeLabel.mockRejectedValueOnce(new Error('bad'));
    await runStewardship(gate('on'), deps(m)); // item 1 left sent, item 4 written
    expect((await rows()).map((r) => r.state)).toEqual(['sent', 'written']);

    // One more new member on the next run: items 4 (already claimed) and 6 are planned sends.
    const m2 = monday([...people, { ...base, itemId: '6', email: 'six@x.org', memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' }]);
    m2.writeLabel.mockClear();
    const email = binding();
    // Budget 1: the repair takes it, so nothing is sent and the send waits.
    expect(await runStewardship(gate('on'), deps(m2, { email, settings: { ...settings, maxSendsPerRun: 1 } })))
      .toMatchObject({ repaired: 1, sent: 0, cleared: 1, deferred: 2 });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('under the cap, sends an on-time email before a late one', async () => {
    // Late: renewal 1 week before Member Until 12-05 was due 11-28, before today less catchUpDays.
    // It comes first on the board; the on-time renewal (due today) still goes first.
    const late: StewardshipPerson = { ...base, itemId: '8', email: 'late@x.org', memberUntil: '2026-12-05' };
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(monday([late, base]), { email, settings: { ...settings, maxSendsPerRun: 1 } }));
    expect(summary).toMatchObject({ sent: 1, deferred: 1, late: 0 });
    expect(sentTo(email)).toEqual(['due@x.org']);
  });

  it('runs every clear whatever the send cap, and caps only the sends', async () => {
    const m = monday([
      { ...base, itemId: '3', email: 'renewed@x.org', memberUntil: '2027-12-01', label: 'Renewal: day of' },
      { ...base, itemId: '7', email: 'renewed2@x.org', memberUntil: '2027-12-01', label: 'Renewal: 1 week before' },
      base,
      { ...base, itemId: '4', email: 'new@x.org', memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' },
    ]);
    const email = binding();
    expect(await runStewardship(gate('on'), deps(m, { email, settings: { ...settings, maxSendsPerRun: 1 } })))
      .toMatchObject({ cleared: 2, sent: 1, deferred: 1 });
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  it('counts a failed clear and carries on', async () => {
    const m = monday();
    m.writeLabel.mockImplementation(async (_s, w) => { if (w.label === '') throw new Error('bad'); });
    expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ failed: 1, cleared: 0, sent: 2 });
  });

  it('logs item ids, stages and counts, never an address', async () => {
    const m = monday();
    m.writeLabel.mockRejectedValueOnce(new Error('could not write due@x.org'));
    const email = binding();
    email.send
      .mockResolvedValueOnce({ messageId: 'm' })
      .mockRejectedValueOnce(sendError('E_RECIPIENT_SUPPRESSED'));
    const logs = captureLogs();
    try {
      await runStewardship(gate('on'), deps(m, { email }));
      await env.DB.prepare("UPDATE stewardship_sends SET state = 'pending', created_at = '2026-01-01T00:00:00.000Z'").run();
      await runStewardship(gate('on'), deps(m, { email }));
      await runStewardship(gate('off'), deps(m, { email }));
      expect(logs.lines().length).toBeGreaterThan(0);
      expect(logs.lines().join('\n')).not.toContain('@');
    } finally {
      logs.restore();
    }
    expect((await rows()).find((r) => r.item_id === '4')?.error).toMatch(/^E_RECIPIENT_SUPPRESSED: /);
  });

  it('sends a lapsed email end to end: claim, send, label, timeline entry', async () => {
    const lapsed: StewardshipPerson = { ...base, itemId: '9', email: 'lapsed@x.org', membershipStatus: 'Lapsed', memberUntil: '2026-11-24' };
    const m = monday([lapsed]);
    const email = binding();
    const summary = await runStewardship(gate('on'), deps(m, { email }));
    expect(summary).toMatchObject({ planned: 1, lapsed: 1, renewal: 0, sent: 1, failed: 0 });
    expect(sentTo(email)).toEqual(['lapsed@x.org']);
    const [msg] = email.send.mock.calls.map(([x]) => x);
    expect(msg!.subject).toBe('We Miss You on the Road—Renew Your Support of SVBC');
    expect(msg!.text).toContain('Nov 24, 2026');
    expect(m.writeLabel.mock.calls.map(([, w]) => [w.itemId, w.label])).toEqual([['9', 'Lapsed: 1 week after']]);
    expect(m.createTimelineItem.mock.calls.map(([e]) => e)).toEqual([
      {
        itemId: '9', customActivityId: 'activity-1', title: 'We Miss You on the Road—Renew Your Support of SVBC', summary: 'Lapsed: 1 week after',
        content: '<p>Your SVBC membership ended on Nov 24, 2026. Renew today to keep safer streets moving forward.</p>'
          + '<p>Gift thanked for: $50.00<br>Membership ended: Nov 24, 2026</p>'
          + `<p>Copy version ${stewardshipCopy('lapsed').version}. <a href="https://email.x.org/stewardship/emails/lapsed">See this email</a></p>`,
        timestamp: SENT_AT,
      },
    ] satisfies TimelineEntry[]);
    expect(await rows()).toEqual([{ item_id: '9', stage: 'lapsed', cycle_key: '2026-11-24', state: 'written', attempts: 1, error: null }]);
  });

  it('applies the saved opt-outs and the Cleaned skip to the lapsed email', async () => {
    const lapsed: StewardshipPerson = { ...base, itemId: '9', email: 'lapsed@x.org', membershipStatus: 'Lapsed', memberUntil: '2026-11-24' };
    await recordUnsubscribe(env.DB, '9', 'renewalDayOf', '2026-11-30T12:00:00.000Z');
    const email = binding();
    const m = monday([lapsed, { ...lapsed, itemId: '10', email: 'cleaned@x.org', emailConsent: 'Cleaned' }]);
    // The opt-out is saved in D1 but not yet ticked on People: Monday is down for it.
    m.setMemberEmailsOff = vi.fn(async () => { throw new Error('down'); });
    expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ skippedOptOut: 1, skippedUndeliverable: 1, lapsed: 0, sent: 0 });
    expect(email.send).not.toHaveBeenCalled();
  });

  it('credits the lapsed email when the person renews', async () => {
    const lapsed: StewardshipPerson = { ...base, itemId: '9', email: 'lapsed@x.org', membershipStatus: 'Lapsed', memberUntil: '2026-11-24' };
    await runStewardship(gate('on'), deps(monday([lapsed])));
    const renewed = monday([{ ...lapsed, membershipStatus: 'Active', memberUntil: '2027-12-01', label: 'Lapsed: 1 week after' }]);
    expect(await runStewardship(gate('on'), deps(renewed))).toMatchObject({ cleared: 1, renewedAfterReminder: 1 });
    expect(renewed.createTimelineItem.mock.calls[0]![0]).toMatchObject({ itemId: '9', title: 'Renewed after a reminder', summary: 'Last reminder: Lapsed: 1 week after' });
    const row = await env.DB.prepare('SELECT renewed_at FROM stewardship_sends WHERE item_id = ?1').bind('9').first<{ renewed_at: string | null }>();
    expect(row?.renewed_at).toBe(SENT_AT);
  });

  it('never counts the lapsed email late, though it ignores the catch-up window', async () => {
    // Member Until 11-10: lapsed due 11-17, two weeks before today less catchUpDays.
    const lapsed: StewardshipPerson = { ...base, itemId: '9', email: 'lapsed@x.org', membershipStatus: 'Lapsed', memberUntil: '2026-11-10' };
    const email = binding();
    expect(await runStewardship(gate('on'), deps(monday([lapsed]), { email }))).toMatchObject({ sent: 1, late: 0 });
    expect(sentTo(email)).toEqual(['lapsed@x.org']);
  });

  describe('a configured label missing from the board', () => {
    const lapsed: StewardshipPerson = { ...base, itemId: '9', email: 'lapsed@x.org', membershipStatus: 'Lapsed', memberUntil: '2026-11-24' };
    const without = (...missing: string[]) => vi.fn(async (s: StewardshipConfig) => Object.values(s.plan.labels).filter((l) => !missing.includes(l)));

    it('sends no lapsed email without the lapsed label, sends the rest and still advances the cursor', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const m = monday([base, lapsed]);
      m.readLabels = without('Lapsed: 1 week after');
      const email = binding();
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({
          sent: 1, renewal: 1, lapsed: 0, skippedLabelMissing: 1, deferred: 0, cursorAdvanced: true,
        });
        expect(logs.events().filter((e) => e.event === 'stewardship-label-missing')).toEqual([expect.objectContaining({ stage: 'lapsed' })]);
        expect(logs.lines().join('\n')).not.toContain('@');
      } finally {
        logs.restore();
      }
      expect(sentTo(email)).toEqual(['due@x.org']);
      expect((await rows()).map((r) => r.item_id)).toEqual(['1']);
      expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
    });

    it('defers a reminder whose label is missing, holding the cursor, and sends the others', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const m = monday();
      m.readLabels = without('Renewal: 3 weeks before');
      const email = binding();
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({
          sent: 1, welcome: 1, renewal: 0, cleared: 1, skippedLabelMissing: 1, deferred: 1, cursorAdvanced: false,
        });
      } finally {
        logs.restore();
      }
      expect(sentTo(email)).toEqual(['new@x.org']);
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-30');

      // Once the label is on the board, the next run sends it.
      m.readLabels = without();
      const next = binding();
      expect(await runStewardship(gate('on'), deps(m, { email: next }))).toMatchObject({ sent: 1, skippedLabelMissing: 0, cursorAdvanced: true });
      expect(sentTo(next)).toEqual(['due@x.org']);
    });

    it('skips a repair whose label is missing without spending the send budget', async () => {
      await env.DB.prepare(
        `INSERT INTO stewardship_sends (item_id, stage, cycle_key, state, attempts, created_at, sent_at) VALUES ('9', 'lapsed', '2026-11-24', 'sent', 1, ?1, ?1)`,
      ).bind(SENT_AT).run();
      const m = monday([base]);
      m.readLabels = without('Lapsed: 1 week after');
      const email = binding();
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m, { email, settings: { ...settings, maxSendsPerRun: 1 } }))).toMatchObject({ repaired: 0, failed: 0, sent: 1 });
      } finally {
        logs.restore();
      }
      expect(sentTo(email)).toEqual(['due@x.org']);
      expect(m.writeLabel.mock.calls.map(([, w]) => w.itemId)).toEqual(['1']);
      expect((await rows()).find((r) => r.item_id === '9')).toMatchObject({ state: 'sent' });
    });

    it('holds back would-sends under off too', async () => {
      const m = monday([base, lapsed]);
      m.readLabels = without('Lapsed: 1 week after');
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('off'), deps(m))).toMatchObject({ dryRun: true, renewal: 1, lapsed: 0, skippedLabelMissing: 1, cursorAdvanced: true });
      } finally {
        logs.restore();
      }
    });

    it('on a failed label read, logs it and runs as before', async () => {
      const m = monday([base, lapsed]);
      m.readLabels = vi.fn(async () => { throw new Error('boom'); });
      const email = binding();
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m, { email }))).toMatchObject({ sent: 2, renewal: 1, lapsed: 1, skippedLabelMissing: 0, cursorAdvanced: true });
        expect(logs.events().filter((e) => e.event === 'stewardship-labels-read-failed')).toEqual([expect.objectContaining({ error: 'Error' })]);
      } finally {
        logs.restore();
      }
    });
  });

  describe('the cursor', () => {
    // Reminders a month ahead of Member Until: this person's day-of reminder fell due 2026-11-20.
    const early: StewardshipConfig = { ...settings, plan: { ...settings.plan, renewalMonthsEarly: 1 } };
    const dueNov20: StewardshipPerson = { ...base, itemId: '8', email: 'nov20@x.org', memberUntil: '2026-12-20' };

    it('plans from catchUpFrom on the first run and advances the cursor', async () => {
      const email = binding();
      const summary = await runStewardship(gate('on'), deps(monday([dueNov20]), { email, settings: early }));
      expect(summary).toMatchObject({ outcome: 'done', sent: 1, renewal: 1, windowFrom: '2026-11-01', late: 1, cursorAdvanced: true });
      expect(sentTo(email)).toEqual(['nov20@x.org']);
      expect(await rows()).toEqual([expect.objectContaining({ item_id: '8', stage: 'renewalDayOf', cycle_key: '2026-12-20', state: 'written' })]);
      expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
    });

    it('plans from the day after the cursor', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-25', 'x');
      const email = binding();
      const summary = await runStewardship(gate('on'), deps(monday([dueNov20]), { email, settings: early }));
      expect(summary).toMatchObject({ planned: 0, sent: 0, late: 0, windowFrom: '2026-11-26', cursorAdvanced: true });
      expect(email.send).not.toHaveBeenCalled();
      expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
    });

    it('never looks back less than catchUpDays', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      expect(await runStewardship(gate('on'), deps(monday()))).toMatchObject({ windowFrom: '2026-11-29', sent: 2, late: 0, cursorAdvanced: true });
    });

    it('keeps the cursor when the send cap defers anyone', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const summary = await runStewardship(gate('on'), deps(monday(), { settings: { ...settings, maxSendsPerRun: 1 } }));
      expect(summary).toMatchObject({ sent: 1, deferred: 1, cursorAdvanced: false });
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-30');
    });

    it('keeps the cursor after a rejected send that a later run will retry', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const email = binding();
      email.send.mockRejectedValueOnce(sendError('E_DELIVERY_FAILED'));
      expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ rejected: 1, sent: 1, deferred: 0, cursorAdvanced: false });
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-30');
    });

    it("a suppressed send doesn't hold the cursor", async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const email = binding();
      email.send.mockRejectedValueOnce(sendError('E_RECIPIENT_SUPPRESSED'));
      expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ rejected: 1, suppressed: 1, sent: 1, deferred: 0, cursorAdvanced: true });
    });

    it('keeps the cursor after a send of unknown outcome stops the run', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      const email = binding();
      email.send.mockRejectedValueOnce(new Error('connection reset'));
      expect(await runStewardship(gate('on'), deps(monday(), { email }))).toMatchObject({ failed: 1, deferred: 2, cursorAdvanced: false });
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-30');
    });

    it('keeps the cursor on hold, send: false and a failed People read', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-30', 'x');
      expect(await runStewardship(gate('hold'), deps(monday()))).toMatchObject({ outcome: 'skipped', cursorAdvanced: false });
      expect(await runStewardship(gate('on'), deps(monday(), { settings: { ...settings, send: false } }))).toMatchObject({ outcome: 'sending-off', cursorAdvanced: false });
      const m = monday();
      m.readPeople = vi.fn(async () => { throw new Error('boom'); });
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ outcome: 'read-failed', cursorAdvanced: false });
      } finally {
        logs.restore();
      }
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-30');
    });

    it('under off advances the cursor and writes no other table', async () => {
      // A cursor that, read, would widen the window: under off it isn't read.
      await advanceLastGoodDay(env.DB, '2026-11-10', 'x');
      const { db, sql } = recordingDb();
      const email = binding();
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('off'), deps(monday(), { db, email }))).toMatchObject({ dryRun: true, windowFrom: '2026-11-29', cursorAdvanced: true });
      } finally {
        logs.restore();
      }
      // The two open-opt-out reads (nothing open here), then the cursor upsert: the only write.
      expect(sql).toHaveLength(3);
      expect(sql.slice(0, 2).every((q) => /^\s*SELECT [^;]* FROM stewardship_unsubscribes/.test(q))).toBe(true);
      expect(sql[2]).toMatch(/^\s*INSERT INTO stewardship_state/);
      expect(email.send).not.toHaveBeenCalled();
      expect(await rows()).toEqual([]);
      expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
    });

    it('under off advances the cursor even when the cap defers would-sends', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-10', 'x');
      const logs = captureLogs();
      try {
        expect(await runStewardship(gate('off'), deps(monday(), { settings: { ...settings, maxSendsPerRun: 1 } })))
          .toMatchObject({ dryRun: true, renewal: 1, welcome: 0, deferred: 1, cursorAdvanced: true });
      } finally {
        logs.restore();
      }
      expect(await readLastGoodDay(env.DB)).toBe('2026-12-01');
    });

    it('on a cursor read failure, plans the normal window and keeps the cursor', async () => {
      await advanceLastGoodDay(env.DB, '2026-11-10', 'x');
      const logs = captureLogs();
      try {
        const summary = await runStewardship(gate('on'), deps(monday([dueNov20]), { settings: early, db: failingDb(/SELECT value FROM stewardship_state/) }));
        expect(summary).toMatchObject({ windowFrom: '2026-11-29', sent: 0, cursorAdvanced: false });
        expect(logs.events().filter((e) => e.event === 'stewardship-cursor-read-failed')).toHaveLength(1);
      } finally {
        logs.restore();
      }
      expect(await readLastGoodDay(env.DB)).toBe('2026-11-10');
    });

    it('logs windowFrom, late and cursorAdvanced on stewardship-run', async () => {
      const logs = captureLogs();
      try {
        await runStewardship(gate('on'), deps(monday([dueNov20]), { settings: early }));
        expect(logs.events().find((e) => e.event === 'stewardship-run')).toMatchObject({ windowFrom: '2026-11-01', late: 1, cursorAdvanced: true });
      } finally {
        logs.restore();
      }
    });
  });

  describe('late welcomes', () => {
    // Joined 2026-11-10: welcome 1 was due 11-11, welcome 2 falls due today, 2026-12-01.
    const joined: StewardshipPerson = { ...base, memberType: 'New', memberSince: '2026-11-10', memberUntil: '2027-11-10', label: 'Welcome: day after' };
    const seedWelcome = (itemId: string, createdAt: string) => env.DB.prepare(
      `INSERT INTO stewardship_sends (item_id, stage, cycle_key, state, attempts, created_at) VALUES (?1, 'welcomeDayAfter', '2026-11-10', 'written', 1, ?2)`,
    ).bind(itemId, createdAt).run();

    it('sends no welcome 2 to someone whose welcome 1 was claimed late', async () => {
      // Claimed 6 days after Member Since, past 1 + catchUpDays = 3; the other on its due date.
      await seedWelcome('21', '2026-11-16T18:00:00.000Z');
      await seedWelcome('22', '2026-11-11T18:00:00.000Z');
      const email = binding();
      const summary = await runStewardship(gate('on'), deps(monday([
        { ...joined, itemId: '21', email: 'late@x.org' },
        { ...joined, itemId: '22', email: 'ontime@x.org' },
      ]), { email }));
      expect(summary).toMatchObject({ welcome: 1, sent: 1 });
      expect(sentTo(email)).toEqual(['ontime@x.org']);
    });

    it('reads the claim date in SVBC time and allows up to 1 + catchUpDays days', async () => {
      // 2026-11-14T06:00Z is still 11-13 in Pacific time: exactly 1 + catchUpDays days, so on time.
      await seedWelcome('23', '2026-11-14T06:00:00.000Z');
      const email = binding();
      expect(await runStewardship(gate('on'), deps(monday([{ ...joined, itemId: '23', email: 'edge@x.org' }]), { email }))).toMatchObject({ sent: 1 });
    });

    it('on a failed ledger read, holds back every welcome 2 and keeps the cursor', async () => {
      await seedWelcome('21', '2026-11-16T18:00:00.000Z');
      const email = binding();
      const logs = captureLogs();
      try {
        const summary = await runStewardship(gate('on'), deps(monday([{ ...joined, itemId: '21', email: 'late@x.org' }, base]), { email, db: failingDb(/stage = 'welcomeDayAfter'/) }));
        expect(summary).toMatchObject({ sent: 1, welcome: 0, renewal: 1, deferred: 1, cursorAdvanced: false });
        expect(sentTo(email)).toEqual(['due@x.org']);
        expect(logs.events().filter((e) => e.event === 'stewardship-welcome-read-failed')).toHaveLength(1);
      } finally {
        logs.restore();
      }
    });
  });

  it('sends to the sandbox sink, never the person, through the sandbox binding', async () => {
    const inner = binding();
    const sandboxSettings = { ...settings, email: { ...settings.email, sandboxSink: 'sandbox@x.org' } };
    const wrapped = stewardshipEmailBinding('sandbox', inner as unknown as SendEmail, sandboxSettings);
    expect(await runStewardship(gate('on', 'sandbox'), deps(monday(), { email: wrapped, settings: sandboxSettings }))).toMatchObject({ sent: 2 });
    expect(sentTo(inner)).toEqual(['sandbox@x.org', 'sandbox@x.org']);
    expect(inner.send.mock.calls[0]![0].headers![SANDBOX_ORIGINAL_RECIPIENT_HEADER]).toBe('due@x.org');
  });
});

describe('stewardshipEmailBinding', () => {
  it('passes the binding through in production and refuses a sandbox with no sink', () => {
    const inner = binding() as unknown as SendEmail;
    expect(stewardshipEmailBinding('production', inner, settings)).toBe(inner);
    expect(() => stewardshipEmailBinding('sandbox', inner, settings)).toThrow(/sandboxSink/);
  });
});

describe('emailValues', () => {
  const write: StewardshipWrite = {
    itemId: '1', email: 'a@x.org', label: 'Welcome: day after', kind: 'welcome', stage: 'welcomeDayAfter', cycleKey: '2026-11-30', due: '2026-12-01',
    firstName: '', lastGiftAmount: '1250', memberUntil: '2027-11-30',
  };
  it('formats the merge values, a blank first name included', () => {
    expect(emailValues(write)).toEqual({ firstName: '', lastGiftAmount: '$1,250.00', memberUntil: 'Nov 30, 2027' });
  });
  it('is null for a welcome with no gift or a renewal with no Member Until', () => {
    expect(emailValues({ ...write, lastGiftAmount: '0' })).toBeNull();
    expect(emailValues({ ...write, kind: 'renewal', stage: 'renewal3Weeks', memberUntil: '' })).toBeNull();
    expect(emailValues({ ...write, kind: 'renewal', stage: 'renewal3Weeks', lastGiftAmount: '' })).not.toBeNull();
    // The lapsed email is a renewal: it names Member Until.
    expect(emailValues({ ...write, kind: 'renewal', stage: 'lapsed', memberUntil: '' })).toBeNull();
    expect(emailValues({ ...write, kind: 'renewal', stage: 'lapsed', memberUntil: '2026-11-10' })).toMatchObject({ memberUntil: 'Nov 10, 2026' });
  });
  it('is null for a lapsed email with no gift, which it names', () => {
    expect(emailValues({ ...write, kind: 'renewal', stage: 'lapsed', memberUntil: '2026-11-10', lastGiftAmount: '' })).toBeNull();
    expect(emailValues({ ...write, kind: 'renewal', stage: 'lapsed', memberUntil: '2026-11-10', lastGiftAmount: '0' })).toBeNull();
  });
});

describe('createStewardshipMonday', () => {
  const ids = Object.values(settings.columns);
  const row = (id: string, values: Record<string, string>) => ({
    id, column_values: ids.map((col) => ({ id: col, text: values[col] ?? '', ...(col === 'email' ? { email: values.email ?? '' } : {}) })),
  });

  it('reads every page into people', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ boards: [{ items_page: { cursor: 'c1', items: [row('1', { email: 'a@x.org', first: 'Ada', ms: 'Active', recurring: 'v', until: '2026-12-22', gift: '50' })] } }] })
      .mockResolvedValueOnce({ next_items_page: { cursor: null, items: [row('2', { dns: 'v', off: 'v', label: 'Renewal: day of' })] } });
    const out = await createStewardshipMonday(request as unknown as GraphQLRequest).readPeople(settings);
    expect(out).toEqual([
      { ...base, itemId: '1', email: 'a@x.org', firstName: 'Ada', membershipTier: '', memberType: '', memberSince: '', hasActiveRecurringGift: true, emailConsent: '' },
      { ...base, itemId: '2', email: '', firstName: '', memberEmailsOff: true, label: 'Renewal: day of', membershipStatus: '', membershipTier: '', memberType: '', memberSince: '', memberUntil: '', doNotSolicit: true, lastGiftAmount: '', emailConsent: '' },
    ]);
  });

  it('reads Last Gift Date when its column is configured', async () => {
    const withDate: StewardshipConfig = { ...settings, columns: { ...settings.columns, lastGiftDate: 'giftdate' } };
    const item = { id: '1', column_values: [...row('1', {}).column_values, { id: 'giftdate', text: '2027-01-15' }] };
    const request = vi.fn().mockResolvedValueOnce({ boards: [{ items_page: { cursor: null, items: [item] } }] });
    const out = await createStewardshipMonday(request as unknown as GraphQLRequest).readPeople(withDate);
    expect(out[0]?.lastGiftDate).toBe('2027-01-15');
    expect((request.mock.calls[0]![1] as { columnIds: string[] }).columnIds).toContain('giftdate');
  });

  it('fails loudly on a mistyped column id', async () => {
    const request = vi.fn().mockResolvedValueOnce({ boards: [{ items_page: { cursor: null, items: [{ id: '1', column_values: [] }] } }] });
    await expect(createStewardshipMonday(request as unknown as GraphQLRequest).readPeople(settings)).rejects.toThrow('has no column');
  });

  it('sets a label by its text, and clears with an empty string', async () => {
    const request = vi.fn(async () => ({}));
    const m = createStewardshipMonday(request as unknown as GraphQLRequest);
    await m.writeLabel(settings, { itemId: '9', label: 'Renewal: day of' });
    await m.writeLabel(settings, { itemId: '9', label: '' });
    const vars = request.mock.calls.map((c) => (c as unknown[])[1] as { v: string });
    expect(JSON.parse(vars[0]!.v)).toEqual({ label: { label: 'Renewal: day of' } });
    expect(JSON.parse(vars[1]!.v)).toEqual({ label: '' });
  });

  it('creates a timeline entry, never retried into a duplicate', async () => {
    const request = vi.fn(async () => ({ create_timeline_item: { id: 't1' } }));
    const entry: TimelineEntry = { itemId: '9', customActivityId: 'a', title: 'Subject', summary: 'Welcome: day after', content: '', timestamp: SENT_AT };
    expect(await createStewardshipMonday(request as unknown as GraphQLRequest).createTimelineItem(entry)).toBe('t1');
    const [query, vars, options] = request.mock.calls[0] as unknown as [string, TimelineEntry, { idempotent?: boolean }];
    expect(query).toContain('create_timeline_item');
    expect(vars).toEqual(entry);
    expect(options).toEqual({ idempotent: false });
  });

  it('reads the Stewardship Email column\'s labels from settings_str', async () => {
    const request = vi.fn(async () => ({ boards: [{ columns: [{ settings_str: JSON.stringify({ labels: { 0: 'Welcome: day after', 5: 'Lapsed: 1 week after' }, labels_colors: {} }) }] }] }));
    expect(await createStewardshipMonday(request as unknown as GraphQLRequest).readLabels(settings)).toEqual(['Welcome: day after', 'Lapsed: 1 week after']);
    const [query, vars] = request.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(query).toContain('settings_str');
    expect(vars).toEqual({ b: [100], c: ['label'] });
  });

  it('reads labels from an array shape too: strings, {label} or {name}', async () => {
    const settingsStr = JSON.stringify({ labels: ['Welcome: day after', { id: 1, label: 'Renewal: day of' }, { id: 2, name: 'Lapsed: 1 week after' }, { id: 3 }, ''] });
    const request = vi.fn(async () => ({ boards: [{ columns: [{ settings_str: settingsStr }] }] }));
    expect(await createStewardshipMonday(request as unknown as GraphQLRequest).readLabels(settings)).toEqual(['Welcome: day after', 'Renewal: day of', 'Lapsed: 1 week after']);
  });

  it('fails loudly when the label column or its settings are missing', async () => {
    const none = vi.fn(async () => ({ boards: [{ columns: [] }] }));
    await expect(createStewardshipMonday(none as unknown as GraphQLRequest).readLabels(settings)).rejects.toThrow('has no column');
    const bad = vi.fn(async () => ({ boards: [{ columns: [{ settings_str: 'not json' }] }] }));
    await expect(createStewardshipMonday(bad as unknown as GraphQLRequest).readLabels(settings)).rejects.toThrow();
  });

  it('ticks the Member Emails Off checkbox', async () => {
    const request = vi.fn(async () => ({}));
    await createStewardshipMonday(request as unknown as GraphQLRequest).setMemberEmailsOff(settings, '9');
    expect(request).toHaveBeenCalledTimes(1);
    const [query, vars] = request.mock.calls[0] as unknown as [string, { b: number; i: string; v: string }];
    expect(query).toContain('change_multiple_column_values');
    expect(vars.b).toBe(100);
    expect(vars.i).toBe('9');
    expect(JSON.parse(vars.v)).toEqual({ off: { checked: 'true' } });
  });

  it('setMemberEmailsOn clears the checkbox with null', async () => {
    const request = vi.fn(async () => ({ change_multiple_column_values: { id: '9' } }));
    await createStewardshipMonday(request as unknown as GraphQLRequest).setMemberEmailsOn(settings, '9');
    const [query, vars] = request.mock.calls[0] as unknown as [string, { b: number; i: string; v: string }];
    expect(query).toContain('change_multiple_column_values');
    expect(vars).toMatchObject({ b: 100, i: '9' });
    expect(JSON.parse(vars.v)).toEqual({ off: null });
  });

  it.each([['v', true], ['', false], [null, false]] as const)('readMemberEmailsOff reads the checkbox text %j as %s', async (text, expected) => {
    const request = vi.fn(async () => ({ items: [{ column_values: [{ id: 'off', text }] }] }));
    expect(await createStewardshipMonday(request as unknown as GraphQLRequest).readMemberEmailsOff(settings, '9')).toBe(expected);
    const [, vars] = request.mock.calls[0] as unknown as [string, { i: string[]; c: string[] }];
    expect(vars).toEqual({ i: ['9'], c: ['off'] });
  });

  it('readMemberEmailsOff throws when the person is not readable', async () => {
    const request = vi.fn(async () => ({ items: [] }));
    await expect(createStewardshipMonday(request as unknown as GraphQLRequest).readMemberEmailsOff(settings, '9')).rejects.toThrow('not readable');
  });
});

describe('the footer link', () => {
  const ONE_CLICK = /^<https:\/\/email\.x\.org\/stewardship\/unsubscribe\?t=1\.[A-Za-z0-9_-]{43}&e=renewal-3-weeks>$/;

  it('goes to the portal when preferencesBaseUrl is set, while one-click keeps the unsubscribe page', async () => {
    const email = binding();
    await runStewardship(gate('on'), deps(monday(), { email, settings: { ...settings, email: { ...settings.email, preferencesBaseUrl: 'https://member.x.org' } } }));
    const renewal = email.send.mock.calls[0]![0] as unknown as { html: string; headers: Record<string, string> };
    expect(renewal.html).toMatch(/href="https:\/\/member\.x\.org\/email-settings\?lang=en&amp;t=1\.[A-Za-z0-9_-]{43}&amp;e=renewal-3-weeks"[^>]*>Unsubscribe from member emails</);
    expect(renewal.html).not.toContain('/stewardship/unsubscribe');
    expect(renewal.headers['List-Unsubscribe']).toMatch(ONE_CLICK);
  });

  it.each([undefined, null])('is the unsubscribe page when preferencesBaseUrl is %s', async (value) => {
    const email = binding();
    await runStewardship(gate('on'), deps(monday(), { email, settings: { ...settings, email: { ...settings.email, preferencesBaseUrl: value } } }));
    const renewal = email.send.mock.calls[0]![0] as unknown as { html: string; headers: Record<string, string> };
    expect(renewal.html).toMatch(/href="https:\/\/email\.x\.org\/stewardship\/unsubscribe\?t=1\.[A-Za-z0-9_-]{43}&amp;e=renewal-3-weeks"/);
    expect(renewal.html).not.toContain('email-settings');
    expect(renewal.headers['List-Unsubscribe']).toMatch(ONE_CLICK);
  });
});

describe('unsubscribeEntry', () => {
  const row = { itemId: '5', stage: null, requestedAt: '2026-12-01T10:00:00.000Z', appliedAt: null, loggedAt: null };

  it('says a link opt-out came from an unsubscribe link, with how to undo it', () => {
    const entry = unsubscribeEntry(settings, { ...row, source: 'link' });
    expect(entry).toMatchObject({ itemId: '5', customActivityId: 'activity-1', title: 'Unsubscribed from member emails', summary: 'From an unsubscribe link', timestamp: row.requestedAt });
    expect(entry.content).toContain('To undo, untick Member Emails Off.');
  });

  it('says a portal opt-out was made in the member portal', () => {
    const entry = unsubscribeEntry(settings, { ...row, source: 'portal' });
    expect(entry.summary).toBe('Turned member emails off in the member portal');
    expect(entry.content).toContain('in the member portal');
    expect(entry.content).not.toContain('unsubscribe link');
  });

  it('leaves out the undo line when asked (the person has already turned them back on)', () => {
    expect(unsubscribeEntry(settings, { ...row, source: 'link' }, { undoHint: false }).content).not.toContain('To undo');
  });
});
