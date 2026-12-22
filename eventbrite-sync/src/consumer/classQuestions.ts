import type { EventbriteAttendee } from '../eventbrite/client';
import { EMPLOYER_QUESTION } from '../mapping/employer';
import { choicesOf, normalizedText } from '../mapping/heardAbout';
import { ZIP_QUESTION } from '../mapping/homeZip';
import { isActive, type MondayItemColumns } from '../monday/client';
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
      'gender\\w*', 'sex\\w*', 'pronoun\\w*', 'race', 'racial', 'ethnic\\w*', 'age', 'old', 'birth\\w*', 'income\\w*', 'salary', 'relig\\w*', 'immigra\\w*', 'citizen\\w*', 'veteran\\w*',
      'salud', 'condicion\\w*', 'alergi\\w*', 'discapacid\\w*', 'lesion\\w*', 'embaraz\\w*', 'exencion', 'acept\\w*', 'acuerdo',
      'genero', 'raza', 'etni\\w*', 'edad', 'nacimiento', 'ingresos', 'inmigra\\w*', 'ciudadan\\w*',
    ].join('|') +
    ')\\b'
);

const MAX_KEY = 255;
const MAX_TITLE = 100;

export interface QuestionAnswer {
  // The wording that finds its row on the list, however staff punctuate it on each form.
  key: string;
  question: string;
  labels: string[];
}

/**
 * The attendee's multiple-choice answers that a question list may hold: not one this Worker already
 * reads elsewhere, and never one in NEVER_LISTED. Only Eventbrite's `multiple_choice` type, whose
 * answers are the form's own choices; text a person typed is never returned.
 */
export function listableAnswers(attendee: EventbriteAttendee, config: EventbriteSyncConfig): QuestionAnswer[] {
  const handled = [...config.attendeeSync.heardAbout.questions, ...config.newsletterOptIn.questions].map(normalizedText);
  const found = new Map<string, QuestionAnswer>();
  for (const entry of Array.isArray(attendee.answers) ? attendee.answers : []) {
    if (entry?.type !== 'multiple_choice' || typeof entry.question !== 'string' || typeof entry.answer !== 'string') continue;
    const question = entry.question.replace(/\s+/g, ' ').trim();
    const key = normalizedText(question).slice(0, MAX_KEY);
    if (key === '' || handled.includes(key) || NEVER_LISTED.test(key)) continue;
    if (ZIP_QUESTION.test(question) || EMPLOYER_QUESTION.test(question)) continue;
    const labels = [...new Set(choicesOf(entry.answer))];
    if (labels.length > 0) found.set(key, { key, question, labels });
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
 * Lists each new multiple-choice question on the question list, and writes the answers to the ones
 * staff ticked, each to a dropdown of its own on Event Registrations (made on the first answer after
 * the tick). Its own write after the registration is recorded, and it never throws: a missing column
 * or a Monday refusal must not cost a registration. A miss is picked up by the attendee's next
 * update, or by scripts/backfill-attendees.mjs. Never logs an answer.
 */
export async function recordClassQuestions(attendee: EventbriteAttendee, target: { itemId: string; program: string | null; eventName: string }, deps: ProcessBatchDeps): Promise<void> {
  const list = deps.config.attendeeSync.questionList;
  const boardId = deps.config.monday.boards['event-registrations'];
  if (list === null || boardId === null) return;
  // The same events whose forms' zips are read: classes and rides, never volunteering or bike parking.
  if (target.program === null || !deps.config.attendeeSync.zipPrograms.includes(target.program)) return;
  try {
    const values: Record<string, unknown> = {};
    for (const answer of listableAnswers(attendee, deps.config)) {
      const columnId = await columnFor(answer, target.eventName, list, boardId, deps);
      if (columnId !== null) values[columnId] = { labels: answer.labels };
    }
    if (Object.keys(values).length > 0) await deps.mondayClient.changeColumnValues(boardId, target.itemId, values, { createLabelsIfMissing: true });
  } catch (err) {
    console.warn(`eventbrite-sync consumer: attendee "${attendee.id}": class question answers not written: ${errorMessage(err)}`);
  }
}

// The column a question's answers go to, or null when it is new (now listed) or not ticked. Kept for
// the batch, so a class full of registrations reads each row once.
function columnFor(answer: QuestionAnswer, eventName: string, list: QuestionListConfig, boardId: number, deps: ProcessBatchDeps): Promise<string | null> {
  const cache = deps.classQuestionColumns;
  const cached = cache?.get(answer.key);
  if (cached !== undefined) return cached;
  const lookup = findOrListQuestion(answer, eventName, list, boardId, deps);
  cache?.set(answer.key, lookup);
  // A failed read is not kept: the next message asks again.
  lookup.catch(() => cache?.delete(answer.key));
  return lookup;
}

async function findOrListQuestion(answer: QuestionAnswer, eventName: string, list: QuestionListConfig, boardId: number, deps: ProcessBatchDeps): Promise<string | null> {
  const { mondayClient } = deps;
  const rows = (await mondayClient.findItemsByColumnValues(list.boardId, [{ columnId: list.keyColumn, value: answer.key }], [list.saveColumn, list.columnIdColumn])).filter(isActive);
  // Two rows are possible when Monday's search lags a create; the one staff ticked counts.
  const row = rows.find((r) => isTicked(r, list.saveColumn)) ?? rows[0];
  if (row === undefined) {
    await mondayClient.createItem(list.boardId, answer.question.slice(0, MAX_KEY), { [list.keyColumn]: answer.key, [list.seenOnColumn]: eventName });
    return null;
  }
  if (!isTicked(row, list.saveColumn)) return null;
  const known = (row.columns[list.columnIdColumn] ?? '').trim();
  if (known !== '') return known;
  if (!mondayClient.ensureDropdownColumn) return null;
  const columnId = await mondayClient.ensureDropdownColumn(
    boardId,
    `🔒 ${answer.question.slice(0, MAX_TITLE)}`,
    `What the attendee picked for "${answer.question}" on Eventbrite. Made and written by the eventbrite-sync integration because the question is ticked on the question list. Edits are overwritten.`
  );
  await mondayClient.changeColumnValues(list.boardId, row.id, { [list.columnIdColumn]: columnId });
  return columnId;
}
