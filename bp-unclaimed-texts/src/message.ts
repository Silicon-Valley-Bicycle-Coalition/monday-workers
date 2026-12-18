// The one text this Worker sends. Plain ASCII and short, so it stays in a single GSM-7 SMS segment
// (160 characters) for any tag number and a typical event name; a long event name is cut so the
// message never runs to a second paid segment. "Reply STOP" is what US carriers expect on an
// organization's texts.

export const SEGMENT_LIMIT = 160;

export interface UnclaimedTextInput {
  /** The tag number on the guest's claim ticket (the check-in item's name). */
  tag: string;
  /** The event's name, as on BP Request Form. */
  eventName: string;
}

const clean = (value: string) => value.replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim();

export function unclaimedText({ tag, eventName }: UnclaimedTextInput): string {
  // A tag is a short code; anything else in the item name can't ride along into the text.
  const t = tag.replace(/[^A-Za-z0-9-]/g, '').slice(0, 12) || 'unknown';
  const build = (name: string) =>
    `SVBC Bike Valet: your bike (tag ${t}) is still at the valet${name ? ` for ${name}` : ''}. We are closing now. Please come to the corral or reply. Reply STOP to opt out.`;
  let name = clean(eventName);
  let text = build(name);
  while (text.length > SEGMENT_LIMIT && name.length > 0) {
    name = name.slice(0, Math.max(0, name.length - (text.length - SEGMENT_LIMIT) - 1)).trim();
    text = build(name);
  }
  return text;
}
