import { describe, it, expect, vi, type Mock } from 'vitest';
import { processAttendee } from './processAttendee';
import { processVolunteer, ticketUsesBuyersEmail } from './processVolunteer';
import { NEW_VOLUNTEER_COLUMN_KEYS, PLACEHOLDER_COLUMN_ID } from '../config';
import { fakeEventStore, fakeAttendeeStore } from '../test/fakeStores';
import { testConfig } from '../test/testConfig';
import { MondayApiError } from '../monday/graphql';
import { EMPLOYER_ANSWER, EMPLOYER_ANSWERS, PERSON_ITEM_ID, expectNotWritten, expectRecordedBetween, fakeEmployerSink, peopleLookup, withSink } from '../test/employerAnswers';
import { mondayItem } from '../test/mondayItem';
import type { ProcessBatchDeps } from './processBatch';
import type { EventbriteAttendee, EventbriteEvent } from '../eventbrite/client';
import type { MondayClient } from '../monday/client';
import type { AttendeeRow, EventRow } from '../types';

const config = testConfig();

function event(): EventbriteEvent {
  return {
    id: '9001', name: { text: 'Summit Volunteer Shift' }, start: { utc: '2026-10-31T17:00:00Z' }, end: { utc: '2026-10-31T19:00:00Z' },
    status: 'live', organizer_id: 'org-volunteering', organizer: { name: 'Silicon Valley Bicycle Coalition (volunteering)' }, online_event: false,
    venue: { name: 'Mitchell Park', address: { localized_address_display: '600 E Meadow Dr, Palo Alto, CA' } },
  };
}

function attendee(overrides: Partial<EventbriteAttendee> = {}): EventbriteAttendee {
  return { id: 'a1', event_id: '9001', checked_in: false, cancelled: false, refunded: false, profile: { name: 'Pat Rider', first_name: 'Pat', email: 'pat@example.com' }, ...overrides };
}

function eventRow(): EventRow {
  return {
    eventId: '9001', mondayItemId: '5551', startsAt: null, endsAt: null, locationKey: null, eventbriteStatus: null, status: 'written',
    lastAction: 'event.updated', error: null, deliveries: 1, receivedAt: '2026-10-20T00:00:00.000Z', writtenAt: null,
  };
}

function attendeeRow(overrides: Partial<AttendeeRow> = {}): AttendeeRow {
  return {
    attendeeId: 'a1', eventId: '9001', mondayItemId: null, matchedPersonItemId: null, status: 'received', lastAction: 'attendee.updated',
    error: null, deliveries: 1, receivedAt: '2026-10-20T00:00:00.000Z', writtenAt: null, ...overrides,
  };
}

function fakeMonday(overrides: Partial<MondayClient> = {}): MondayClient {
  return {
    findItemByColumnValue: vi.fn().mockResolvedValue(null),
    findItemsByColumnValues: vi.fn().mockResolvedValue([]),
    // People (board 42) gets its own id: from sign-up on, a volunteer is matched to People.
    createItem: vi.fn().mockImplementation(async (board: number) => ({ id: board === 42 ? '778' : 'vol-1' })),
    changeColumnValues: vi.fn().mockResolvedValue(undefined),
    getItems: vi.fn().mockResolvedValue([]),
    postUpdate: vi.fn(), createTimelineItem: vi.fn(),
    ...overrides,
  };
}

function setup(opts: { att?: EventbriteAttendee; row?: AttendeeRow; monday?: Partial<MondayClient>; config?: ReturnType<typeof testConfig> } = {}) {
  const eventStore = fakeEventStore({ getEvent: vi.fn().mockResolvedValue(eventRow()) });
  const attendeeStore = fakeAttendeeStore({ getAttendee: vi.fn().mockResolvedValue(opts.row ?? attendeeRow()) });
  const mondayClient = fakeMonday(opts.monday);
  const eventbriteClient = { getOrder: vi.fn(), getEvent: vi.fn().mockResolvedValue(event()), getAttendee: vi.fn().mockResolvedValue(opts.att ?? attendee()) };
  const deps = { eventStore, attendeeStore, queue: { send: vi.fn() }, mondayClient, eventbriteClient, config: opts.config ?? config } as unknown as ProcessBatchDeps;
  return { deps, attendeeStore, mondayClient };
}

const message = { kind: 'attendee' as const, eventId: '9001', attendeeId: 'a1', action: 'attendee.updated' };
const existing = { row: attendeeRow({ mondayItemId: 'vol-9' }) };
const volItem = (cols: Record<string, string>, opts = {}) => mondayItem('vol-9', 'Pat', cols, opts);
// Calls on the Volunteers board (666) only: a sign-up also creates or names a person on People.
const volCalls = (fn: unknown) => (fn as Mock).mock.calls.filter((c) => c[0] === 666);

describe('processAttendee on a volunteer event', () => {
  it('creates one Volunteers item with Event and Eventbrite Listing set to the listing, status RSVP', async () => {
    const { deps, mondayClient, attendeeStore } = setup();
    await processAttendee(message, deps);
    expect(mondayClient.findItemByColumnValue).toHaveBeenCalledWith(666, 'vol_att_col', 'a1');
    expect(volCalls(mondayClient.createItem)).toHaveLength(1);
    const [board, name, values] = volCalls(mondayClient.createItem)[0]!;
    expect(board).toBe(666);
    expect(name).toBe('Pat Rider');
    expect(values).toMatchObject({
      vol_att_col: 'a1', vol_status_col: 'RSVP', vol_job_col: 'Summit Volunteer Shift', vol_hist_col: { checked: 'false' },
      vol_event_col: { item_ids: [5551] }, vol_listing_col: { item_ids: [5551] },
    });
    expect(values.vol_person_col).toEqual({ item_ids: [778] });
    expect(mondayClient.createItem).not.toHaveBeenCalledWith(333, expect.anything(), expect.anything());
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'written', expect.objectContaining({ mondayItemId: 'vol-1' }));
  });

  it('adopts an existing item by attendee id and updates it without Event or Historical', async () => {
    const { deps, mondayClient, attendeeStore } = setup({
      monday: {
        findItemByColumnValue: vi.fn().mockResolvedValue({ id: 'vol-9' }),
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '', vol_event_col: 'Some other event' })]),
      },
    });
    await processAttendee(message, deps);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    const [board, itemId, values] = (mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect([board, itemId]).toEqual([666, 'vol-9']);
    expect(values).not.toHaveProperty('vol_event_col');
    expect(values).not.toHaveProperty('vol_hist_col');
    expect(values).toMatchObject({ vol_listing_col: { item_ids: [5551] }, vol_status_col: 'RSVP' });
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'written', expect.objectContaining({ mondayItemId: 'vol-9' }));
  });

  it('a check-in writes Completed and, with no Volunteer link, matches People and links', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      att: attendee({ checked_in: true }),
      monday: {
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '' })]),
        findItemByColumnValue: vi.fn().mockImplementation(async (b: number) => (b === 42 ? { id: '777' } : null)),
      },
    });
    await processAttendee(message, deps);
    expect(mondayClient.findItemByColumnValue).toHaveBeenCalledWith(42, 'people_email_col', 'pat@example.com');
    const values = (mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2];
    expect(values).toMatchObject({ vol_status_col: 'Completed', vol_person_col: { item_ids: [777] } });
  });

  it('writes First and Last Name on the person it creates', async () => {
    const { deps, mondayClient } = setup({
      att: attendee({ checked_in: true, profile: { name: 'Pat Ann Rider', first_name: 'Pat Ann', last_name: 'Rider', email: 'pat@example.com' } }),
      monday: { createItem: vi.fn().mockImplementation(async (b: number) => ({ id: b === 42 ? '778' : '901' })) },
    });
    await processAttendee(message, deps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(42, 'Pat Ann Rider', { people_email_col: { email: 'pat@example.com', text: 'pat@example.com' } });
    expect(mondayClient.changeColumnValues).toHaveBeenCalledWith(42, '778', { first_col: 'Pat Ann', last_col: 'Rider' });
  });

  it('does not touch an existing Volunteer link', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      att: attendee({ checked_in: true }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone' })]) },
    });
    await processAttendee(message, deps);
    expect(mondayClient.findItemByColumnValue).not.toHaveBeenCalled();
    expect((mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty('vol_person_col');
  });

  it('links a sign-up that has not checked in to the person already on People (warm lead)', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      monday: {
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '' })]),
        findItemByColumnValue: vi.fn().mockImplementation(async (b: number) => (b === 42 ? { id: '777' } : null)),
      },
    });
    await processAttendee(message, deps);
    expect(mondayClient.findItemByColumnValue).toHaveBeenCalledWith(42, 'people_email_col', 'pat@example.com');
    expect(volCalls(mondayClient.createItem)).toHaveLength(0);
    expect(mondayClient.createItem).not.toHaveBeenCalledWith(42, expect.anything(), expect.anything());
    expect(volCalls(mondayClient.changeColumnValues)[0]![2]).toMatchObject({ vol_status_col: 'RSVP', vol_person_col: { item_ids: [777] } });
  });

  it('links a staff No-show too: they stay on People as a warm lead', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'No-show', vol_person_col: '' })]) },
    });
    await processAttendee(message, deps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(42, 'Pat Rider', { people_email_col: { email: 'pat@example.com', text: 'pat@example.com' } });
    expect(volCalls(mondayClient.changeColumnValues)[0]![2]).toMatchObject({ vol_status_col: 'No-show', vol_person_col: { item_ids: [778] } });
  });

  it('a cancellation never links or creates a person', async () => {
    const { deps, mondayClient } = setup({
      ...existing, att: attendee({ cancelled: true }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '' })]) },
    });
    await processAttendee(message, deps);
    expect(mondayClient.findItemByColumnValue).not.toHaveBeenCalledWith(42, expect.anything(), expect.anything());
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    const values = volCalls(mondayClient.changeColumnValues)[0]![2];
    expect(values).toMatchObject({ vol_status_col: 'Canceled' });
    expect(values).not.toHaveProperty('vol_person_col');
  });

  it("leaves a ticket for staff when it carries the buyer's email under another name", async () => {
    const { deps, mondayClient } = setup({
      ...existing, att: attendee({ order_id: 'o1', profile: { name: 'Ben Spoke', first_name: 'Ben', email: 'Pat@Example.com' } }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '' })]) },
    });
    (deps.eventbriteClient.getOrder as Mock).mockResolvedValue({ id: 'o1', name: 'Pat Rider', email: 'pat@example.com' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processAttendee(message, deps);
    expect(deps.eventbriteClient.getOrder).toHaveBeenCalledWith('o1');
    expect(mondayClient.findItemByColumnValue).not.toHaveBeenCalledWith(42, expect.anything(), expect.anything());
    expect(mondayClient.createItem).not.toHaveBeenCalledWith(42, expect.anything(), expect.anything());
    expect(volCalls(mondayClient.changeColumnValues)[0]![2]).not.toHaveProperty('vol_person_col');
    expect(warn.mock.calls.flat().join(' ')).toContain("order buyer's");
    warn.mockRestore();
  });

  it("links the buyer's own ticket, and a ticket with its own email, as before", async () => {
    for (const profile of [{ name: 'pat  rider', email: 'pat@example.com' }, { name: 'Ben Spoke', email: 'ben@example.com' }]) {
      const { deps, mondayClient } = setup({
        ...existing, att: attendee({ order_id: 'o1', profile }),
        monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '' })]) },
      });
      (deps.eventbriteClient.getOrder as Mock).mockResolvedValue({ id: 'o1', name: 'Pat Rider', email: 'pat@example.com' });
      await processAttendee(message, deps);
      expect(volCalls(mondayClient.changeColumnValues)[0]![2]).toMatchObject({ vol_person_col: { item_ids: [778] } });
    }
  });

  it('keeps a staff No-show when Eventbrite still says Registered', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'No-show' })]) },
    });
    await processAttendee(message, deps);
    expect(volCalls(mondayClient.changeColumnValues)[0]![2]).toMatchObject({ vol_status_col: 'No-show' });
  });

  it('leaves a staff Confirmed status alone on a Registered delivery', async () => {
    const { deps, mondayClient } = setup({
      ...existing,
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'Confirmed' })]) },
    });
    await processAttendee(message, deps);
    expect((mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2]).not.toHaveProperty('vol_status_col');
  });

  it('a check-in on a Prospect item still writes Completed', async () => {
    const { deps, mondayClient } = setup({
      ...existing, att: attendee({ checked_in: true }),
      monday: {
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'Prospect', vol_person_col: 'Someone' })]),
      },
    });
    await processAttendee(message, deps);
    expect((mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ vol_status_col: 'Completed' });
  });

  it('a cancellation with no existing item creates nothing and marks the ledger skipped', async () => {
    const { deps, mondayClient, attendeeStore } = setup({ att: attendee({ cancelled: true }) });
    await processAttendee(message, deps);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'skipped', expect.objectContaining({ error: expect.stringContaining('canceled') }));
  });

  it('a cancellation updates an existing item to Canceled', async () => {
    const { deps, mondayClient } = setup({
      ...existing, att: attendee({ cancelled: true }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) },
    });
    await processAttendee(message, deps);
    expect((mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ vol_status_col: 'Canceled' });
  });

  it('a refund updates an existing item to Canceled, and never deletes it', async () => {
    const { deps, mondayClient } = setup({
      ...existing, att: attendee({ refunded: true }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) },
    });
    await processAttendee(message, deps);
    expect((mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ vol_status_col: 'Canceled' });
    expect(mondayClient.createItem).not.toHaveBeenCalled();
  });

  it('writes the ticket class on create and on a replay over an existing item (#115)', async () => {
    const created = setup({ att: attendee({ ticket_class_name: 'Shift 1' }) });
    await processAttendee(message, created.deps);
    expect(volCalls(created.mondayClient.createItem)[0]![2]).toMatchObject({ vol_ticket_col: 'Shift 1' });

    const replayed = setup({
      ...existing, att: attendee({ ticket_class_name: 'Shift 2' }),
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) },
    });
    await processAttendee(message, replayed.deps);
    expect(volCalls(replayed.mondayClient.changeColumnValues)[0]![2]).toMatchObject({ vol_ticket_col: 'Shift 2' });
  });

  it.each([
    ['board null, columns real', testConfig({}, { volunteers: null })],
    ['one placeholder', (() => { const c = testConfig(); c.attendeeSync.volunteers.attendeeIdColumn = PLACEHOLDER_COLUMN_ID; return c; })()],
    ['two placeholders', (() => { const c = testConfig(); c.attendeeSync.volunteers.eventColumn = PLACEHOLDER_COLUMN_ID; c.attendeeSync.volunteers.listingColumn = PLACEHOLDER_COLUMN_ID; return c; })()],
  ])('throws before any write when the Volunteers board is half-configured (%s) and never falls back to registrations', async (_name, cfg) => {
    const { deps, mondayClient } = setup({ config: cfg });
    await expect(processAttendee(message, deps)).rejects.toThrow(/volunteers/);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(mondayClient.findItemByColumnValue).not.toHaveBeenCalled();
  });

  it('fails the ledger for an archived item and writes nothing', async () => {
    const { deps, mondayClient, attendeeStore } = setup({
      ...existing,
      monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' }, { state: 'archived' })]) },
    });
    await processAttendee(message, deps);
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'failed', expect.objectContaining({ error: expect.stringContaining('deleted or archived') }));
  });

  it('fails the ledger when the item turns out deleted at write time', async () => {
    const { deps, attendeeStore } = setup({
      ...existing,
      monday: {
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]),
        changeColumnValues: vi.fn().mockRejectedValue(new MondayApiError('Item not found', { code: 'ItemNotFound' } as never)),
      },
    });
    await processAttendee(message, deps);
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'failed', expect.anything());
  });

  it('processVolunteer is exported for direct use', () => {
    expect(typeof processVolunteer).toBe('function');
  });

  it('processVolunteer itself still refuses to write while attendeeIdColumn is the placeholder', async () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.attendeeIdColumn = PLACEHOLDER_COLUMN_ID;
    const { deps, mondayClient } = setup({ config: cfg });
    await expect(processVolunteer(message, { row: attendeeRow(), attendee: attendee(), event: event(), eventRow: eventRow() }, deps)).rejects.toThrow(/placeholder/);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(mondayClient.findItemByColumnValue).not.toHaveBeenCalled();
  });
});

// Before the cutover (runbook step 2), production carries the Volunteers board id but the five new
// columns are placeholders: a volunteer sign-up must keep taking the pre-branch path.
describe('processAttendee on a volunteer event before the Volunteers board is configured (legacy)', () => {
  const legacy = (board: number | null) => {
    const c = testConfig({}, { volunteers: board });
    for (const key of NEW_VOLUNTEER_COLUMN_KEYS) c.attendeeSync.volunteers[key] = PLACEHOLDER_COLUMN_ID;
    return c;
  };

  it.each([['board set', 666], ['board null', null]] as const)('writes an Event Registrations row with Role Volunteer (%s) and never touches the Volunteers board', async (_name, board) => {
    const { deps, mondayClient, attendeeStore } = setup({ config: legacy(board) });
    await processAttendee(message, deps);
    expect(mondayClient.createItem).toHaveBeenCalledTimes(1);
    const [boardId, , values] = (mondayClient.createItem as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(boardId).toBe(333);
    expect(values).toMatchObject({ att_role_col: 'Volunteer', att_col: 'a1' });
    const boardsTouched = [
      ...(mondayClient.findItemByColumnValue as ReturnType<typeof vi.fn>).mock.calls,
      ...(mondayClient.getItems as ReturnType<typeof vi.fn>).mock.calls,
      ...(mondayClient.changeColumnValues as ReturnType<typeof vi.fn>).mock.calls,
    ].map((call) => call[0]);
    expect(boardsTouched).not.toContain(666);
    expect(attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'written', expect.objectContaining({ mondayItemId: 'vol-1' }));
  });
});

describe('volunteer employer answers', () => {
  const answered = () => attendee({ created: '2026-10-01T18:00:00Z', answers: EMPLOYER_ANSWERS });

  it('on create, records the answer with the event name after the board write and before the ledger says written', async () => {
    const sink = fakeEmployerSink();
    const s = setup({ att: answered(), monday: { findItemByColumnValue: peopleLookup() } });
    await processAttendee(message, withSink(s.deps, sink));
    expect(sink.recordEmployerAnswer).toHaveBeenCalledWith({
      source: 'eventbrite', sourceId: 'a1', personItemId: PERSON_ITEM_ID, answer: EMPLOYER_ANSWER, answeredAt: '2026-10-01', context: 'Summit Volunteer Shift',
    });
    expectRecordedBetween(s.mondayClient.createItem as Mock, sink, s.attendeeStore);
    expect((s.mondayClient.createItem as Mock).mock.calls[0]![2].vol_person_col).toEqual({ item_ids: [Number(PERSON_ITEM_ID)] });
  });

  it('on update, records the answer after the board write and before the ledger says written', async () => {
    const sink = fakeEmployerSink();
    const s = setup({ ...existing, att: answered(), monday: { findItemByColumnValue: peopleLookup(), getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) } });
    await processAttendee(message, withSink(s.deps, sink));
    expectRecordedBetween(s.mondayClient.changeColumnValues as Mock, sink, s.attendeeStore);
  });

  it('a thrown hand-over leaves the row unwritten and propagates; the retry adopts the item it created', async () => {
    const sink = fakeEmployerSink();
    sink.recordEmployerAnswer.mockRejectedValueOnce(new Error('impact-attribution unreachable'));
    let created: string | null = null;
    const s = setup({
      att: answered(),
      monday: {
        findItemByColumnValue: peopleLookup((board) => (board === 666 && created !== null ? { id: created } : null)),
        createItem: vi.fn().mockImplementation(async () => { created = 'vol-1'; return { id: 'vol-1' }; }),
        getItems: vi.fn().mockResolvedValue([mondayItem('vol-1', 'Pat', { vol_status_col: 'RSVP' })]),
      },
    });
    const deps = withSink(s.deps, sink);
    await expect(processAttendee(message, deps)).rejects.toThrow('impact-attribution unreachable');
    expectNotWritten(s.attendeeStore);
    await processAttendee(message, deps);
    expect(s.mondayClient.createItem).toHaveBeenCalledTimes(1);
    expect(s.attendeeStore.updateStatus).toHaveBeenLastCalledWith('a1', 'written', expect.objectContaining({ mondayItemId: 'vol-1' }));
  });

  it('a cancellation with no item records nothing', async () => {
    const sink = fakeEmployerSink();
    const s = setup({ att: { ...answered(), cancelled: true }, monday: { findItemByColumnValue: peopleLookup() } });
    await processAttendee(message, withSink(s.deps, sink));
    expect(sink.recordEmployerAnswer).not.toHaveBeenCalled();
  });
});

describe('volunteer hours (#182)', () => {
  const checkedIn = { ...existing, att: attendee({ checked_in: true }) };
  const valuesWritten = (mondayClient: MondayClient) => (mondayClient.changeColumnValues as Mock).mock.calls[0]![2];

  it('writes the event length to a blank Hours when the sign-up is Completed', async () => {
    const { deps, mondayClient } = setup({ ...checkedIn, monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone', vol_hours_col: '' })]) } });
    await processAttendee(message, deps);
    expect(mondayClient.getItems).toHaveBeenCalledWith(666, ['vol-9'], expect.arrayContaining(['vol_hours_col']));
    expect(mondayClient.findItemsByColumnValues).toHaveBeenCalledWith(222, [{ columnId: 'ev_date_col', value: '2026-10-31' }], ['ev_id_col']);
    expect(valuesWritten(mondayClient)).toMatchObject({ vol_status_col: 'Completed', vol_hours_col: '2' });
  });

  it('writes Hours on a sign-up created already Completed', async () => {
    const { deps, mondayClient } = setup({ att: attendee({ checked_in: true }) });
    await processAttendee(message, deps);
    expect((mondayClient.createItem as Mock).mock.calls.at(-1)![2]).toMatchObject({ vol_status_col: 'Completed', vol_hours_col: '2' });
  });

  it.each(['3', '0', '2.5'])('never overwrites Hours already on the item (%s), staff edits included', async (hours) => {
    const { deps, mondayClient } = setup({ ...checkedIn, monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'Completed', vol_person_col: 'Someone', vol_hours_col: hours })]) } });
    await processAttendee(message, deps);
    expect(valuesWritten(mondayClient)).not.toHaveProperty('vol_hours_col');
    expect(mondayClient.findItemsByColumnValues).not.toHaveBeenCalled();
  });

  it('writes no Hours before the sign-up is Completed', async () => {
    const { deps, mondayClient } = setup({ ...existing, monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: '', vol_hours_col: '' })]) } });
    await processAttendee(message, deps);
    expect(valuesWritten(mondayClient)).not.toHaveProperty('vol_hours_col');
    expect(mondayClient.findItemsByColumnValues).not.toHaveBeenCalled();
  });

  it('writes no Hours when the listing has no end', async () => {
    const { deps, mondayClient } = setup({ ...checkedIn, monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone', vol_hours_col: '' })]) } });
    (deps.eventbriteClient.getEvent as Mock).mockResolvedValue({ ...event(), end: undefined });
    await processAttendee(message, deps);
    expect(valuesWritten(mondayClient)).not.toHaveProperty('vol_hours_col');
  });

  it('writes no Hours, and looks nothing up, with the Hours placeholder', async () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.hoursColumn = PLACEHOLDER_COLUMN_ID;
    const { deps, mondayClient } = setup({ ...checkedIn, config: cfg, monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone' })]) } });
    await processAttendee(message, deps);
    expect(valuesWritten(mondayClient)).not.toHaveProperty(PLACEHOLDER_COLUMN_ID);
    expect(mondayClient.getItems).toHaveBeenCalledWith(666, ['vol-9'], expect.not.arrayContaining([PLACEHOLDER_COLUMN_ID]));
    expect(mondayClient.findItemsByColumnValues).not.toHaveBeenCalled();
  });
});

describe('volunteer shift times', () => {
  const hour = (h: number, m = 0) => JSON.stringify({ hour: h, minute: m });
  const sibling = (id: string, cols: Record<string, string>, values: Record<string, string | null> = {}, opts = {}) =>
    mondayItem(id, 'Sib', { vol_ticket_col: 'Valet', vol_status_col: 'Completed', ...cols }, { values, ...opts });
  const noon = { vol_start_col: hour(12), vol_end_col: hour(16) };
  const withSiblings = (items: ReturnType<typeof sibling>[], rowsOverride?: AttendeeRow[]) => {
    const ctx = setup({ att: attendee({ ticket_class_name: 'Valet' }), monday: { getItems: vi.fn().mockResolvedValue(items) } });
    (ctx.deps.attendeeStore.listByEvent as Mock).mockResolvedValue(
      rowsOverride ?? items.map((i) => attendeeRow({ attendeeId: `s-${i.id}`, mondayItemId: i.id, status: 'written' }))
    );
    return ctx;
  };
  const created = (mondayClient: MondayClient) => (mondayClient.createItem as Mock).mock.calls.at(-1)![2];

  it('new item copies agreed sibling times', async () => {
    const { deps, mondayClient } = withSiblings([sibling('s1', {}, noon), sibling('s2', {}, noon)]);
    await processAttendee(message, deps);
    expect(created(mondayClient)).toMatchObject({ vol_start_col: { hour: 12, minute: 0 }, vol_end_col: { hour: 16, minute: 0 } });
    expect(mondayClient.getItems).toHaveBeenCalledWith(666, ['s1', 's2'], expect.arrayContaining(['vol_ticket_col', 'vol_status_col', 'vol_start_col', 'vol_end_col']));
  });

  it('skips a Canceled sibling and an inactive one', async () => {
    const { deps, mondayClient } = withSiblings([
      sibling('s1', {}, noon),
      sibling('s2', { vol_status_col: 'Canceled' }, { vol_start_col: hour(9), vol_end_col: hour(10) }),
      sibling('s3', {}, { vol_start_col: hour(7), vol_end_col: hour(8) }, { state: 'archived' }),
    ]);
    await processAttendee(message, deps);
    expect(created(mondayClient)).toMatchObject({ vol_start_col: { hour: 12, minute: 0 } });
  });

  it.each([
    ['siblings disagree', [sibling('s1', {}, noon), sibling('s2', {}, { vol_start_col: hour(8), vol_end_col: hour(12) })]],
    ['siblings have no times', [sibling('s1', {}), sibling('s2', {})]],
    ['siblings are another Shift', [sibling('s1', { vol_ticket_col: 'Setup' }, noon)]],
  ])('new item gets no times when %s', async (_n, items) => {
    const { deps, mondayClient } = withSiblings(items);
    await processAttendee(message, deps);
    expect(created(mondayClient)).not.toHaveProperty('vol_start_col');
    expect(created(mondayClient)).not.toHaveProperty('vol_end_col');
  });

  it('new item without a ticket class reads no siblings', async () => {
    const { deps, mondayClient } = setup();
    await processAttendee(message, deps);
    expect(deps.attendeeStore.listByEvent).not.toHaveBeenCalled();
    expect(created(mondayClient)).not.toHaveProperty('vol_start_col');
  });

  it('existing item never gets Start/End, even when siblings agree', async () => {
    const mine = volItem({ vol_status_col: 'RSVP' });
    const { deps, mondayClient } = setup({ ...existing, att: attendee({ ticket_class_name: 'Valet' }), monday: { getItems: vi.fn().mockResolvedValue([mine, sibling('s1', {}, noon)]) } });
    await processAttendee(message, deps);
    const written = (mondayClient.changeColumnValues as Mock).mock.calls[0]![2];
    expect(written).not.toHaveProperty('vol_start_col');
    expect(written).not.toHaveProperty('vol_end_col');
    expect(deps.attendeeStore.listByEvent).not.toHaveBeenCalled();
  });

  it('placeholder time keys: no sibling read and no extra columns requested', async () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.startTimeColumn = PLACEHOLDER_COLUMN_ID;
    cfg.attendeeSync.volunteers.endTimeColumn = PLACEHOLDER_COLUMN_ID;
    const fresh = setup({ config: cfg, att: attendee({ ticket_class_name: 'Valet' }) });
    await processAttendee(message, fresh.deps);
    expect(fresh.deps.attendeeStore.listByEvent).not.toHaveBeenCalled();
    expect(created(fresh.mondayClient)).not.toHaveProperty(PLACEHOLDER_COLUMN_ID);

    const old = setup({ ...existing, config: cfg, att: attendee({ checked_in: true }), monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) } });
    await processAttendee(message, old.deps);
    expect(old.mondayClient.getItems).toHaveBeenCalledWith(666, ['vol-9'], expect.not.arrayContaining([PLACEHOLDER_COLUMN_ID]));
    expect(old.mondayClient.getItems).toHaveBeenCalledWith(666, ['vol-9'], expect.not.arrayContaining(['vol_start_col', 'vol_end_col']));
  });

  describe('Hours', () => {
    const checkedIn = { ...existing, att: attendee({ checked_in: true }) };
    it('come from the row times, not the whole event', async () => {
      const item = volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone', vol_hours_col: '' }, { values: { vol_start_col: hour(20), vol_end_col: hour(0, 30) } });
      const { deps, mondayClient } = setup({ ...checkedIn, monday: { getItems: vi.fn().mockResolvedValue([item]) } });
      await processAttendee(message, deps);
      expect((mondayClient.changeColumnValues as Mock).mock.calls[0]![2]).toMatchObject({ vol_hours_col: '4.5' });
      expect(mondayClient.findItemsByColumnValues).not.toHaveBeenCalled();
    });

    it('fall back to the whole event when a row time is missing', async () => {
      const item = volItem({ vol_status_col: 'RSVP', vol_person_col: 'Someone', vol_hours_col: '' }, { values: { vol_start_col: hour(20) } });
      const { deps, mondayClient } = setup({ ...checkedIn, monday: { getItems: vi.fn().mockResolvedValue([item]) } });
      await processAttendee(message, deps);
      expect((mondayClient.changeColumnValues as Mock).mock.calls[0]![2]).toMatchObject({ vol_hours_col: '2' });
    });

    it('on a new item created already Attended use the copied sibling times', async () => {
      const ctx = withSiblings([sibling('s1', {}, noon)]);
      (ctx.deps.eventbriteClient.getAttendee as Mock).mockResolvedValue(attendee({ ticket_class_name: 'Valet', checked_in: true }));
      await processAttendee(message, ctx.deps);
      expect(created(ctx.mondayClient)).toMatchObject({ vol_start_col: { hour: 12, minute: 0 }, vol_hours_col: '4' });
    });
  });
});

describe('volunteer newsletter opt-in', () => {
  const QUESTION = 'Send me SVBC news by email';
  const OPT_IN_ANSWER = { question_id: '40', question: QUESTION, type: 'checkbox', answer: 'Yes' };
  const fakeSink = () => ({ setEmailPreference: vi.fn().mockResolvedValue('pending') });
  const withNewsletter = (deps: ProcessBatchDeps, sink: { setEmailPreference: Mock }): ProcessBatchDeps => ({
    ...deps, newsletter: sink, config: { ...deps.config, newsletterOptIn: { enabled: true, questions: [QUESTION], yesAnswers: ['Yes'] } },
  });
  const askedBetween = (write: Mock, sink: { setEmailPreference: Mock }, attendeeStore: { updateStatus: unknown }) => {
    const updateStatus = attendeeStore.updateStatus as Mock;
    const written = updateStatus.mock.invocationCallOrder[updateStatus.mock.calls.findIndex((c) => c[1] === 'written')]!;
    const asked = sink.setEmailPreference.mock.invocationCallOrder.at(-1)!;
    expect(write.mock.invocationCallOrder.at(-1)!).toBeLessThan(asked);
    expect(asked).toBeLessThan(written);
  };
  const optedIn = () => attendee({ answers: [OPT_IN_ANSWER] });
  const PEOPLE_BOARD = 42;

  it('on create, asks for the opt-in after the board write and before the ledger says written', async () => {
    const sink = fakeSink();
    const s = setup({ att: optedIn() });
    await processAttendee(message, withNewsletter(s.deps, sink));
    expect(sink.setEmailPreference).toHaveBeenCalledExactlyOnceWith('pat@example.com', false, 'eventbrite:a1');
    askedBetween(s.mondayClient.createItem as Mock, sink, s.attendeeStore);
  });

  it('a failed opt-in leaves the sign-up unwritten, and the retry adopts the item and asks again', async () => {
    const sink = fakeSink();
    sink.setEmailPreference.mockRejectedValueOnce(new Error('mailchimp-sync writes are hold; retry later'));
    let created: string | null = null;
    const s = setup({
      att: optedIn(),
      monday: {
        findItemByColumnValue: vi.fn().mockImplementation(async (boardId: number) => (boardId === PEOPLE_BOARD || created === null ? null : { id: created })),
        createItem: vi.fn().mockImplementation(async () => { created = 'vol-9'; return { id: 'vol-9' }; }),
        getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]),
      },
    });
    const deps = withNewsletter(s.deps, sink);
    await expect(processAttendee(message, deps)).rejects.toThrow('writes are hold');
    expectNotWritten(s.attendeeStore);
    await processAttendee(message, deps);
    expect(volCalls(s.mondayClient.createItem)).toHaveLength(1);
    expect(sink.setEmailPreference).toHaveBeenCalledTimes(2);
    askedBetween(s.mondayClient.changeColumnValues as Mock, sink, s.attendeeStore);
  });

  it('does not ask again when an already written sign-up is updated', async () => {
    const sink = fakeSink();
    const s = setup({ row: attendeeRow({ mondayItemId: 'vol-9', writtenAt: '2026-10-21T00:00:00.000Z' }), att: optedIn(), monday: { getItems: vi.fn().mockResolvedValue([volItem({ vol_status_col: 'RSVP' })]) } });
    await processAttendee(message, withNewsletter(s.deps, sink));
    expect(s.mondayClient.changeColumnValues).toHaveBeenCalled();
    expect(sink.setEmailPreference).not.toHaveBeenCalled();
  });
});

describe('ticketUsesBuyersEmail', () => {
  const order = { id: 'o1', name: 'Pat Rider', email: 'pat@example.com' };
  it("is true only for the buyer's email under another name", () => {
    expect(ticketUsesBuyersEmail({ email: 'PAT@example.com', name: 'Ben Spoke' }, order)).toBe(true);
    expect(ticketUsesBuyersEmail({ email: 'pat@example.com', name: 'Pat Rider' }, order)).toBe(false);
    expect(ticketUsesBuyersEmail({ email: 'ben@example.com', name: 'Ben Spoke' }, order)).toBe(false);
  });
  it('takes no stand when a name or an email is unknown', () => {
    expect(ticketUsesBuyersEmail({ email: 'pat@example.com', name: null }, order)).toBe(false);
    expect(ticketUsesBuyersEmail({ email: null, name: 'Ben Spoke' }, order)).toBe(false);
    expect(ticketUsesBuyersEmail({ email: 'pat@example.com', name: 'Ben Spoke' }, { id: 'o1', email: 'pat@example.com' })).toBe(false);
  });
  it("falls back to the buyer's first and last name", () => {
    expect(ticketUsesBuyersEmail({ email: 'pat@example.com', name: 'Pat Rider' }, { id: 'o1', first_name: 'Pat', last_name: 'Rider', email: 'pat@example.com' })).toBe(false);
  });
});
