import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { consumeEmailEvents, type BounceDeps } from './bounces';
import { addressHash } from './addressHash';
import { stewardshipCopy } from './copy';
import { claimSend, markSent, type SendKey } from '../db/stewardshipSends';
import { AmbiguousWriteError, MondayApiError } from '../monday/graphql';
import productionConfig from '../../config/svbc.json';
import { validateConfig } from '../config';
import type { BatchSkipContext } from '../writeSwitch';
import type { WriteMode } from '../flags';
import type { TimelineEntry } from '../journeyLog/monday';

const settings = validateConfig(productionConfig).stewardship!;
const FROM = settings.email.from;
const SECRET = 'secret';
const SENT_AT = '2026-12-01T23:33:15.000Z';
const EVENT_AT = '2026-12-01T23:33:17.132Z';
const gate = (mode: WriteMode): BatchSkipContext => ({ worker: 'mailchimp-sync', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });
const key: SendKey = { itemId: '13432263664', stage: 'renewalDayOf', cycleKey: '2026-12-28' };

async function sent(k: SendKey, messageId: string | null, address: string, at = SENT_AT) {
  await claimSend(env.DB, k, at);
  await markSent(env.DB, k, at, 'v1', { messageId, addressHash: await addressHash(SECRET, address) });
}
const bounced = (over: Record<string, unknown> = {}, bounce: Record<string, unknown> = { type: 'hard', classification: 'permanent_failure', reason: '550 5.1.1 User unknown' }) => ({
  type: 'cf.email.sending.message.bounced',
  source: { type: 'email.sending', zoneId: 'z', domain: 'bikesiliconvalley.org' },
  payload: {
    eventId: 'ev-1', messageId: 'msg-1', sender: FROM, recipient: 'gone@example.com', subject: 'x', terminal: true,
    delivery: { status: 'bounced', smtpStatusCode: '550', smtpResponse: '550 5.1.1 User unknown' }, bounce, ...over,
  },
  metadata: { accountId: 'a', eventSubscriptionId: 's', eventSchemaVersion: 1, eventTimestamp: EVENT_AT },
});
const complained = (over: Record<string, unknown> = {}) => ({
  type: 'cf.email.sending.message.complained',
  payload: { eventId: 'ev-c', messageId: 'msg-1', sender: FROM, recipient: 'gone@example.com', terminal: true, delivery: { status: 'complained' }, complaint: { type: 'abuse' }, ...over },
  metadata: { eventTimestamp: EVENT_AT },
});
const message = (body: unknown, attempts = 1) => ({ id: 'q1', timestamp: new Date(), body, attempts, ack: vi.fn(), retry: vi.fn() });
const fakeMonday = () => ({ createTimelineItem: vi.fn(async (_entry: TimelineEntry) => 'tl-1') });
const deps = (monday = fakeMonday(), extra: Partial<BounceDeps> = {}): BounceDeps => ({
  settings, db: env.DB, monday, secret: SECRET, isOutage: () => false, now: () => new Date('2026-12-01T23:34:00.000Z'), ...extra,
});
const bounceRows = async () => (await env.DB.prepare('SELECT * FROM stewardship_bounces ORDER BY event_id').all<Record<string, unknown>>()).results;
const run = (messages: ReturnType<typeof message>[], d: BounceDeps, mode: WriteMode = 'on') =>
  consumeEmailEvents(messages as unknown as readonly Message<unknown>[], d, gate(mode));

function captureLogs() {
  const spies = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  return { lines: () => spies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line))), restore: () => spies.forEach((spy) => spy.mockRestore()) };
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM stewardship_sends').run();
  await env.DB.prepare('DELETE FROM stewardship_bounces').run();
});

describe('consumeEmailEvents', () => {
  it('matches a hard bounce by message id, records it and writes a Not delivered entry', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const m = message(bounced());
    await run([m], deps(monday));
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect(m.retry).not.toHaveBeenCalled();
    expect(await bounceRows()).toEqual([{
      event_id: 'ev-1', item_id: key.itemId, stage: 'renewalDayOf', cycle_key: '2026-12-28', address_hash: await addressHash(SECRET, 'gone@example.com'),
      kind: 'hard', reason: '550 5.1.1 User unknown', bounced_at: EVENT_AT, written_at: '2026-12-01T23:34:00.000Z',
    }]);
    const { subject, sequence } = stewardshipCopy('renewalDayOf');
    expect(monday.createTimelineItem).toHaveBeenCalledTimes(1);
    expect(monday.createTimelineItem.mock.calls[0]![0]).toEqual({
      itemId: key.itemId, customActivityId: settings.timelineActivityId, title: `Not delivered: ${subject}`, summary: sequence, timestamp: EVENT_AT,
      content: '<p>Not delivered: the email bounced (550 5.1.1 User unknown). Member emails to this address are paused. Check the address with the person; when Personal Email is corrected on People, emails resume.</p>',
    });
  });

  it("falls back to the recipient's fingerprint when the message id matches nothing", async () => {
    await sent(key, '<other-form@bikesiliconvalley.org>', 'Gone@Example.com', '2026-11-29T23:00:00.000Z');
    const m = message(bounced({ messageId: '0101018f-msg-unknown' }));
    await run([m], deps());
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect((await bounceRows()).map((r) => [r.item_id, r.kind])).toEqual([[key.itemId, 'hard']]);
  });

  it("ignores another sender's event on the same domain", async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const m = message(bounced({ sender: 'noreply@bikesiliconvalley.org' }));
    await run([m], deps(monday));
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect(await bounceRows()).toEqual([]);
    expect(monday.createTimelineItem).not.toHaveBeenCalled();
  });

  it('accepts the sender in "Name <address>" form and any case', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    await run([message(bounced({ sender: `"Silicon Valley Bicycle Coalition" <${FROM.toUpperCase()}>` }))], deps());
    expect(await bounceRows()).toHaveLength(1);
  });

  it('writes one entry for an event delivered twice', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const [first, second] = [message(bounced()), message(bounced())];
    await run([first], deps(monday));
    await run([second], deps(monday));
    expect(monday.createTimelineItem).toHaveBeenCalledTimes(1);
    expect(second.ack).toHaveBeenCalledTimes(1);
    expect(await bounceRows()).toHaveLength(1);
  });

  it('records a spam complaint as its own kind', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    await run([message(complained())], deps(monday));
    expect((await bounceRows())[0]).toMatchObject({ event_id: 'ev-c', kind: 'complaint', reason: null });
    const entry = monday.createTimelineItem.mock.calls[0]![0];
    expect(entry.title).toBe(`Reported as spam: ${stewardshipCopy('renewalDayOf').subject}`);
    expect(entry.content).toBe('<p>The person reported this email as spam. Member emails to them are stopped.</p>');
  });

  it('records a soft bounce as soft, with wording that promises nothing is paused', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    await run([message(bounced({}, { type: 'soft', reason: '452 4.2.2 Mailbox full' }))], deps(monday));
    expect((await bounceRows())[0]).toMatchObject({ kind: 'soft', reason: '452 4.2.2 Mailbox full' });
    expect(monday.createTimelineItem.mock.calls[0]![0].content)
      .toBe('<p>Not delivered: the email bounced after several tries (452 4.2.2 Mailbox full). This may be temporary; later emails will still be sent.</p>');
  });

  it('treats an unknown bounce type as soft, and leaves out a missing reason', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    await run([message(bounced({ delivery: { status: 'bounced' } }, { type: 'transient' }))], deps(monday));
    expect((await bounceRows())[0]).toMatchObject({ kind: 'soft', reason: null });
    expect(monday.createTimelineItem.mock.calls[0]![0].content).toContain('bounced after several tries. This may be temporary');
  });

  it('retries an unmatched event twice (it can beat the ledger write), then drops it', async () => {
    const early = message(bounced(), 1);
    const last = message(bounced(), 3);
    const logs = captureLogs();
    try {
      await run([early, last], deps());
      expect(early.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
      expect(early.ack).not.toHaveBeenCalled();
      expect(last.ack).toHaveBeenCalledTimes(1);
      expect(logs.lines().some((l) => l.includes('stewardship-bounce-unmatched') && l.includes('ev-1'))).toBe(true);
    } finally { logs.restore(); }
    expect(await bounceRows()).toEqual([]);
  });

  it('does not match a send older than the window by fingerprint', async () => {
    await sent(key, null, 'gone@example.com', '2026-11-20T00:00:00.000Z');
    const m = message(bounced({ messageId: 'nope' }), 3);
    await run([m], deps());
    expect(await bounceRows()).toEqual([]);
  });

  it('logs the key names, never the values, of an event it cannot parse', async () => {
    const logs = captureLogs();
    try {
      const m = message({ type: 'cf.email.sending.message.bounced', payload: { sender: FROM, recipient: 'gone@example.com', id: 'x' } });
      await run([m], deps());
      expect(m.ack).toHaveBeenCalledTimes(1);
      const line = logs.lines().find((l) => l.includes('stewardship-bounce-unparsed'))!;
      expect(line).toContain('recipient');
      expect(line).not.toContain('gone@example.com');
    } finally { logs.restore(); }
  });

  it('acks other event types and bodies that are not events', async () => {
    const messages = [message({ type: 'cf.email.sending.message.delivered', payload: { eventId: 'd', sender: FROM } }), message('nonsense'), message(null)];
    await run(messages, deps());
    for (const m of messages) expect(m.ack).toHaveBeenCalledTimes(1);
  });

  it('under off records the bounce (it only stops mail) but writes nothing to Monday', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const m = message(bounced());
    await run([m], deps(monday), 'off');
    expect(m.ack).toHaveBeenCalledTimes(1);
    expect(monday.createTimelineItem).not.toHaveBeenCalled();
    expect((await bounceRows())[0]).toMatchObject({ kind: 'hard', written_at: null });
  });

  it.each(['hold', 'unknown'] as const)('under %s retries without touching D1 or Monday', async (mode) => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const m = message(bounced(), 2);
    await run([m], deps(monday), mode);
    expect(m.retry).toHaveBeenCalledWith({ delaySeconds: 120 });
    expect(monday.createTimelineItem).not.toHaveBeenCalled();
    expect(await bounceRows()).toEqual([]);
  });

  it('keeps the record and retries when the Monday write fails; the retry writes the entry', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = { createTimelineItem: vi.fn().mockRejectedValueOnce(new MondayApiError('rate limited', { httpStatus: 429, retryAfterSeconds: 300 })).mockResolvedValue('tl-1') };
    const logs = captureLogs();
    try {
      const first = message(bounced());
      await run([first], deps(monday));
      expect(first.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
      expect(first.ack).not.toHaveBeenCalled();
      expect((await bounceRows())[0]).toMatchObject({ written_at: null });
      const second = message(bounced(), 2);
      await run([second], deps(monday));
      expect(second.ack).toHaveBeenCalledTimes(1);
      expect((await bounceRows())[0]!.written_at).not.toBeNull();
    } finally { logs.restore(); }
  });

  it('never stores or logs an address, including one inside the SMTP response', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const logs = captureLogs();
    try {
      await run([message(bounced({}, { type: 'hard', reason: '554 30 Sorry, your message to gone@example.com cannot be delivered.' }))], deps(monday));
      expect(JSON.stringify(await bounceRows())).not.toContain('@');
      expect(logs.lines().join('\n')).not.toContain('@');
      expect(monday.createTimelineItem.mock.calls[0]![0].content).not.toContain('gone@example.com');
    } finally { logs.restore(); }
  });

  it('logs an event of a handled type that names no sender, instead of dropping it silently', async () => {
    const logs = captureLogs();
    try {
      const body = bounced();
      delete (body.payload as Record<string, unknown>).sender;
      const m = message(body);
      await run([m], deps());
      expect(m.ack).toHaveBeenCalledTimes(1);
      expect(logs.lines().some((l) => l.includes('stewardship-bounce-unparsed') && l.includes('eventId'))).toBe(true);
    } finally { logs.restore(); }
  });

  it('reads the bounce type whatever its case, and logs a type it does not know', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const logs = captureLogs();
    try {
      await run([message(bounced({ eventId: 'ev-upper' }, { type: 'HARD', reason: 'x' }))], deps());
      await run([message(bounced({ eventId: 'ev-odd' }, { type: 'transient', reason: 'x' }))], deps());
      expect((await bounceRows()).map((r) => [r.event_id, r.kind])).toEqual([['ev-odd', 'soft'], ['ev-upper', 'hard']]);
      const odd = logs.lines().filter((l) => l.includes('stewardship-bounce-unknown-type'));
      expect(odd).toHaveLength(1);
      expect(odd[0]).toContain('transient');
    } finally { logs.restore(); }
  });

  it('writes one entry even when recording that it was written fails', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = fakeMonday();
    const db = { prepare: (q: string) => { if (/UPDATE stewardship_bounces/.test(q)) throw new Error('D1 is down'); return env.DB.prepare(q); } } as unknown as D1Database;
    const logs = captureLogs();
    try {
      const m = message(bounced());
      await run([m], deps(monday, { db }));
      expect(m.ack).toHaveBeenCalledTimes(1);
      expect(m.retry).not.toHaveBeenCalled();
      expect(monday.createTimelineItem).toHaveBeenCalledTimes(1);
      expect(logs.lines().some((l) => l.includes('stewardship-bounce-written-unrecorded'))).toBe(true);
    } finally { logs.restore(); }
  });

  it('does not retry a timeline write that may have gone through', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const monday = { createTimelineItem: vi.fn().mockRejectedValue(new AmbiguousWriteError('timed out')) };
    const logs = captureLogs();
    try {
      const m = message(bounced());
      await run([m], deps(monday));
      expect(m.ack).toHaveBeenCalledTimes(1);
      expect(m.retry).not.toHaveBeenCalled();
      expect((await bounceRows())[0]!.written_at).not.toBeNull();
      expect(logs.lines().some((l) => l.includes('stewardship-bounce-write-unknown'))).toBe(true);
    } finally { logs.restore(); }
  });

  it('takes a mailbox name out of the reason when it is not a whole address', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    await run([message(bounced({}, { type: 'hard', reason: '550 5.1.1 <jdoe>: user unknown; jdoe@[192.0.2.1] rejected' }))], deps());
    expect((await bounceRows())[0]!.reason).toBe('550 5.1.1 [address]: user unknown; [address] rejected');
  });

  it('scrubs a very long, hostile reason quickly and keeps it capped', async () => {
    await sent(key, 'msg-1', 'gone@example.com');
    const started = Date.now();
    await run([message(bounced({}, { type: 'hard', reason: `${'!'.repeat(200_000)}${'!@['.repeat(50_000)} jdoe@[192.0.2.1]` }))], deps());
    expect(Date.now() - started).toBeLessThan(2000);
    const reason = String((await bounceRows())[0]!.reason);
    expect(reason.length).toBeLessThanOrEqual(400);
    expect(reason).not.toContain('jdoe');
  });

  it('does nothing when stewardship is not configured', async () => {
    const m = message(bounced());
    await run([m], deps(fakeMonday(), { settings: null }));
    expect(m.ack).toHaveBeenCalledTimes(1);
  });
});
