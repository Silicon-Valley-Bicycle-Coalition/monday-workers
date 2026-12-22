import type { EventbriteAttendee } from '../eventbrite/client';
import type { HeardAboutConfig } from '../types';

// Eventbrite joins a multiple-choice answer's ticked options with " | ".
const CHOICE_SEPARATOR = '|';

// Staff type the question onto each form by hand, so case, accents, punctuation and spacing don't count.
export const normalizedText = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// A multiple-choice answer's ticked options, as Eventbrite spells them.
export const choicesOf = (answer: string): string[] => answer.split(CHOICE_SEPARATOR).map((text) => text.replace(/\s+/g, ' ').trim()).filter((text) => text !== '');

/** One choice's Heard About It label: the one config gives it, else the choice as the form words it. */
export function heardAboutLabel(choice: string, heardAbout: HeardAboutConfig): string {
  const wanted = normalizedText(choice);
  return Object.entries(heardAbout.choices).find(([listed]) => normalizedText(listed) === wanted)?.[1] ?? choice;
}

/**
 * The Heard About It labels for the attendee's answer to "How did you find out about this class?",
 * or [] for none: the ones in `choices` in config order, then any new ones. A choice nobody listed is
 * written as it stands when the question is multiple choice, because staff wrote it on the form. On any
 * other type it may be text a person typed, so it is left out with a warning that never carries it.
 */
export function heardAboutFromAnswers(attendee: EventbriteAttendee, heardAbout: HeardAboutConfig): string[] {
  const questions = heardAbout.questions.map(normalizedText);
  const labels = new Map(Object.entries(heardAbout.choices).map(([choice, label]) => [normalizedText(choice), label] as const));
  const found = new Set<string>();
  const added = new Map<string, string>();
  let unknown = 0;
  for (const entry of Array.isArray(attendee.answers) ? attendee.answers : []) {
    if (typeof entry?.question !== 'string' || !questions.includes(normalizedText(entry.question))) continue;
    if (typeof entry.answer !== 'string') continue;
    for (const text of choicesOf(entry.answer)) {
      const choice = normalizedText(text);
      if (choice === '') continue;
      const label = labels.get(choice);
      if (label !== undefined) found.add(label);
      else if (entry.type === 'multiple_choice') added.set(choice, text);
      else unknown++;
    }
  }
  if (unknown > 0) {
    console.warn(`eventbrite-sync consumer: attendee "${attendee.id}": ${unknown} Heard About It answer(s) not multiple choice and not in attendeeSync.heardAbout.choices; left out`);
  }
  return [...[...new Set(labels.values())].filter((label) => found.has(label)), ...added.values()];
}
