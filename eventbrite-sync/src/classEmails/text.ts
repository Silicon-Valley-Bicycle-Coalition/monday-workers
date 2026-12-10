// Small text helpers shared by the class email routes (which post the Events-item update) and the
// queue consumer (which writes the timeline entries). Free text only: nothing here logs.
import type { ClassEmailKind } from '../db/classEmails';

export const KIND_LABEL: Record<ClassEmailKind, string> = { reminder: 'Reminder', 'thank-you': 'Thank-you', 'missed-you': 'Missed-you', update: 'Event update' };

// The kind as staff read it, numbered for an event update ("Event update 2").
export const kindLabel = (kind: ClassEmailKind, round: number): string => (kind === 'update' ? `${KIND_LABEL.update} ${round}` : KIND_LABEL[kind]);

export const MAX_TEXT = 200;

// create_timeline_item's limit on title and summary.
export const MAX_TIMELINE_TEXT = 255;

// Free text from the page, for a Monday update: one line, bounded.
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);

// Fills what's known, and leaves anything else as typed so a mistake stays visible.
export function fillPlaceholders(text: string, values: Record<string, string | null>): string {
  // The name is trimmed in the callback, not by `\s*` on each side of the group: three patterns
  // that can all match the same spaces make a long run of them slow to reject.
  return text.replace(/\{\{([^{}]+)\}\}/g, (whole, name: string) => values[name.trim()] ?? whole);
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
