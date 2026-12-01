import type { EventbriteAttendee } from '../eventbrite/client';
import type { NewsletterOptInConfig } from '../types';

// Eventbrite joins a multiple-choice answer's ticked options with " | ".
const CHOICE_SEPARATOR = '|';

const normalized = (value: string): string => value.trim().toLowerCase();

/**
 * Whether the attendee asked for the newsletter: a question whose wording is listed in
 * `questions`, answered with one of `yesAnswers`. Both are exact matches (case and surrounding
 * space aside), never a pattern: this is consent, so a question nobody configured is never read
 * as one, however it is answered.
 */
export function newsletterOptInFrom(attendee: EventbriteAttendee, optIn: NewsletterOptInConfig): boolean {
  const questions = optIn.questions.map(normalized);
  const yesAnswers = optIn.yesAnswers.map(normalized);
  const answers = Array.isArray(attendee.answers) ? attendee.answers : [];
  return answers.some((entry) => {
    if (typeof entry?.question !== 'string' || !questions.includes(normalized(entry.question))) return false;
    if (typeof entry.answer !== 'string') return false;
    return entry.answer.split(CHOICE_SEPARATOR).some((choice) => yesAnswers.includes(normalized(choice)));
  });
}
