import { describe, it, expect, vi, afterEach } from 'vitest';
import { markTexted, writeEventStatus } from './statusWrites';
import sandbox from '../config/sandbox.json';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function captureMonday() {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { ok: { id: '1' } } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return () => JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as { variables: Record<string, string> };
}

describe('writeEventStatus', () => {
  it('writes the Sent label', async () => {
    const body = captureMonday();
    await writeEventStatus(sandbox.event, async () => 't', 9, 'sent');
    expect(body().variables).toMatchObject({ boardId: sandbox.event.boardId, itemId: '9', columnId: sandbox.event.statusColumnId, value: 'Sent' });
  });

  it('never throws on a Monday error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(writeEventStatus(sandbox.event, async () => 't', 9, 'failed')).resolves.toBeUndefined();
  });
});

describe('markTexted', () => {
  it('sets Texted and the Pacific date', async () => {
    const body = captureMonday();
    // 5:30 PM Pacific on Dec 19 is already Dec 20 in UTC.
    await markTexted(sandbox.checkIns, async () => 't', 101, new Date('2026-12-20T01:30:00Z'));
    expect(JSON.parse(body().variables.values!)).toEqual({
      [sandbox.checkIns.bikeColumnId]: { label: 'Texted' },
      [sandbox.checkIns.textedAtColumnId]: { date: '2026-12-19' },
    });
  });

  it('never throws on a Monday error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('down')));
    await expect(markTexted(sandbox.checkIns, async () => 't', 101, new Date())).resolves.toBeUndefined();
  });
});
