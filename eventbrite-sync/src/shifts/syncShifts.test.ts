import { describe, it, expect, vi } from 'vitest';
import { syncShifts, syncShiftsQuietly, shiftName, shiftValues } from './syncShifts';
import { testConfig } from '../test/testConfig';
import { mondayItem } from '../test/mondayItem';
import type { EventbriteClient, EventbriteTicketClass } from '../eventbrite/client';
import type { MondayClient, MondayItemColumns } from '../monday/client';
import type { EventbriteSyncConfig, ShiftsConfig } from '../types';

const SHIFTS: ShiftsConfig = { subitemsBoardId: 900, columns: { ticketClassId: 'tc', capacity: 'cap', signedUp: 'sold' } };
const withShifts = (): EventbriteSyncConfig => {
  const c = testConfig();
  return { ...c, attendeeSync: { ...c.attendeeSync, shifts: SHIFTS } };
};

function fakes(classes: EventbriteTicketClass[], existing: Record<string, MondayItemColumns[]> = {}) {
  const eventbriteClient = {
    getOrder: vi.fn(), getEvent: vi.fn(), getAttendee: vi.fn(),
    getTicketClasses: vi.fn().mockResolvedValue(classes),
  } as unknown as EventbriteClient & { getTicketClasses: ReturnType<typeof vi.fn> };
  const mondayClient = {
    findItemByColumnValue: vi.fn(), getItems: vi.fn(), postUpdate: vi.fn(), createTimelineItem: vi.fn(), createItem: vi.fn(),
    findItemsByColumnValues: vi.fn(async (_b: number, match: { value: string }[]) => existing[match[0]!.value] ?? []),
    createSubitem: vi.fn().mockResolvedValue({ id: 'new-sub' }),
    changeColumnValues: vi.fn().mockResolvedValue(undefined),
  } as unknown as MondayClient & { createSubitem: ReturnType<typeof vi.fn>; changeColumnValues: ReturnType<typeof vi.fn> };
  return { eventbriteClient, mondayClient };
}

const tc = (over: Partial<EventbriteTicketClass> = {}): EventbriteTicketClass =>
  ({ id: '501', name: 'Bike Parking Volunteer Shift 1: 8:30-11 AM', quantity_total: 12, quantity_sold: 5, ...over });

describe('shiftName and shiftValues', () => {
  it('uses the ticket type name, or its id when it has none', () => {
    expect(shiftName(tc())).toBe('Bike Parking Volunteer Shift 1: 8:30-11 AM');
    expect(shiftName(tc({ name: '  ' }))).toBe('Ticket type 501');
  });
  it('writes capacity and signed up as numbers, blank when Eventbrite gives none', () => {
    expect(shiftValues(tc(), SHIFTS)).toEqual({ cap: '12', sold: '5' });
    expect(shiftValues(tc({ quantity_total: null, quantity_sold: undefined }), SHIFTS)).toEqual({ cap: '', sold: '' });
  });
});

describe('syncShifts', () => {
  it('creates a subitem under the Events item for each new ticket type, keyed by its id, and skips donation types', async () => {
    const f = fakes([tc(), tc({ id: '502', name: 'Bike Ambassador', quantity_total: 2, quantity_sold: 0 }), tc({ id: '503', donation: true })]);
    const result = await syncShifts('777', 'evt-item', { ...f, config: withShifts() });
    expect(result).toEqual({ created: 2, changed: 0 });
    expect(f.mondayClient.createSubitem).toHaveBeenCalledWith('evt-item', 'Bike Parking Volunteer Shift 1: 8:30-11 AM', { cap: '12', sold: '5', tc: '501' });
    expect(f.mondayClient.createSubitem).toHaveBeenCalledWith('evt-item', 'Bike Ambassador', { cap: '2', sold: '0', tc: '502' });
    expect(f.mondayClient.findItemsByColumnValues).toHaveBeenCalledWith(900, [{ columnId: 'tc', value: '501' }], ['cap', 'sold']);
  });

  it('updates only what changed on an existing subitem, and writes nothing when nothing changed', async () => {
    const f = fakes([tc({ quantity_sold: 6 }), tc({ id: '502', name: 'Bike Ambassador', quantity_total: 2, quantity_sold: 0 })], {
      '501': [mondayItem('sub-1', 'Bike Parking Volunteer Shift 1: 8:30-11 AM', { cap: '12', sold: '5' })],
      '502': [mondayItem('sub-2', 'Bike Ambassador', { cap: '2', sold: '0' })],
    });
    const result = await syncShifts('777', 'evt-item', { ...f, config: withShifts() });
    expect(result).toEqual({ created: 0, changed: 1 });
    expect(f.mondayClient.changeColumnValues).toHaveBeenCalledTimes(1);
    expect(f.mondayClient.changeColumnValues).toHaveBeenCalledWith(900, 'sub-1', { sold: '6' });
    expect(f.mondayClient.createSubitem).not.toHaveBeenCalled();
  });

  it('keeps the subitem name in step with a renamed ticket type', async () => {
    const f = fakes([tc({ name: 'Shift 1 (8:30-11)' })], { '501': [mondayItem('sub-1', 'Old name', { cap: '12', sold: '5' })] });
    await syncShifts('777', 'evt-item', { ...f, config: withShifts() });
    expect(f.mondayClient.changeColumnValues).toHaveBeenCalledWith(900, 'sub-1', { name: 'Shift 1 (8:30-11)' });
  });

  it('creates a new subitem when the only match was archived or deleted', async () => {
    const f = fakes([tc()], { '501': [mondayItem('sub-old', 'x', { cap: '1', sold: '1' }, { state: 'deleted' })] });
    expect(await syncShifts('777', 'evt-item', { ...f, config: withShifts() })).toEqual({ created: 1, changed: 0 });
  });

  it('does nothing when shifts are not configured', async () => {
    const f = fakes([tc()]);
    expect(await syncShifts('777', 'evt-item', { ...f, config: testConfig() })).toEqual({ created: 0, changed: 0 });
    expect(f.eventbriteClient.getTicketClasses).not.toHaveBeenCalled();
  });
});

describe('syncShiftsQuietly', () => {
  it('logs and swallows a failure, so the sign-up it rides on is not retried for it', async () => {
    const f = fakes([]);
    f.eventbriteClient.getTicketClasses.mockRejectedValue(new Error('eventbrite api: list ticket classes failed with HTTP 500'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(syncShiftsQuietly('777', 'evt-item', { ...f, config: withShifts() })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('shift subitems for event "777" not updated'));
    warn.mockRestore();
  });
  it('skips an event with no Events item yet', async () => {
    const f = fakes([tc()]);
    await syncShiftsQuietly('777', null, { ...f, config: withShifts() });
    expect(f.eventbriteClient.getTicketClasses).not.toHaveBeenCalled();
  });
});
