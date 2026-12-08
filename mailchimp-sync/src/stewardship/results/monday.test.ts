import { describe, expect, it } from 'vitest';
import { columnValues, createEmailResultsMonday } from './monday';
import type { EmailResultsConfig } from '../../types';
import type { ResultRow } from './compute';

const cfg: EmailResultsConfig = {
  boardId: 100,
  columns: {
    stage: 'stage', month: 'month', sent: 'sent', bounced: 'bounced', spam: 'spam', unsubscribed: 'unsub',
    renewed: 'renewed', gave: 'gave', giftTotal: 'total', registered: 'reg', analytics: 'ga', updated: 'upd',
  },
  windowDays: 30, recomputeMonths: 6, gaUrlTemplate: null,
  donations: {
    boardId: 200,
    columns: { donor: 'donor', date: 'date', amount: 'amount', status: 'status', giftType: 'type', recurringGift: 'recurring' },
    receivedValue: 'Received', excludedGiftTypes: ['Ticket'],
  },
  registrations: { boardId: 300, columns: { person: 'person', attendance: 'att', role: 'role' }, excludedAttendance: ['Cancelled'], excludedRoles: ['Staff'] },
};

type Call = { query: string; variables: Record<string, unknown>; options?: { idempotent?: boolean } };
function fake(responses: unknown[]) {
  const calls: Call[] = [];
  const request = (async (query: string, variables: Record<string, unknown>, options?: { idempotent?: boolean }) => {
    calls.push({ query, variables, options });
    if (responses.length === 0) throw new Error('unexpected request');
    return responses.shift();
  }) as never;
  return { request, calls };
}
const cv = (id: string, text: string | null, linked?: string[]) => ({ id, text, ...(linked ? { linked_item_ids: linked } : {}) });
const gift = (id: string, o: { status?: string; type?: string; recurring?: string[]; donor?: string[]; date?: string; amount?: string | null } = {}) => ({
  id,
  column_values: [
    cv('donor', null, o.donor ?? ['p1']), cv('date', o.date ?? '2026-11-10'), cv('amount', o.amount === undefined ? '25' : o.amount),
    cv('status', o.status ?? 'Received'), cv('type', o.type ?? 'Donation'), cv('recurring', null, o.recurring ?? []),
  ],
});

describe('readGifts', () => {
  it('drops unpaid, excluded-type, recurring and out-of-range gifts, and pages', async () => {
    const { request, calls } = fake([
      { boards: [{ items_page: { cursor: 'c1', items: [
        gift('g1'), gift('g2', { status: 'Pledged' }), gift('g3', { type: 'Ticket' }), gift('g4', { recurring: ['9'] }),
      ] } }] },
      { next_items_page: { cursor: null, items: [
        gift('g5', { donor: [], amount: '$1,250.50' }), gift('g6', { date: '2026-12-31' }), gift('g7', { date: '2026-11-01', amount: null }), gift('g8', { date: '2026-10-31' }),
      ] } },
    ]);
    const gifts = await createEmailResultsMonday(request).readGifts(cfg, '2026-11-01', '2026-11-30');
    expect(gifts).toEqual([
      { giftId: 'g1', donorIds: ['p1'], date: '2026-11-10', amount: 25 },
      { giftId: 'g5', donorIds: [], date: '2026-11-10', amount: 1250.5 },
      { giftId: 'g7', donorIds: ['p1'], date: '2026-11-01', amount: 0 },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.variables.boardId).toBe(200);
    expect(calls[0]!.query).toContain('query_params: $params');
    expect(calls[0]!.variables.params).toEqual({ rules: [
      { column_id: 'date', operator: 'greater_than_or_equals', compare_value: ['EXACT', '2026-11-01'] },
      { column_id: 'date', operator: 'lower_than_or_equal', compare_value: ['EXACT', '2026-11-30'] },
    ] });
    expect(calls[1]!.query).not.toContain('query_params');
    expect(calls[1]!.variables.cursor).toBe('c1');
    expect(calls[1]!.query).toContain('next_items_page');
  });
});

describe('readRegistrations', () => {
  it('drops excluded attendance and roles and creation times outside the window', async () => {
    const reg = (id: string, createdAt: string, att = 'Registered', role = 'Attendee') => ({
      id, created_at: createdAt, column_values: [cv('person', null, ['p1', 'p2']), cv('att', att), cv('role', role)],
    });
    const { request, calls } = fake([{ boards: [{ items_page: { cursor: null, items: [
      reg('r1', '2026-11-05T10:00:00Z'), reg('r2', '2026-11-05T10:00:00Z', 'Cancelled'), reg('r3', '2026-11-05T10:00:00Z', 'Registered', 'Staff'),
      reg('r4', '2026-10-01T10:00:00Z'), reg('r5', '2026-12-30T10:00:00Z'),
    ] } }] }]);
    const out = await createEmailResultsMonday(request).readRegistrations(cfg, '2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(out).toEqual([{ registrationId: 'r1', personIds: ['p1', 'p2'], createdAt: '2026-11-05T10:00:00Z' }]);
    expect(calls[0]!.query).toContain('created_at');
  });
});

describe('readBoard', () => {
  it('returns item ids and groups in board order', async () => {
    const { request } = fake([
      { boards: [{ groups: [{ id: 'g_nov', title: 'November 2026' }, { id: 'g_oct', title: 'October 2026' }], items_page: { cursor: 'x', items: [{ id: '1' }] } }] },
      { next_items_page: { cursor: null, items: [{ id: '2' }] } },
    ]);
    const board = await createEmailResultsMonday(request).readBoard(cfg);
    expect([...board.itemIds]).toEqual(['1', '2']);
    expect([...board.groups]).toEqual([['November 2026', 'g_nov'], ['October 2026', 'g_oct']]);
  });
});

describe('writes', () => {
  it('createGroup is non-idempotent, positioned before a group when given', async () => {
    const { request, calls } = fake([{ create_group: { id: 'new' } }, { create_group: { id: 'top' } }]);
    const m = createEmailResultsMonday(request);
    expect(await m.createGroup(cfg, 'December 2026', 'g_nov')).toBe('new');
    expect(calls[0]!.options).toEqual({ idempotent: false });
    expect(calls[0]!.variables).toMatchObject({ b: 100, n: 'December 2026', rel: 'g_nov' });
    expect(calls[0]!.query).toContain('before_at');
    expect(await m.createGroup(cfg, 'First', null)).toBe('top');
    expect(calls[1]!.query).not.toContain('before_at');
  });
  it('createItem sends column_values as a JSON string, non-idempotent', async () => {
    const { request, calls } = fake([{ create_item: { id: '77' } }]);
    expect(await createEmailResultsMonday(request).createItem(cfg, 'g1', 'Renewal', { sent: '3' })).toBe('77');
    expect(calls[0]!.options).toEqual({ idempotent: false });
    expect(calls[0]!.variables).toMatchObject({ b: 100, g: 'g1', n: 'Renewal', v: '{"sent":"3"}' });
  });
  it('updateItem uses change_multiple_column_values', async () => {
    const { request, calls } = fake([{ change_multiple_column_values: { id: '77' } }]);
    await createEmailResultsMonday(request).updateItem(cfg, '77', { sent: '4' });
    expect(calls[0]!.query).toContain('change_multiple_column_values');
    expect(calls[0]!.variables).toMatchObject({ b: 100, i: '77', v: '{"sent":"4"}' });
    expect(calls[0]!.options).toBeUndefined();
  });
});

describe('columnValues', () => {
  const row: ResultRow = { stage: 'renewal3Weeks', month: '2026-11', sent: 10, bounced: 1, spam: 0, unsubscribed: 2, renewed: 3, gave: 4, giftTotal: 150.5, registered: 5 };
  it('shapes one row with a GA link', () => {
    expect(columnValues(cfg, row, '3 weeks before', 'https://ga.example/x', '2026-12-08')).toEqual({
      stage: { label: '3 weeks before' }, month: { date: '2026-11-01' }, sent: '10', bounced: '1', spam: '0', unsub: '2',
      renewed: '3', gave: '4', total: '150.5', reg: '5', ga: { url: 'https://ga.example/x', text: 'Google Analytics' }, upd: { date: '2026-12-08' },
    });
  });
  it('clears the link when there is none', () => {
    const v = columnValues(cfg, row, 'x', null, '2026-12-08');
    expect(v.ga).toBeNull();
  });
});
