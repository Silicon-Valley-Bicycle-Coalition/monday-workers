import { afterEach, describe, expect, it, vi } from 'vitest';
import { listableAnswers, listableQuestions, listFormQuestions, recordQuestionAnswers, sweepFormQuestions } from './questionList';
import { processAttendee } from './processAttendee';
import { processEvent } from './processEvent';
import { dryRunConsumerDeps } from '../writeSwitch';
import { fakeAttendeeStore, fakeEventStore } from '../test/fakeStores';
import { mondayItem } from '../test/mondayItem';
import { testConfig, withPledge } from '../test/testConfig';
import type { EventbriteAnswer, EventbriteAttendee, EventbriteEvent, EventbriteQuestion } from '../eventbrite/client';
import type { MondayItemColumns } from '../monday/client';
import type { EventRow } from '../types';
import type { ProcessBatchDeps } from './processBatch';

const BIKE = 'What kind of bike are you bringing?';
const BIKE_KEY = 'what kind of bike are you bringing';
const REWORDED = 'Which bike will you ride?';
const REWORDED_KEY = 'which bike will you ride';
const HEARD = 'How did you find out about this class?';
const TARGET = { itemId: 'reg-1', destination: 'registrations' as const, eventName: 'Adult Learn to Ride' };
const SHIFT = { itemId: 'vol-1', destination: 'volunteers' as const, eventName: 'Bike parking' };
const NOW = new Date('2026-12-22T20:00:00Z');

const choice = (question: string, answer: string | null = 'Road bike', type = 'multiple_choice'): EventbriteAnswer => ({ question_id: '60', question, type, answer });
const attendee = (...answers: EventbriteAnswer[]): EventbriteAttendee => ({ id: 'a1', event_id: '9001', answers });
const onForm = (text: string, type = 'radio'): EventbriteQuestion => ({ id: '60', type, question: { text } });

function row(id: string, name: string, key: string, { ticked = false, columnId = '', sameAs = '' } = {}): MondayItemColumns {
  return mondayItem(id, name, { l_key: key, l_save: ticked ? 'v' : '', l_col: columnId, l_same: sameAs }, { values: { l_save: ticked ? '{"checked":true}' : null } });
}
const bike = (opts: Parameters<typeof row>[3] = {}, id = 'q-1') => row(id, BIKE, BIKE_KEY, opts);

function event(overrides: Partial<EventbriteEvent> = {}): EventbriteEvent {
  return {
    id: '9001', name: { text: 'Adult Learn to Ride' }, status: 'live', start: { utc: '2027-01-15T02:00:00Z' }, end: { utc: '2027-01-15T04:00:00Z' },
    organizer_id: 'org-public', organizer: { name: 'Silicon Valley Bicycle Coalition' }, ...overrides,
  };
}
const shiftEvent = () => event({ id: '9002', name: { text: 'Bike parking' }, organizer_id: 'org-volunteering' });

function setup(rows: MondayItemColumns[] = [], questions: EventbriteQuestion[] = []) {
  const config = testConfig();
  config.attendeeSync.questionList = { boardId: 900, keyColumn: 'l_key', seenOnColumn: 'l_seen', saveColumn: 'l_save', columnIdColumn: 'l_col', askedOnColumn: 'l_asked', sameAsColumn: 'l_same' };
  const mondayClient = {
    listBoardItems: vi.fn().mockResolvedValue(rows),
    createItem: vi.fn().mockResolvedValue({ id: 'q-new' }),
    changeColumnValues: vi.fn().mockResolvedValue(undefined),
    ensureDropdownColumn: vi.fn().mockResolvedValue('dropdown_new'),
  };
  const eventbriteClient = { getQuestions: vi.fn().mockResolvedValue(questions), getEvent: vi.fn() };
  const deps = { config, mondayClient, eventbriteClient, questionRows: {}, orderStore: {}, eventStore: {}, attendeeStore: {}, queue: {} } as unknown as ProcessBatchDeps;
  return { deps, mondayClient, eventbriteClient, config };
}

const quiet = () => vi.spyOn(console, 'warn').mockImplementation(() => {});

afterEach(() => vi.restoreAllMocks());

describe('listableAnswers', () => {
  const keys = (...answers: EventbriteAnswer[]) => listableAnswers(attendee(...answers), 'registrations', testConfig()).map((a) => a.key);

  it('takes a multiple-choice question with its ticked choices', () => {
    expect(listableAnswers(attendee(choice(` ${BIKE} `, 'Road bike | E-bike | Road bike')), 'registrations', testConfig()))
      .toEqual([{ key: BIKE_KEY, question: BIKE, labels: ['Road bike', 'E-bike'] }]);
  });

  it('never takes typed text, a blank answer or a question the Worker already reads', () => {
    expect(keys(
      choice(BIKE, 'typed', 'text'), choice(BIKE, null), choice(BIKE, ' '),
      choice(HEARD, 'Eventbrite'), choice('Home ZIP code'), choice('Where do you work?'),
    )).toEqual([]);
  });

  it('takes the Heard About It question on a volunteer form, where nothing else reads it', () => {
    expect(listableAnswers(attendee(choice(HEARD, 'Eventbrite')), 'volunteers', testConfig())).toHaveLength(1);
  });

  it.each([
    'Do you have any medical conditions?', 'Do you need an accommodation?', 'Food allergies', 'Emergency contact relationship', 'I agree to the waiver',
    'Liability release', 'What is your gender?', 'Race / ethnicity', 'What is your age?', 'How old are you?', 'Household income',
    'Are you 18 or older?', 'Are you over 18?', 'Are you at least 16?', 'Are you a minor?', 'Have you ever been convicted of a crime?', 'Is a background check OK?',
    '¿Cuál es su género?', '¿Cuál es su edad?', '¿Tiene alguna condición médica?', 'Contacto de emergencia', '¿Es usted mayor de 18 años?',
  ])('never takes "%s", from an answer or from a form', (question) => {
    expect(keys(choice(question, 'Yes'))).toEqual([]);
    expect(listableQuestions([onForm(question)], 'volunteers', testConfig())).toEqual([]);
  });
});

describe('listableQuestions', () => {
  it('takes only questions with choices, once each', () => {
    const questions = [onForm(BIKE), onForm(BIKE.toUpperCase(), 'dropdown'), onForm('Your shirt size', 'checkbox'), onForm('Anything else?', 'text'), { id: '9', type: 'radio' }, onForm(HEARD)];
    expect(listableQuestions(questions, 'registrations', testConfig()).map((q) => q.key)).toEqual([BIKE_KEY, 'your shirt size']);
  });
});

describe('recordQuestionAnswers', () => {
  it('lists a new question and writes no answer', async () => {
    const { deps, mondayClient } = setup();
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, { l_key: BIKE_KEY, l_seen: 'Adult Learn to Ride', l_asked: { label: 'Classes and rides' } }, { createLabelsIfMissing: true });
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(mondayClient.ensureDropdownColumn).not.toHaveBeenCalled();
  });

  it('works on a list without the Asked on and Same as columns', async () => {
    const { deps, mondayClient, config } = setup();
    delete config.attendeeSync.questionList!.askedOnColumn;
    delete config.attendeeSync.questionList!.sameAsColumn;
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.listBoardItems).toHaveBeenCalledWith(900, ['l_key', 'l_save', 'l_col']);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, { l_key: BIKE_KEY, l_seen: 'Adult Learn to Ride' });
  });

  it('reads the list once for a batch and lists a question once', async () => {
    const { deps, mondayClient } = setup();
    await recordQuestionAnswers(attendee(choice(BIKE), choice('Your shirt size')), TARGET, deps);
    await recordQuestionAnswers(attendee(choice(BIKE.toUpperCase())), { ...TARGET, itemId: 'reg-2' }, deps);
    expect(mondayClient.listBoardItems).toHaveBeenCalledTimes(1);
    expect(mondayClient.createItem).toHaveBeenCalledTimes(2);
  });

  it('writes nothing for a listed question nobody ticked, even with a column', async () => {
    const { deps, mondayClient } = setup([bike({ columnId: 'dropdown_1' })]);
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
  });

  it('makes the column once, on the first answer after the tick, and writes the answers', async () => {
    const { deps, mondayClient } = setup([bike({ ticked: true })]);
    await recordQuestionAnswers(attendee(choice(BIKE, 'Road bike | E-bike')), TARGET, deps);
    await recordQuestionAnswers(attendee(choice(BIKE)), { ...TARGET, itemId: 'reg-2' }, deps);
    expect(mondayClient.ensureDropdownColumn).toHaveBeenCalledTimes(1);
    expect(mondayClient.ensureDropdownColumn).toHaveBeenCalledWith(333, `🔒 ${BIKE}`, expect.stringContaining(BIKE));
    expect(mondayClient.changeColumnValues.mock.calls).toEqual([
      [900, 'q-1', { l_col: 'dropdown_new' }],
      [333, 'reg-1', { dropdown_new: { labels: ['Road bike', 'E-bike'] } }, { createLabelsIfMissing: true }],
      [333, 'reg-2', { dropdown_new: { labels: ['Road bike'] } }, { createLabelsIfMissing: true }],
    ]);
  });

  it('uses the column it already has, from the ticked row when there are two', async () => {
    const { deps, mondayClient } = setup([bike({}, 'q-0'), bike({ ticked: true, columnId: 'dropdown_1' })]);
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.ensureDropdownColumn).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).toHaveBeenCalledWith(333, 'reg-1', { dropdown_1: { labels: ['Road bike'] } }, { createLabelsIfMissing: true });
  });

  it('keeps volunteer questions apart: own row, own tick, a column on Volunteers', async () => {
    const { deps, mondayClient } = setup([bike({ ticked: true, columnId: 'dropdown_1' })]);
    await recordQuestionAnswers(attendee(choice(BIKE)), SHIFT, deps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, expect.objectContaining({ l_key: `volunteering: ${BIKE_KEY}`, l_asked: { label: 'Volunteering' } }), { createLabelsIfMissing: true });
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();

    const ticked = setup([row('q-2', BIKE, `volunteering: ${BIKE_KEY}`, { ticked: true })]);
    await recordQuestionAnswers(attendee(choice(BIKE)), SHIFT, ticked.deps);
    expect(ticked.mondayClient.ensureDropdownColumn).toHaveBeenCalledWith(666, `🔒 ${BIKE}`, expect.any(String));
    expect(ticked.mondayClient.changeColumnValues).toHaveBeenLastCalledWith(666, 'vol-1', { dropdown_new: { labels: ['Road bike'] } }, { createLabelsIfMissing: true });
  });

  describe('Same as', () => {
    it("writes a reworded question's answers to the old question's column, with no tick of its own, and shows it", async () => {
      const { deps, mondayClient } = setup([bike({ ticked: true, columnId: 'dropdown_1' }), row('q-2', REWORDED, REWORDED_KEY, { sameAs: 'what kind of BIKE are you bringing' })]);
      await recordQuestionAnswers(attendee(choice(REWORDED)), TARGET, deps);
      await recordQuestionAnswers(attendee(choice(REWORDED)), { ...TARGET, itemId: 'reg-2' }, deps);
      expect(mondayClient.ensureDropdownColumn).not.toHaveBeenCalled();
      expect(mondayClient.changeColumnValues.mock.calls).toEqual([
        [900, 'q-2', { l_col: 'dropdown_1' }],
        [333, 'reg-1', { dropdown_1: { labels: ['Road bike'] } }, { createLabelsIfMissing: true }],
        [333, 'reg-2', { dropdown_1: { labels: ['Road bike'] } }, { createLabelsIfMissing: true }],
      ]);
    });

    it('follows a chain of rewordings, and joins two wordings on one form', async () => {
      const { deps, mondayClient } = setup([
        bike({ ticked: true, columnId: 'dropdown_1' }), row('q-2', REWORDED, REWORDED_KEY, { sameAs: BIKE, columnId: 'dropdown_1' }), row('q-3', 'Your bike', 'your bike', { sameAs: REWORDED, columnId: 'dropdown_1' }),
      ]);
      await recordQuestionAnswers(attendee(choice('Your bike', 'E-bike'), choice(BIKE)), TARGET, deps);
      expect(mondayClient.changeColumnValues.mock.calls).toEqual([[333, 'reg-1', { dropdown_1: { labels: ['E-bike', 'Road bike'] } }, { createLabelsIfMissing: true }]]);
    });

    it("sends a new wording of Heard About It's question to that column, under its own labels", async () => {
      const { deps, mondayClient } = setup([row('q-2', 'How did you hear of us?', 'how did you hear of us', { sameAs: HEARD })]);
      await recordQuestionAnswers(attendee(choice('How did you hear of us?', 'vta  website | A friend')), TARGET, deps);
      expect(mondayClient.changeColumnValues).toHaveBeenLastCalledWith(333, 'reg-1', { att_heard_col: { labels: ['VTA website', 'A friend'] } }, { createLabelsIfMissing: true });
    });

    it.each([
      ['a question nobody ticked', [bike({ columnId: 'dropdown_1' }), row('q-2', REWORDED, REWORDED_KEY, { sameAs: BIKE })], false],
      ['a wording not on the list, even when ticked', [row('q-2', REWORDED, REWORDED_KEY, { ticked: true, sameAs: 'Something else' })], true],
      ['itself', [row('q-2', REWORDED, REWORDED_KEY, { ticked: true, sameAs: REWORDED })], true],
      ['each other', [bike({ ticked: true, sameAs: REWORDED }), row('q-2', REWORDED, REWORDED_KEY, { sameAs: BIKE })], true],
      ["a volunteer form's question", [row('q-1', BIKE, `volunteering: ${BIKE_KEY}`, { ticked: true, columnId: 'dropdown_1' }), row('q-2', REWORDED, REWORDED_KEY, { sameAs: BIKE })], true],
    ])('saves nothing when it names %s', async (_what, rows, warns) => {
      const warn = quiet();
      const { deps, mondayClient } = setup(rows);
      await recordQuestionAnswers(attendee(choice(REWORDED)), TARGET, deps);
      expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
    });
  });

  it('never throws and never logs the answer; the next message asks again after a failed read', async () => {
    const warn = quiet();
    const { deps, mondayClient } = setup([bike({ ticked: true, columnId: 'dropdown_1' })]);
    mondayClient.listBoardItems.mockRejectedValueOnce(new Error('Monday down'));
    await recordQuestionAnswers(attendee(choice(BIKE, 'answer-fixture')), TARGET, deps);
    expect(warn.mock.calls.flat().join(' ')).toContain('Monday down');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('answer-fixture');
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.changeColumnValues).toHaveBeenCalledTimes(1);
  });

  it('does nothing for another kind of event, with the list off, or in a dry run', async () => {
    const { deps, mondayClient, config } = setup([bike({ ticked: true, columnId: 'dropdown_1' })]);
    await recordQuestionAnswers(attendee(choice(BIKE)), { ...TARGET, destination: null }, deps);
    const dry = dryRunConsumerDeps(deps, { worker: 'eventbrite-sync', environment: 'sandbox', mode: 'off', logLevel: 'normal', deliveryId: 'd', piiKeys: [] }, 'attendee');
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, dry);
    config.attendeeSync.questionList = null;
    await recordQuestionAnswers(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.listBoardItems).not.toHaveBeenCalled();
  });
});

describe('listFormQuestions', () => {
  it("lists a form's new questions before anyone answers, and leaves known ones", async () => {
    const { deps, mondayClient, eventbriteClient } = setup([bike()], [onForm(BIKE), onForm('Your shirt size'), onForm('Anything else?', 'text')]);
    expect(await listFormQuestions(event({ status: 'draft' }), NOW, deps)).toBe(1);
    expect(eventbriteClient.getQuestions).toHaveBeenCalledWith('9001');
    expect(mondayClient.createItem.mock.calls.map((c) => c[1])).toEqual(['Your shirt size']);
  });

  it('lists a volunteer form for Volunteering', async () => {
    const { deps, mondayClient } = setup([bike()], [onForm(BIKE)]);
    expect(await listFormQuestions(shiftEvent(), NOW, deps)).toBe(1);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, expect.objectContaining({ l_asked: { label: 'Volunteering' } }), expect.anything());
  });

  it('reads no form for an ended, canceled, pledge or bike parking event, or with the list off', async () => {
    const { deps, eventbriteClient, config } = setup([], [onForm(BIKE)]);
    const pledge = { ...deps, config: withPledge(config) };
    await listFormQuestions(event({ status: 'completed' }), NOW, deps);
    await listFormQuestions(event({ end: { utc: '2026-12-01T04:00:00Z' } }), NOW, deps);
    await listFormQuestions(event({ event_sales_status: { message_code: 'event_cancelled' } }), NOW, deps);
    await listFormQuestions(event({ organizer: { name: 'SVBC (Bike Parking)' } }), NOW, deps);
    await listFormQuestions(event({ id: '9100' }), NOW, pledge);
    config.attendeeSync.questionList = null;
    await listFormQuestions(event(), NOW, deps);
    expect(eventbriteClient.getQuestions).not.toHaveBeenCalled();
  });

  it('never throws', async () => {
    const warn = quiet();
    const { deps, eventbriteClient } = setup();
    eventbriteClient.getQuestions.mockRejectedValue(new Error('HTTP 503'));
    await expect(listFormQuestions(event(), NOW, deps)).resolves.toBe(0);
    expect(warn.mock.calls[0]![0]).toContain('HTTP 503');
  });
});

describe('sweepFormQuestions', () => {
  it('looks at each upcoming event once, reads the list once, and goes on past one that fails', async () => {
    quiet();
    const { deps, mondayClient, eventbriteClient } = setup([], [onForm(BIKE)]);
    const listEndedBetween = vi.fn().mockResolvedValue(['9001', '9003', '9004', '9002'].map((eventId) => ({ eventId }) as EventRow));
    eventbriteClient.getEvent.mockImplementation(async (id: string) => {
      if (id === '9003') throw new Error('HTTP 500');
      return id === '9004' ? null : id === '9002' ? shiftEvent() : event();
    });
    expect(await sweepFormQuestions(NOW, { ...deps, eventStore: { listEndedBetween } })).toEqual({ events: 2, added: 2, failed: ['9003'] });
    expect(listEndedBetween.mock.calls[0]![0]).toBe(NOW.toISOString());
    expect(mondayClient.listBoardItems).toHaveBeenCalledTimes(1);
  });
});

describe('through the consumer', () => {
  it("lists a form's questions when Eventbrite sends an event update", async () => {
    const { deps, mondayClient, eventbriteClient } = setup([], [onForm(BIKE)]);
    Object.assign(mondayClient, { findItemByColumnValue: vi.fn().mockResolvedValue(null) });
    eventbriteClient.getEvent.mockResolvedValue(event({ start: { utc: '2099-01-15T02:00:00Z' }, end: { utc: '2099-01-15T04:00:00Z' } }));
    const eventStore = fakeEventStore({ getEvent: vi.fn().mockResolvedValue({ eventId: '9001', mondayItemId: '55', startsAt: null, locationKey: null }) });
    await processEvent({ kind: 'event', eventId: '9001', action: 'event.updated' }, { ...deps, eventStore } as unknown as ProcessBatchDeps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, expect.objectContaining({ l_seen: 'Adult Learn to Ride' }), expect.anything());
  });

  it.each([
    ['a class', event(), 333],
    ['a volunteer shift', shiftEvent(), 666],
  ])("writes a ticked answer on %s to that sign-up's board", async (_what, ev, boardId) => {
    const rows = [bike({ ticked: true, columnId: 'dropdown_1' }), row('q-2', BIKE, `volunteering: ${BIKE_KEY}`, { ticked: true, columnId: 'dropdown_1' })];
    const { deps, mondayClient, eventbriteClient } = setup(rows);
    Object.assign(mondayClient, { findItemByColumnValue: vi.fn().mockResolvedValue(null), findItemsByColumnValues: vi.fn().mockResolvedValue([]), createItem: vi.fn().mockResolvedValue({ id: 'new-1' }) });
    Object.assign(eventbriteClient, { getEvent: vi.fn().mockResolvedValue(ev), getAttendee: vi.fn().mockResolvedValue(attendee(choice(BIKE))) });
    const full = {
      ...deps,
      eventStore: fakeEventStore({ getEvent: vi.fn().mockResolvedValue({ eventId: ev.id, mondayItemId: '55', status: 'written' }) }),
      attendeeStore: fakeAttendeeStore({ getAttendee: vi.fn().mockResolvedValue({ attendeeId: 'a1', eventId: ev.id, mondayItemId: null, matchedPersonItemId: null, writtenAt: null }) }),
    } as unknown as ProcessBatchDeps;
    await processAttendee({ kind: 'attendee', eventId: ev.id, attendeeId: 'a1', action: 'attendee.updated' }, full);
    expect(mondayClient.changeColumnValues).toHaveBeenCalledWith(boardId, 'new-1', { dropdown_1: { labels: ['Road bike'] } }, { createLabelsIfMissing: true });
  });
});
