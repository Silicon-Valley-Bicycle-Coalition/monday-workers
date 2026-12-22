import { afterEach, describe, expect, it, vi } from 'vitest';
import { listableAnswers, recordClassQuestions } from './classQuestions';
import { dryRunConsumerDeps } from '../writeSwitch';
import { mondayItem } from '../test/mondayItem';
import { testConfig } from '../test/testConfig';
import type { EventbriteAnswer, EventbriteAttendee } from '../eventbrite/client';
import type { MondayItemColumns } from '../monday/client';
import type { ProcessBatchDeps } from './processBatch';

const BIKE = 'What kind of bike are you bringing?';
const TARGET = { itemId: 'reg-1', program: 'Public', eventName: 'Adult Learn to Ride' };

const choice = (question: string, answer: string | null = 'Road bike', type = 'multiple_choice'): EventbriteAnswer => ({ question_id: '60', question, type, answer });
const attendee = (...answers: EventbriteAnswer[]): EventbriteAttendee => ({ id: 'a1', event_id: '9001', answers });

function row(ticked: boolean, columnId = '', id = 'q-1'): MondayItemColumns {
  const item = mondayItem(id, BIKE, { l_save: ticked ? 'v' : '', l_col: columnId });
  return { ...item, values: { ...item.values, l_save: ticked ? '{"checked":true}' : null } };
}

function setup(rows: MondayItemColumns[] = []) {
  const config = testConfig();
  config.attendeeSync.questionList = { boardId: 900, keyColumn: 'l_key', seenOnColumn: 'l_seen', saveColumn: 'l_save', columnIdColumn: 'l_col' };
  const mondayClient = {
    findItemsByColumnValues: vi.fn().mockResolvedValue(rows),
    createItem: vi.fn().mockResolvedValue({ id: 'q-new' }),
    changeColumnValues: vi.fn().mockResolvedValue(undefined),
    ensureDropdownColumn: vi.fn().mockResolvedValue('dropdown_new'),
  };
  const deps = { config, mondayClient, classQuestionColumns: new Map(), orderStore: {}, eventStore: {}, attendeeStore: {}, queue: {} } as unknown as ProcessBatchDeps;
  return { deps, mondayClient, config };
}

afterEach(() => vi.restoreAllMocks());

describe('listableAnswers', () => {
  const keys = (...answers: EventbriteAnswer[]) => listableAnswers(attendee(...answers), testConfig()).map((a) => a.key);

  it('takes a multiple-choice question with its ticked choices', () => {
    expect(listableAnswers(attendee(choice(` ${BIKE} `, 'Road bike | E-bike | Road bike')), testConfig()))
      .toEqual([{ key: 'what kind of bike are you bringing', question: BIKE, labels: ['Road bike', 'E-bike'] }]);
  });

  it('never takes typed text, a blank answer or a question the Worker already reads', () => {
    expect(keys(
      choice(BIKE, 'typed', 'text'), choice(BIKE, null), choice(BIKE, ' '),
      choice('How did you find out about this class?', 'Eventbrite'), choice('Home ZIP code'), choice('Where do you work?'),
    )).toEqual([]);
  });

  it.each([
    'Do you have any medical conditions?', 'Do you need an accommodation?', 'Food allergies', 'Emergency contact relationship', 'I agree to the waiver',
    'Liability release', 'What is your gender?', 'Race / ethnicity', 'What is your age?', 'How old are you?', 'Household income',
    '¿Cuál es su género?', '¿Cuál es su edad?', '¿Tiene alguna condición médica?', 'Contacto de emergencia',
  ])('never takes "%s"', (question) => {
    expect(keys(choice(question, 'Yes'))).toEqual([]);
  });
});

describe('recordClassQuestions', () => {
  it('lists a new question and writes no answer', async () => {
    const { deps, mondayClient } = setup();
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.createItem).toHaveBeenCalledWith(900, BIKE, { l_key: 'what kind of bike are you bringing', l_seen: 'Adult Learn to Ride' });
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
    expect(mondayClient.ensureDropdownColumn).not.toHaveBeenCalled();
  });

  it('lists it once for a batch', async () => {
    const { deps, mondayClient } = setup();
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    await recordClassQuestions(attendee(choice(BIKE.toUpperCase())), { ...TARGET, itemId: 'reg-2' }, deps);
    expect(mondayClient.findItemsByColumnValues).toHaveBeenCalledTimes(1);
    expect(mondayClient.createItem).toHaveBeenCalledTimes(1);
  });

  it('writes nothing for a listed question nobody ticked, even with a column', async () => {
    const { deps, mondayClient } = setup([row(false, 'dropdown_1')]);
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.createItem).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).not.toHaveBeenCalled();
  });

  it('makes the column on the first answer after the tick, records its id, and writes the answer', async () => {
    const { deps, mondayClient } = setup([row(true)]);
    await recordClassQuestions(attendee(choice(BIKE, 'Road bike | E-bike')), TARGET, deps);
    expect(mondayClient.ensureDropdownColumn).toHaveBeenCalledWith(333, `🔒 ${BIKE}`, expect.stringContaining(BIKE));
    expect(mondayClient.changeColumnValues.mock.calls).toEqual([
      [900, 'q-1', { l_col: 'dropdown_new' }],
      [333, 'reg-1', { dropdown_new: { labels: ['Road bike', 'E-bike'] } }, { createLabelsIfMissing: true }],
    ]);
  });

  it('uses the column it already has, from the ticked row when there are two', async () => {
    const { deps, mondayClient } = setup([row(false, '', 'q-0'), row(true, 'dropdown_1')]);
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.ensureDropdownColumn).not.toHaveBeenCalled();
    expect(mondayClient.changeColumnValues).toHaveBeenCalledWith(333, 'reg-1', { dropdown_1: { labels: ['Road bike'] } }, { createLabelsIfMissing: true });
  });

  it('never throws and never logs the answer; the next message asks again after a failed read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { deps, mondayClient } = setup([row(true, 'dropdown_1')]);
    mondayClient.findItemsByColumnValues.mockRejectedValueOnce(new Error('Monday down'));
    await recordClassQuestions(attendee(choice(BIKE, 'answer-fixture')), TARGET, deps);
    expect(warn.mock.calls.flat().join(' ')).toContain('Monday down');
    expect(warn.mock.calls.flat().join(' ')).not.toContain('answer-fixture');
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.changeColumnValues).toHaveBeenCalledTimes(1);
  });

  it('does nothing for another program, with the list off, or in a dry run', async () => {
    const { deps, mondayClient, config } = setup([row(true, 'dropdown_1')]);
    for (const program of ['Volunteering', null]) await recordClassQuestions(attendee(choice(BIKE)), { ...TARGET, program }, deps);
    const dry = dryRunConsumerDeps(deps, { worker: 'eventbrite-sync', environment: 'sandbox', mode: 'off', logLevel: 'normal', deliveryId: 'd', piiKeys: [] }, 'attendee');
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, dry);
    config.attendeeSync.questionList = null;
    await recordClassQuestions(attendee(choice(BIKE)), TARGET, deps);
    expect(mondayClient.findItemsByColumnValues).not.toHaveBeenCalled();
  });
});
