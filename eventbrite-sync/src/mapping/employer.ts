import type { EventbriteAttendee } from '../eventbrite/client';
import type { PledgeEventConfig } from '../types';
import { mappedChoice } from './pledge';

// A question worded just "Company" (SVBC's Bike to the Future forms ask that) counts too; "Company
// name for invoice" is deliberately not matched: it is about billing, not who employs the attendee.
export const EMPLOYER_QUESTION = /employer|where do you work|company you work|empleador|d[oó]nde trabajas|^\s*company\s*[:*?]?\s*$/i;

// A dropdown's Other choice (by its configured label): the employer is typed in its follow-up question.
const OTHER_CHOICE = /^other$/i;

/**
 * The attendee's employer answer, trimmed, or null. A pledge event's question mapped to `employer`
 * wins: a dropdown choice reads as its label in the event's `choices` ("Retired / Jubilado(a)" as
 * "Retired"), and Other is skipped so the typed answer to its follow-up, also mapped, is read. With none mapped, the first non-blank answer to a text question worded like one, skipping
 * a pledge event's `ignoreQuestions` (staff list a question there to mean "don't read it"). Never
 * logs the answer: it is whatever a person typed.
 */
export function employerAnswerFrom(attendee: EventbriteAttendee, pledgeEvent: PledgeEventConfig | null): string | null {
  const answers = Array.isArray(attendee.answers) ? attendee.answers : [];
  const mappedIds = pledgeEvent === null ? [] : Object.keys(pledgeEvent.questions).filter((id) => pledgeEvent.questions[id] === 'employer');
  if (mappedIds.length > 0) {
    for (const entry of answers) {
      if (typeof entry?.question_id !== 'string' || !mappedIds.includes(entry.question_id)) continue;
      const raw = trimmed(entry.answer);
      if (raw === null) continue;
      const value = mappedChoice(raw, pledgeEvent!) ?? raw;
      if (!OTHER_CHOICE.test(value)) return value;
    }
    return null;
  }
  const ignored = pledgeEvent?.ignoreQuestions ?? [];
  for (const entry of answers) {
    if (typeof entry?.question_id === 'string' && ignored.includes(entry.question_id)) continue;
    if (entry?.type !== 'text' || typeof entry.question !== 'string' || !EMPLOYER_QUESTION.test(entry.question)) continue;
    const value = trimmed(entry.answer);
    if (value !== null) return value;
  }
  return null;
}

function trimmed(answer: unknown): string | null {
  if (typeof answer !== 'string') return null;
  const value = answer.trim();
  return value === '' ? null : value;
}
