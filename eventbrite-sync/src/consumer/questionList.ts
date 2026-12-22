import { PLACEHOLDER_COLUMN_ID } from '../config';
import type { EventStore } from '../db/events';
import type { EventbriteAttendee, EventbriteEvent, EventbriteQuestion } from '../eventbrite/client';
import { EMPLOYER_QUESTION } from '../mapping/employer';
import { effectiveEventStatus, mapEvent } from '../mapping/event';
import { choicesOf, heardAboutLabel, normalizedText } from '../mapping/heardAbout';
import { ZIP_QUESTION } from '../mapping/homeZip';
import type { MondayItemColumns } from '../monday/client';
import type { EventbriteSyncConfig, QuestionListConfig } from '../types';
import { errorMessage } from '../util/errorMessage';
import type { ProcessBatchDeps } from './processBatch';

// Never listed, so nobody can tick them: answers about health, emergency contacts, waivers or who a
// person is must not reach Monday (docs/superpowers/specs/2026-11-04-event-counts-design.md, "Failed
// if"). Matched on normalizedText. Too wide is fine (a "race" may be a bike race): the answer stays in Eventbrite.
const NEVER_LISTED = new RegExp(
  '\\b(' +
    [
      'medic\\w*', 'health\\w*', 'condition\\w*', 'allerg\\w*', 'disab\\w*', 'accommodat\\w*', 'accessib\\w*', 'injur\\w*', 'diet\\w*', 'pregnan\\w*', 'emergenc\\w*',
      'waiver\\w*', 'liabilit\\w*', 'release', 'consent\\w*', 'agree\\w*', 'acknowledg\\w*',
      'older', 'younger', 'minor\\w*', 'adult\\w*', '(?:over|under|least) \\d+', 'convict\\w*', 'criminal\\w*', 'felon\\w*', 'background check\\w*',
      'gender\\w*', 'sex\\w*', 'pronoun\\w*', 'race', 'racial', 'ethnic\\w*', 'age', 'old', 'birth\\w*', 'income\\w*', 'salary', 'relig\\w*', 'immigra\\w*', 'citizen\\w*', 'veteran\\w*',
      'salud', 'condicion\\w*', 'alergi\\w*', 'discapacid\\w*', 'lesion\\w*', 'embaraz\\w*', 'exencion', 'acept\\w*', 'acuerdo',
      'mayor', 'menor', 'anos', 'genero', 'raza', 'etni\\w*', 'edad', 'nacimiento', 'ingresos', 'inmigra\\w*', 'ciudadan\\w*',
    ].join('|') +
    ')\\b'
);

const MAX_KEY = 255;
const MAX_TITLE = 100;
const DAY_MS = 24 * 60 * 60 * 1000;
// How far ahead the daily look at forms goes.
const FORMS_WINDOW_DAYS = 400;
// The event statuses whose form can still change what someone is asked.
const OPEN_STATUSES = new Set(['draft', 'live', 'started']);
// The question types whose answers are the form's own choices. The form's own question list names the
// first three; an attendee's answer calls them all `multiple_choice`.
const CHOICE_TYPES = new Set(['radio', 'dropdown', 'checkbox', 'multiple_choice']);

// Where a question's answers go: classes and rides to Event Registrations, volunteer sign-ups to
// Volunteers. Each has its own rows on the list, so each is ticked on its own.
export type Destination = 'registrations' | 'volunteers';
const ASKED_ON: Record<Destination, string> = { registrations: 'Classes and rides', volunteers: 'Volunteering' };
// normalizedText never leaves a colon in a wording, so the two sets of keys can't meet.
const KEY_PREFIX: Record<Destination, string> = { registrations: '', volunteers: 'volunteering: ' };

type ListDeps = Pick<ProcessBatchDeps, 'config' | 'mondayClient' | 'questionRows'>;

export interface QuestionAnswer {
  // The wording that finds its row on the list, however staff punctuate it on each form.
  key: string;
  question: string;
  labels: string[];
}

/** Where the answers on an event of this program go, or null for one the list never covers (bike parking, private). */
export function destinationOf(program: string | null, config: EventbriteSyncConfig): Destination | null {
  if (program === null) return null;
  if (config.attendeeSync.volunteerPrograms.includes(program)) return 'volunteers';
  return config.attendeeSync.zipPrograms.includes(program) ? 'registrations' : null;
}

// A question's key and tidied wording when the list may hold it: not one this Worker already reads
// for that board, and never one in NEVER_LISTED.
function listable(wording: string, destination: Destination, config: EventbriteSyncConfig): { key: string; question: string } | null {
  // Volunteer sign-ups have no Heard About It column, so that question is one to list there.
  const handled = [...(destination === 'registrations' ? config.attendeeSync.heardAbout.questions : []), ...config.newsletterOptIn.questions].map(normalizedText);
  const question = wording.replace(/\s+/g, ' ').trim();
  const key = normalizedText(question);
  if (key === '' || handled.includes(key) || NEVER_LISTED.test(key)) return null;
  if (ZIP_QUESTION.test(question) || EMPLOYER_QUESTION.test(question)) return null;
  return { key, question };
}

/**
 * The attendee's multiple-choice answers that the question list may hold. Only Eventbrite's
 * `multiple_choice` type, whose answers are the form's own choices; text a person typed is never returned.
 */
export function listableAnswers(attendee: EventbriteAttendee, destination: Destination, config: EventbriteSyncConfig): QuestionAnswer[] {
  const found = new Map<string, QuestionAnswer>();
  for (const entry of Array.isArray(attendee.answers) ? attendee.answers : []) {
    if (entry?.type !== 'multiple_choice' || typeof entry.question !== 'string' || typeof entry.answer !== 'string') continue;
    const known = listable(entry.question, destination, config);
    const labels = [...new Set(choicesOf(entry.answer))];
    if (known !== null && labels.length > 0) found.set(known.key, { ...known, labels });
  }
  return [...found.values()];
}

/** The multiple-choice questions on an event's form that the list may hold, before anyone has answered. */
export function listableQuestions(questions: EventbriteQuestion[], destination: Destination, config: EventbriteSyncConfig): { key: string; question: string }[] {
  const found = new Map<string, { key: string; question: string }>();
  for (const entry of questions) {
    const wording = entry?.question?.text;
    if (typeof wording !== 'string' || !CHOICE_TYPES.has(entry.type ?? '')) continue;
    const known = listable(wording, destination, config);
    if (known !== null) found.set(known.key, known);
  }
  return [...found.values()];
}

// A checkbox's stored value; Monday writes it as true or "true".
function isTicked(row: MondayItemColumns, columnId: string): boolean {
  try {
    const value = JSON.parse(row.values[columnId] ?? 'null') as { checked?: unknown } | null;
    return value?.checked === true || value?.checked === 'true';
  } catch {
    return false;
  }
}

/**
 * Writes the attendee's answers to the questions staff ticked, each to its own dropdown on the board the
 * sign-up is on (made on the first answer after the tick), and lists any question not on the list yet.
 * Its own write after the sign-up is recorded, and it never throws: a missing column or a Monday refusal
 * must not cost a sign-up. A miss is picked up by the attendee's next update, or by
 * scripts/backfill-attendees.mjs. Never logs an answer.
 */
export async function recordQuestionAnswers(attendee: EventbriteAttendee, target: { itemId: string; destination: Destination | null; eventName: string }, deps: ListDeps): Promise<void> {
  const list = deps.config.attendeeSync.questionList;
  const { destination } = target;
  if (list === null || destination === null) return;
  const boardId = boardOf(destination, deps.config);
  if (boardId === null) return;
  try {
    const labels = new Map<string, Set<string>>();
    for (const answer of listableAnswers(attendee, destination, deps.config)) {
      const columnId = await columnFor(answer, target.eventName, { list, destination, boardId, deps });
      if (columnId === null) continue;
      // Heard About It keeps one label per choice, whatever the question's wording or language.
      const own = columnId === heardAboutColumn(destination, deps.config) ? answer.labels.map((label) => heardAboutLabel(label, deps.config.attendeeSync.heardAbout)) : answer.labels;
      // Two wordings of one question on the same form share a column.
      labels.set(columnId, new Set([...(labels.get(columnId) ?? []), ...own]));
    }
    if (labels.size === 0) return;
    const values = Object.fromEntries([...labels].map(([columnId, set]) => [columnId, { labels: [...set] }]));
    await deps.mondayClient.changeColumnValues(boardId, target.itemId, values, { createLabelsIfMissing: true });
  } catch (err) {
    console.warn(`eventbrite-sync consumer: attendee "${attendee.id}": question list answers not written: ${errorMessage(err)}`);
  }
}

/**
 * Lists the questions on an event's form that aren't on the list yet, so staff can tick one before
 * anyone signs up. Reads the form only, never an attendee. Never throws: the list is a view that the
 * event's next update, the daily look or the first answer corrects. Returns how many rows it added.
 */
export async function listFormQuestions(event: EventbriteEvent, now: Date, deps: ListDeps & Pick<ProcessBatchDeps, 'eventbriteClient'>): Promise<number> {
  const { config, eventbriteClient } = deps;
  const list = config.attendeeSync.questionList;
  if (list === null || !eventbriteClient.getQuestions) return 0;
  // A pledge's questions are mapped one by one in config (pledge.events).
  if (config.pledge?.events[event.id] !== undefined) return 0;
  const { program, endsAt, eventName } = mapEvent(event, config, now);
  const destination = destinationOf(program, config);
  if (destination === null || !OPEN_STATUSES.has(effectiveEventStatus(event) ?? '')) return 0;
  if (endsAt !== null && Date.parse(endsAt) <= now.getTime()) return 0;
  let added = 0;
  try {
    for (const question of listableQuestions(await eventbriteClient.getQuestions(event.id), destination, config)) {
      const rows = await rowsOf(list, deps);
      if (findRow(rows, keyOf(destination, question.key), list) !== undefined) continue;
      await addRow(question, eventName, destination, rows, list, deps);
      added++;
    }
  } catch (err) {
    console.warn(`eventbrite-sync: event "${event.id}": form questions not listed: ${errorMessage(err)}`);
  }
  return added;
}

/**
 * The daily look at every upcoming event's form. Eventbrite may not send an event update when only the
 * order form changes (nothing we found says it does), so without this a question added to a live
 * event could wait for its first answer.
 */
export async function sweepFormQuestions(now: Date, deps: ListDeps & Pick<ProcessBatchDeps, 'eventbriteClient'> & { eventStore: Pick<EventStore, 'listEndedBetween'> }): Promise<{ events: number; added: number; failed: string[] }> {
  // The ledger's events whose end is still ahead.
  const upcoming = await deps.eventStore.listEndedBetween(now.toISOString(), new Date(now.getTime() + FORMS_WINDOW_DAYS * DAY_MS).toISOString());
  const shared = { ...deps, questionRows: {} };
  const result = { events: 0, added: 0, failed: [] as string[] };
  for (const { eventId } of upcoming) {
    try {
      const event = await deps.eventbriteClient.getEvent(eventId);
      if (event === null) continue;
      result.events++;
      result.added += await listFormQuestions(event, now, shared);
    } catch (err) {
      console.warn(`eventbrite-sync question list: event "${eventId}" not read: ${errorMessage(err)}`);
      result.failed.push(eventId);
    }
  }
  return result;
}

const boardOf = (destination: Destination, config: EventbriteSyncConfig): number | null =>
  config.monday.boards[destination === 'volunteers' ? 'volunteers' : 'event-registrations'] ?? null;

// Heard About It's column, for the board that has one.
function heardAboutColumn(destination: Destination, config: EventbriteSyncConfig): string | null {
  const columnId = config.attendeeSync.registrations.heardAboutColumn;
  return destination === 'registrations' && columnId !== PLACEHOLDER_COLUMN_ID ? columnId : null;
}

const keyOf = (destination: Destination, key: string): string => `${KEY_PREFIX[destination]}${key}`.slice(0, MAX_KEY);

// The whole list, read once for a batch: it is a few dozen rows, and one read costs less than one per
// question. Rows added or changed in the batch are kept up to date in place.
function rowsOf(list: QuestionListConfig, deps: ListDeps): Promise<MondayItemColumns[]> {
  const { mondayClient } = deps;
  if (!mondayClient.listBoardItems) throw new Error('this Monday client cannot read the question list');
  const cache = deps.questionRows ?? {};
  if (cache.rows === undefined) {
    const read = mondayClient.listBoardItems(list.boardId, [list.keyColumn, list.saveColumn, list.columnIdColumn, ...(list.sameAsColumn ? [list.sameAsColumn] : [])]);
    cache.rows = read;
    // A failed read is not kept: the next message asks again.
    read.catch(() => { cache.rows = undefined; });
  }
  return cache.rows;
}

// Two rows are possible when a create's answer was lost; the one staff ticked counts.
function findRow(rows: MondayItemColumns[], key: string, list: QuestionListConfig): MondayItemColumns | undefined {
  const same = rows.filter((row) => (row.columns[list.keyColumn] ?? '').trim() === key);
  return same.find((row) => isTicked(row, list.saveColumn)) ?? same[0];
}

async function addRow({ key, question }: { key: string; question: string }, eventName: string, destination: Destination, rows: MondayItemColumns[], list: QuestionListConfig, deps: ListDeps): Promise<void> {
  const name = question.slice(0, MAX_KEY);
  const values: Record<string, unknown> = { [list.keyColumn]: keyOf(destination, key), [list.seenOnColumn]: eventName };
  if (list.askedOnColumn) values[list.askedOnColumn] = { label: ASKED_ON[destination] };
  const { id } = await deps.mondayClient.createItem(list.boardId, name, values, ...(list.askedOnColumn ? [{ createLabelsIfMissing: true }] : []));
  rows.push({ id, name, state: 'active', columns: { [list.keyColumn]: keyOf(destination, key) }, values: {} });
}

interface Lookup {
  list: QuestionListConfig;
  destination: Destination;
  boardId: number;
  deps: ListDeps;
}

// The column a question's answers go to, or null when it is new (now listed) or nobody said to save it.
async function columnFor(answer: QuestionAnswer, eventName: string, lookup: Lookup): Promise<string | null> {
  const { list, destination, deps } = lookup;
  const rows = await rowsOf(list, deps);
  const row = findRow(rows, keyOf(destination, answer.key), list);
  if (row === undefined) {
    await addRow(answer, eventName, destination, rows, list, deps);
    return null;
  }
  const target = followSameAs(row, rows, lookup);
  if (target === null) return null;
  const columnId = typeof target === 'string' ? target : await savedColumn(target, lookup);
  // Shown on the reworded question's row too, so staff see that Same as found its question.
  if (columnId !== null && target !== row) await setColumnId(row, columnId, lookup);
  return columnId;
}

/**
 * The row whose column a question uses: its own, or the one its Same as names, by wording, on the same
 * kind of event. Heard About It's question is not on the list, so naming it gives its column id. Null
 * when Same as names no question, or goes round in a circle: saving to a new column would split the
 * answers staff asked to keep together.
 */
function followSameAs(row: MondayItemColumns, rows: MondayItemColumns[], { list, destination, deps }: Lookup): MondayItemColumns | string | null {
  const seen = new Set<string>();
  let current = row;
  for (;;) {
    const sameAs = list.sameAsColumn ? normalizedText(current.columns[list.sameAsColumn] ?? '') : '';
    if (sameAs === '') return current;
    seen.add(current.id);
    const heardAbout = heardAboutColumn(destination, deps.config);
    if (heardAbout !== null && deps.config.attendeeSync.heardAbout.questions.some((question) => normalizedText(question) === sameAs)) return heardAbout;
    const next = findRow(rows, keyOf(destination, sameAs), list);
    if (next === undefined || seen.has(next.id)) {
      console.warn(`eventbrite-sync question list: item ${current.id}: Same as ${next === undefined ? 'matches no question' : 'goes round in a circle'}; its answers are not saved`);
      return null;
    }
    current = next;
  }
}

// A ticked row's column, made when it has none yet.
async function savedColumn(row: MondayItemColumns, lookup: Lookup): Promise<string | null> {
  const { list, boardId, deps } = lookup;
  if (!isTicked(row, list.saveColumn)) return null;
  const known = (row.columns[list.columnIdColumn] ?? '').trim();
  if (known !== '') return known;
  if (!deps.mondayClient.ensureDropdownColumn) return null;
  const columnId = await deps.mondayClient.ensureDropdownColumn(
    boardId,
    `🔒 ${row.name.slice(0, MAX_TITLE)}`,
    `What the attendee picked for "${row.name}" on Eventbrite. Made and written by the eventbrite-sync integration because the question is ticked on the question list. Edits are overwritten.`
  );
  await setColumnId(row, columnId, lookup);
  return columnId;
}

async function setColumnId(row: MondayItemColumns, columnId: string, { list, deps }: Lookup): Promise<void> {
  if ((row.columns[list.columnIdColumn] ?? '').trim() === columnId) return;
  await deps.mondayClient.changeColumnValues(list.boardId, row.id, { [list.columnIdColumn]: columnId });
  row.columns[list.columnIdColumn] = columnId;
}
