import { oneLine } from './oneLine';

// The event name is free text from the request board. It goes into the Subject and body of an
// email sent under SVBC's name to the organizer address on the same item, so it is held to what
// an event name needs: one line, a bounded length, and no link or address of its own. The only
// link in the email is the feedback form's.
export const MAX_EVENT_NAME_LENGTH = 120;
export const FALLBACK_EVENT_NAME = 'your event';

// A URL scheme, a www. host, an email address, a dotted host name (letters right after the last
// dot, so "St. Patrick's" and "v2.0" pass) or a dotted IPv4 address. A real event name that trips
// this ("Bike.to.Work") gets the generic phrase, which still reads correctly.
const LINK_LIKE = /[a-z][a-z0-9+.-]*:\/\/|\bwww\.|@|[a-z0-9-]+\.[a-z]{2,}\b|\b\d{1,3}(?:\.\d{1,3}){3}\b/i;

export function eventNameForEmail(raw: string): string {
  const name = oneLine(raw).replace(/\s+/g, ' ');
  if (name === '' || LINK_LIKE.test(name)) return FALLBACK_EVENT_NAME;
  if (name.length <= MAX_EVENT_NAME_LENGTH) return name;
  // Cut at the last space inside the cap (leaving room for the ellipsis), or mid-word when there
  // is no space to cut at.
  const head = name.slice(0, MAX_EVENT_NAME_LENGTH - 1);
  const space = head.lastIndexOf(' ');
  return `${(space > 0 ? head.slice(0, space) : head).trimEnd()}…`;
}
