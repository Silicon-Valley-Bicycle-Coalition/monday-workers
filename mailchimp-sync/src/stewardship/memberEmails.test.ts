import { describe, it, expect, vi } from 'vitest';
import { turnOff, type TurnOffDeps } from './memberEmails';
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
