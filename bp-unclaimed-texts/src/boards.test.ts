import { describe, it, expect, vi, afterEach } from 'vitest';
import { readCheckIns, readEventItem } from './boards';
import sandbox from '../config/sandbox.json';

const event = sandbox.event;
const checkIns = sandbox.checkIns;
const token = async () => 'test-token';

function mondayAnswers(...answers: unknown[]) {
  const fetchMock = vi.fn();
  for (const data of answers) fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
afterEach(() => vi.unstubAllGlobals());

const eventItem = (status: string, boardId = event.boardId, eventName = 'Sunday Streets') => ({
  items: [
    {
      name: 'Item name',
      board: { id: boardId },
      column_values: [
        { id: event.eventNameColumnId, text: eventName },
        { id: event.statusColumnId, text: status },
      ],
    },
  ],
});

describe('readEventItem', () => {
  it('reads the event name when the column says Send Now', async () => {
    mondayAnswers(eventItem('Send Now'));
    expect(await readEventItem(event, token, 1)).toEqual({ kind: 'ok', eventName: 'Sunday Streets' });
  });

  it('falls back to the item name', async () => {
    mondayAnswers(eventItem('Send Now', event.boardId, ''));
    expect(await readEventItem(event, token, 1)).toEqual({ kind: 'ok', eventName: 'Item name' });
  });

  it('refuses an item on another board', async () => {
    mondayAnswers(eventItem('Send Now', '999'));
    expect(await readEventItem(event, token, 1)).toEqual({ kind: 'wrong-board' });
  });

  it('refuses a missing item', async () => {
    mondayAnswers({ items: [] });
    expect(await readEventItem(event, token, 1)).toEqual({ kind: 'not-found' });
  });

  it('does nothing when the column no longer says Send Now', async () => {
    mondayAnswers(eventItem('Sent'));
    expect(await readEventItem(event, token, 1)).toEqual({ kind: 'not-requested', status: 'Sent' });
  });
});

const checkIn = (id: string, tag: string, bike: string, phone: string | null, consent: boolean | null) => ({
  id,
  name: tag,
  column_values: [
    { id: checkIns.bikeColumnId, text: bike, value: null },
    { id: checkIns.phoneColumnId, text: phone, value: null },
    { id: checkIns.consentColumnId, text: consent ? 'v' : '', value: consent === null ? null : JSON.stringify({ checked: consent }) },
  ],
});

describe('readCheckIns', () => {
  it('texts only guests still at the valet who said yes and gave a number', async () => {
    const fetchMock = mondayAnswers({
      items_page_by_column_values: {
        cursor: null,
        items: [
          checkIn('101', '101', 'Checked In', '+14085550101', true),
          checkIn('102', '102', 'Picked Up', '+14085550102', true),
          checkIn('103', '103', 'Checked In', '+14085550103', false),
          checkIn('104', '104', 'Checked In', null, true),
          checkIn('105', '105', 'Texted', '+14085550105', true),
          checkIn('106', '106', 'Left Overnight', '+14085550106', true),
          checkIn('107', '107', '', '(408) 555-0107', true),
        ],
      },
    });
    const summary = await readCheckIns(checkIns, token, 13632199285);
    expect(summary.recipients).toEqual([
      { checkInId: 101, tag: '101', phone: '+14085550101' },
      { checkInId: 107, tag: '107', phone: '+14085550107' },
    ]);
    expect(summary.skipped).toEqual({ status: 3, noConsent: 1, noPhone: 1 });
    expect(summary.total).toBe(7);
    const sent = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body)) as { variables: Record<string, unknown> };
    expect(sent.variables.columns).toEqual([{ column_id: checkIns.eventKeyColumnId, column_values: ['13632199285'] }]);
  });

  it('follows the cursor to the next page', async () => {
    mondayAnswers(
      { items_page_by_column_values: { cursor: 'c1', items: [checkIn('101', '101', 'Checked In', '+14085550101', true)] } },
      { next_items_page: { cursor: null, items: [checkIn('201', '201', 'Checked In', '+14085550201', true)] } },
    );
    const summary = await readCheckIns(checkIns, token, 1);
    expect(summary.recipients.map((r) => r.checkInId)).toEqual([101, 201]);
  });

  it('treats a checkbox with only display text as checked', async () => {
    const item = checkIn('101', '101', 'Checked In', '+14085550101', true);
    item.column_values[2] = { id: checkIns.consentColumnId, text: 'v', value: null };
    mondayAnswers({ items_page_by_column_values: { cursor: null, items: [item] } });
    expect((await readCheckIns(checkIns, token, 1)).recipients).toHaveLength(1);
  });

  it('throws on a Monday error so the run reads Send Failed', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 500 })));
    await expect(readCheckIns(checkIns, token, 1)).rejects.toThrow('HTTP 500');
  });
});
