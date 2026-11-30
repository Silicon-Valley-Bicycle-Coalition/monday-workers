import { describe, it, expect, vi } from 'vitest';
import { createStewardshipMonday, runStewardship, type StewardshipMonday } from './run';
import type { StewardshipPerson } from './plan';
import type { StewardshipConfig } from '../types';
import type { BatchSkipContext } from '../writeSwitch';
import type { WriteMode } from '../flags';
import type { GraphQLRequest } from '../consent/sources';

const settings: StewardshipConfig = {
  boardId: 100,
  columns: {
    email: 'email', label: 'label', membershipStatus: 'ms', membershipTier: 'tier', memberType: 'type',
    memberSince: 'since', memberUntil: 'until', hasActiveRecurringGift: 'recurring', doNotSolicit: 'dns', lastGiftAmount: 'gift',
    firstName: 'first', memberEmailsOff: 'off',
  },
  plan: {
    labels: {
      welcomeDayAfter: 'Welcome: day after', welcome3Weeks: 'Welcome: 3 weeks',
      renewal3Weeks: 'Renewal: 3 weeks before', renewal1Week: 'Renewal: 1 week before', renewalDayOf: 'Renewal: day of',
    },
    activeStatusValue: 'Active', lifetimeTierValue: 'Lifetime', newMemberTypeValue: 'New', catchUpDays: 2, renewalMonthsEarly: 0,
  },
  email: {
    from: 'membership@x.org', fromName: 'SVBC', replyTo: 'membership@x.org', unsubscribeBaseUrl: 'https://email.x.org', sandboxSink: null,
  },
  maxSendsPerRun: 10,
};
const gate = (mode: WriteMode): BatchSkipContext => ({ worker: 'mailchimp-sync', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });
// 2026-12-01 09:00 Pacific.
const now = () => new Date('2026-12-01T17:00:00Z');

const base: StewardshipPerson = {
  itemId: '1', email: 'due@x.org', firstName: 'Ada', memberEmailsOff: false, label: '', membershipStatus: 'Active', membershipTier: 'Member', memberType: 'Continuing',
  memberSince: '2025-12-22', memberUntil: '2026-12-22', hasActiveRecurringGift: false, doNotSolicit: false, lastGiftAmount: '50',
};
const people: StewardshipPerson[] = [
  base,                                                                                      // renewal, 3 weeks
  { ...base, itemId: '2', email: 'optout@x.org', memberEmailsOff: true },                                         // renewal, opted out
  { ...base, itemId: '3', email: 'renewed@x.org', memberUntil: '2027-12-01', label: 'Renewal: day of' }, // clear
  { ...base, itemId: '4', email: 'new@x.org', memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' }, // welcome
  { ...base, itemId: '5', email: 'quiet@x.org', memberUntil: '2027-06-01' },                 // nothing
];
const monday = (): StewardshipMonday & { writeLabel: ReturnType<typeof vi.fn> } => ({
  readPeople: vi.fn(async () => people),
  writeLabel: vi.fn(async () => undefined),
  setMemberEmailsOff: vi.fn(async () => undefined),
});
const deps = (m: StewardshipMonday, extra = {}) => ({
  settings, monday: m, isOutage: () => false, now, ...extra,
});

describe('runStewardship', () => {
  it('sets due labels, clears renewed ones, and leaves out Member Emails Off', async () => {
    const m = monday();
    const summary = await runStewardship(gate('on'), deps(m));
    expect(summary).toMatchObject({ outcome: 'done', people: 5, planned: 3, renewal: 1, welcome: 1, cleared: 1, skippedOptOut: 1, failed: 0 });
    expect(m.writeLabel.mock.calls.map(([, w]) => [w.itemId, w.label])).toEqual([
      ['1', 'Renewal: 3 weeks before'],
      ['3', ''],
      ['4', 'Welcome: day after'],
    ]);
  });

  it('skips people with no gift, and logs how many without saying who', async () => {
    const m = monday();
    m.readPeople = vi.fn(async () => people.map((p) => ({ ...p, lastGiftAmount: '' })));
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const summary = await runStewardship(gate('on'), deps(m));
      expect(summary).toMatchObject({ people: 5, planned: 1, renewal: 0, welcome: 0, cleared: 1, skippedNoGift: 3 });
      expect(m.writeLabel.mock.calls.map(([, w]) => [w.itemId, w.label])).toEqual([['3', '']]);
      const lines = logged.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>);
      expect(lines.find((l) => l.event === 'stewardship-run')).toMatchObject({ skippedNoGift: 3 });
      expect(JSON.stringify(lines)).not.toContain('@');
      expect(lines.filter((l) => 'itemId' in l).map((l) => l.itemId)).toEqual(['3']);
    } finally {
      logged.mockRestore();
    }
  });

  it('writes nothing under off, and skips the day under hold', async () => {
    const dry = monday();
    expect(await runStewardship(gate('off'), deps(dry))).toMatchObject({ dryRun: true, renewal: 1, welcome: 1, cleared: 1 });
    expect(dry.writeLabel).not.toHaveBeenCalled();
    const held = monday();
    expect((await runStewardship(gate('hold'), deps(held))).outcome).toBe('skipped');
    expect(held.readPeople).not.toHaveBeenCalled();
  });

  it('is off without settings, and writes nothing on a failed read', async () => {
    expect((await runStewardship(gate('on'), deps(monday(), { settings: null }))).outcome).toBe('disabled');
    const m = monday();
    m.readPeople = vi.fn(async () => { throw new Error('boom'); });
    expect((await runStewardship(gate('on'), deps(m))).outcome).toBe('read-failed');
    expect(m.writeLabel).not.toHaveBeenCalled();
  });

  it('caps writes per run and stops at an outage', async () => {
    expect(await runStewardship(gate('on'), deps(monday(), { settings: { ...settings, maxSendsPerRun: 1 } }))).toMatchObject({ renewal: 1, deferred: 2 });
    const m = monday();
    m.writeLabel = vi.fn(async () => { throw new Error('429'); });
    expect(await runStewardship(gate('on'), deps(m, { isOutage: () => true }))).toMatchObject({ renewal: 0, deferred: 3 });
  });

  it('counts a non-outage failure and carries on', async () => {
    const m = monday();
    m.writeLabel = vi.fn().mockRejectedValueOnce(new Error('bad')).mockResolvedValue(undefined);
    expect(await runStewardship(gate('on'), deps(m))).toMatchObject({ failed: 1, cleared: 1, welcome: 1 });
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
      { ...base, itemId: '1', email: 'a@x.org', firstName: 'Ada', membershipTier: '', memberType: '', memberSince: '', hasActiveRecurringGift: true },
      { ...base, itemId: '2', email: '', firstName: '', memberEmailsOff: true, label: 'Renewal: day of', membershipStatus: '', membershipTier: '', memberType: '', memberSince: '', memberUntil: '', doNotSolicit: true, lastGiftAmount: '' },
    ]);
  });

  it('fails loudly on a mistyped column id', async () => {
    const request = vi.fn().mockResolvedValueOnce({ boards: [{ items_page: { cursor: null, items: [{ id: '1', column_values: [] }] } }] });
    await expect(createStewardshipMonday(request as unknown as GraphQLRequest).readPeople(settings)).rejects.toThrow('has no column');
  });

  it('sets a label by its text, and clears with an empty string', async () => {
    const request = vi.fn(async () => ({}));
    const m = createStewardshipMonday(request as unknown as GraphQLRequest);
    await m.writeLabel(settings, { itemId: '9', email: 'a', label: 'Renewal: day of', kind: 'renewal', stage: 'renewalDayOf', cycleKey: '2026-12-22', firstName: '', lastGiftAmount: '50', memberUntil: '2026-12-22' });
    await m.writeLabel(settings, { itemId: '9', email: 'a', label: '', kind: 'clear', stage: null, cycleKey: '', firstName: '', lastGiftAmount: '', memberUntil: '' });
    const vars = request.mock.calls.map((c) => (c as unknown[])[1] as { v: string });
    expect(JSON.parse(vars[0]!.v)).toEqual({ label: { label: 'Renewal: day of' } });
    expect(JSON.parse(vars[1]!.v)).toEqual({ label: '' });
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
});
