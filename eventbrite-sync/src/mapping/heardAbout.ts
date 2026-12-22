import type { EventbriteAttendee } from '../eventbrite/client';
import type { HeardAboutConfig } from '../types';

// Eventbrite joins a multiple-choice answer's ticked options with " | ".
const CHOICE_SEPARATOR = '|';

// Staff type the question onto each form by hand, so case, accents, punctuation and spacing don't count.
const normalized = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The Heard About It labels for the attendee's answer to "How did you find out about this class?",
 * or [] for none: the ones in `choices` in config order, then any new ones. A choice nobody listed is
 * written as it stands when the question is multiple choice, because staff wrote it on the form. On any
 * other type it may be text a person typed, so it is left out with a warning that never carries it.
 */
export function heardAboutFromAnswers(attendee: EventbriteAttendee, heardAbout: HeardAboutConfig): string[] {
  const questions = heardAbout.questions.map(normalized);
  const labels = new Map(Object.entries(heardAbout.choices).map(([choice, label]) => [normalized(choice), label] as const));
  const found = new Set<string>();
  const added = new Map<string, string>();
  let unknown = 0;
  for (const entry of Array.isArray(attendee.answers) ? attendee.answers : []) {
    if (typeof entry?.question !== 'string' || !questions.includes(normalized(entry.question))) continue;
    if (typeof entry.answer !== 'string') continue;
    for (const text of entry.answer.split(CHOICE_SEPARATOR)) {
      const choice = normalized(text);
      if (choice === '') continue;
      const label = labels.get(choice);
      if (label !== undefined) found.add(label);
      else if (entry.type === 'multiple_choice') added.set(choice, text.replace(/\s+/g, ' ').trim());
      else unknown++;
    }
  }
  if (unknown > 0) {
    console.warn(`eventbrite-sync consumer: attendee "${attendee.id}": ${unknown} Heard About It answer(s) not multiple choice and not in attendeeSync.heardAbout.choices; left out`);
  }
  return [...[...new Set(labels.values())].filter((label) => found.has(label)), ...added.values()];
}
