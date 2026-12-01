import { describe, it, expect, vi, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import { state, turnOff, turnOn, type TurnOffDeps } from './memberEmails';
import { memberEmailsDeps } from './memberEmailsDeps';
import { markUnsubscribeApplied, openUnsubscribesFor, recordUnsubscribe } from '../db/stewardshipUnsubscribes';
import type { StewardshipConfig } from '../types';
import type { WriteMode } from '../flags';

function offDeps(over: { mode?: WriteMode; record?: () => Promise<void>; write?: () => Promise<void> } = {}) {
  const deps = {
    recordUnsubscribe: vi.fn(over.record ?? (async () => undefined)),
    markApplied: vi.fn(async () => undefined),
    setMemberEmailsOff: vi.fn(over.write ?? (async () => undefined)),
    writeMode: async () => over.mode ?? 'on',
    log: vi.fn(),
  } satisfies TurnOffDeps;
  return deps;
}

describe('turnOff', () => {
  it('saves the row with its source, ticks the box and marks it applied', async () => {
    const deps = offDeps();
    expect(await turnOff(deps, '42', 'renewal1Week', 'portal')).toBe('saved');
    expect(deps.recordUnsubscribe).toHaveBeenCalledWith('42', 'renewal1Week', 'portal');
    expect(deps.setMemberEmailsOff).toHaveBeenCalledTimes(1);
    expect(deps.setMemberEmailsOff).toHaveBeenCalledWith('42');
    expect(deps.markApplied).toHaveBeenCalledWith('42');
    expect(deps.log).toHaveBeenCalledWith('log', 'unsubscribed', { itemId: '42', stage: 'renewal1Week', mode: 'on', source: 'portal' });
  });

  it.each(['hold', 'unknown'] as const)('under %s saves the row and leaves Monday alone', async (mode) => {
    const deps = offDeps({ mode });
    expect(await turnOff(deps, '42', null, 'link')).toBe('saved');
    expect(deps.recordUnsubscribe).toHaveBeenCalledTimes(1);
    expect(deps.setMemberEmailsOff).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('warn', 'saved-held', expect.objectContaining({ itemId: '42', mode }));
  });

  it('under off still ticks the box: an opt-out is never dropped because sending is off', async () => {
    const deps = offDeps({ mode: 'off' });
    expect(await turnOff(deps, '42', null, 'link')).toBe('saved');
    expect(deps.setMemberEmailsOff).toHaveBeenCalledTimes(1);
  });

  it('is saved when Monday fails, with the tick left to the daily run', async () => {
    const deps = offDeps({ write: async () => { throw new TypeError('monday down'); } });
    expect(await turnOff(deps, '42', null, 'link')).toBe('saved');
    expect(deps.markApplied).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('warn', 'saved-write-deferred', expect.objectContaining({ itemId: '42', error: 'TypeError' }));
  });

  it('rejects when the row cannot be saved, and never calls Monday', async () => {
    const deps = offDeps({ record: async () => { throw new Error('d1 down'); } });
    await expect(turnOff(deps, '42', null, 'link')).rejects.toThrow('d1 down');
    expect(deps.setMemberEmailsOff).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith('error', 'record-failed', expect.objectContaining({ itemId: '42' }));
  });

  it('is saved even when marking the row applied fails', async () => {
    const deps = offDeps();
    deps.markApplied.mockRejectedValueOnce(new Error('d1 blip'));
    expect(await turnOff(deps, '42', null, 'link')).toBe('saved');
    expect(deps.log).toHaveBeenCalledWith('warn', 'mark-applied-failed', expect.objectContaining({ itemId: '42' }));
  });
});

// Only the fields the wiring reads.
const settings = { boardId: 100, columns: { memberEmailsOff: 'off' }, timelineActivityId: 'activity-1' } as unknown as StewardshipConfig;
const NOW = '2026-12-02T09:00:00.000Z';

function wired(over: { mode?: WriteMode; ticked?: boolean } = {}) {
  const calls: string[] = [];
  const monday = {
    setMemberEmailsOff: vi.fn(async () => { calls.push('off'); }),
    setMemberEmailsOn: vi.fn(async () => { calls.push('on'); }),
    readMemberEmailsOff: vi.fn(async () => over.ticked ?? false),
    createTimelineItem: vi.fn(async (entry: { title: string }) => { calls.push(`entry:${entry.title}`); return 'tl-1'; }),
  };
  let mode: WriteMode = over.mode ?? 'on';
  // Each read is a millisecond later, as real calls are: an opt-out's key includes its time.
  let tick = 0;
  const deps = memberEmailsDeps({ db: env.DB, settings, monday, writeMode: async () => mode, log: vi.fn(), now: () => new Date(Date.parse(NOW) + tick++) });
  return { deps, monday, calls, setMode: (m: WriteMode) => { mode = m; } };
}

const BACK_ON = 'Turned member emails back on';
const rows = (itemId: string) =>
  env.DB.prepare('SELECT requested_at, applied_at, logged_at FROM stewardship_unsubscribes WHERE item_id = ?1 ORDER BY requested_at').bind(itemId).all<{ applied_at: string | null; logged_at: string | null }>().then((r) => r.results);

describe('turnOn', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
  });

  it.each(['hold', 'unknown', 'off'] as const)('under %s changes nothing and is held', async (mode) => {
    await recordUnsubscribe(env.DB, '7', null, '2026-12-01T10:00:00.000Z');
    const { deps, monday } = wired({ mode });
    expect(await turnOn(deps, '7')).toBe('held');
    expect(monday.setMemberEmailsOn).not.toHaveBeenCalled();
    expect(monday.createTimelineItem).not.toHaveBeenCalled();
    expect(await rows('7')).toMatchObject([{ applied_at: null, logged_at: null }]);
  });

  it('finishes open opt-outs first, then unticks and records it, in that order', async () => {
    // One applied but not yet on the timeline, one not applied at all.
    await recordUnsubscribe(env.DB, '7', 'renewal1Week', '2026-12-01T10:00:00.000Z');
    await markUnsubscribeApplied(env.DB, '7', '2026-12-01T10:00:01.000Z');
    await env.DB.prepare(`INSERT INTO stewardship_unsubscribes (item_id, requested_at, source) VALUES ('7', '2026-12-01T11:00:00.000Z', 'portal')`).run();
    const { deps, monday, calls } = wired();

    expect(await turnOn(deps, '7')).toBe('on');

    expect(calls).toEqual(['entry:Unsubscribed from member emails', 'off', 'entry:Unsubscribed from member emails', 'on', `entry:${BACK_ON}`]);
    const entries = monday.createTimelineItem.mock.calls.map(([e]) => e as unknown as { itemId: string; customActivityId: string; content: string; summary: string; timestamp: string });
    expect(entries[0]!.content).not.toContain('To undo');
    expect(entries[1]!.summary).toBe('Turned member emails off in the member portal');
    expect(entries[2]).toMatchObject({ itemId: '7', customActivityId: 'activity-1', summary: 'In the member portal' });
    expect(entries[2]!.timestamp.startsWith('2026-12-02T09:00:00')).toBe(true);
    expect(monday.setMemberEmailsOn).toHaveBeenCalledWith(settings, '7');
    expect((await rows('7')).every((r) => r.applied_at !== null && r.logged_at !== null)).toBe(true);
  });

  it('is held when the untick fails, and a retry writes no opt-out entry twice', async () => {
    await recordUnsubscribe(env.DB, '7', null, '2026-12-01T10:00:00.000Z');
    const { deps, monday } = wired();
    monday.setMemberEmailsOn.mockRejectedValueOnce(new Error('monday down'));

    expect(await turnOn(deps, '7')).toBe('held');
    expect(await turnOn(deps, '7')).toBe('on');

    const titles = monday.createTimelineItem.mock.calls.map(([e]) => (e as { title: string }).title);
    expect(titles).toEqual(['Unsubscribed from member emails', BACK_ON]);
  });

  it('off, on, off again leaves one open row and three timeline entries so far', async () => {
    const { deps, monday } = wired();
    await turnOff(deps, '7', null, 'link');
    expect(await turnOn(deps, '7')).toBe('on');
    await turnOff(deps, '7', null, 'link');

    expect(await openUnsubscribesFor(env.DB, '7')).toHaveLength(1);
    expect(await rows('7')).toHaveLength(2);
    // Off (finished by turnOn), back on; the second off's entry is the daily run's.
    expect(monday.createTimelineItem).toHaveBeenCalledTimes(2);
    expect(monday.setMemberEmailsOff).toHaveBeenCalledTimes(2);
  });
});

describe('state', () => {
  beforeEach(async () => {
    await env.DB.prepare('DELETE FROM stewardship_unsubscribes').run();
  });

  it('is off while an opt-out is not yet ticked, without asking Monday', async () => {
    await recordUnsubscribe(env.DB, '7', null, '2026-12-01T10:00:00.000Z');
    const { deps, monday } = wired({ ticked: false });
    expect(await state(deps, '7')).toEqual({ off: true });
    expect(monday.readMemberEmailsOff).not.toHaveBeenCalled();
  });

  it.each([true, false])('otherwise is the People checkbox (%s)', async (ticked) => {
    const { deps, monday } = wired({ ticked });
    expect(await state(deps, '7')).toEqual({ off: ticked });
    expect(monday.readMemberEmailsOff).toHaveBeenCalledWith(settings, '7');
  });

  it('rejects when Monday cannot be read', async () => {
    const { deps, monday } = wired();
    monday.readMemberEmailsOff.mockRejectedValueOnce(new Error('monday down'));
    await expect(state(deps, '7')).rejects.toThrow('monday down');
  });
});
