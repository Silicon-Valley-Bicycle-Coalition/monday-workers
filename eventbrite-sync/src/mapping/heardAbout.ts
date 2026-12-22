import type { EventbriteAttendee } from '../eventbrite/client';
import type { HeardAboutConfig } from '../types';

// Eventbrite joins a multiple-choice answer's ticked options with " | ".
const CHOICE_SEPARATOR = '|';

// Staff type the question onto each form by hand, so case, accents, punctuation and spacing don't count.
const normalized = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * The Heard About It labels for the attendee's answer to "How did you find out about this class?",
 * in config order, or [] for none. Only a choice listed in `choices` counts, whatever the question's type, so text
 * a person typed never reaches the board. A choice nobody listed is left out with a warning that
 * never carries its text.
 */
export function heardAboutFromAnswers(attendee: EventbriteAttendee, heardAbout: HeardAboutConfig): string[] {
  const questions = heardAbout.questions.map(normalized);
  const labels = new Map(Object.entries(heardAbout.choices).map(([choice, label]) => [normalized(choice), label] as const));
  const found = new Set<string>();
  let unknown = 0;
  for (const entry of Array.isArray(attendee.answers) ? attendee.answers : []) {
    if (typeof entry?.question !== 'string' || !questions.includes(normalized(entry.question))) continue;
    if (typeof entry.answer !== 'string') continue;
    for (const choice of entry.answer.split(CHOICE_SEPARATOR).map(normalized)) {
      if (choice === '') continue;
      const label = labels.get(choice);
      if (label === undefined) unknown++;
      else found.add(label);
    }
  }
  if (unknown > 0) {
    console.warn(`eventbrite-sync consumer: attendee "${attendee.id}": ${unknown} Heard About It choice(s) not in attendeeSync.heardAbout.choices; left out`);
  }
  return [...new Set(labels.values())].filter((label) => found.has(label));
}
