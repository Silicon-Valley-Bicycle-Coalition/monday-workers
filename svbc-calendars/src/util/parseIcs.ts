import ICAL from 'ical.js';

export interface ParsedIcsEvent {
  uid: string;
  summary: string;
  /**
   * ISO 8601 UTC. For an all-day event (DATE, not DATE-TIME) this is the calendar date at UTC
   * midnight, and endUtc the exclusive end date the same way: a date has no time zone to convert.
   */
  startUtc: string;
  endUtc: string | null;
  allDay: boolean;
  location: string | null;
  url: string | null;
}

/** The span a recurring series is expanded over; occurrences starting outside it are dropped. */
export interface ExpansionWindow {
  start: Date;
  end: Date;
}

/**
 * Backstop on one series, past any window: a daily event over six months is ~183, so this only
 * trips on a malformed or absurdly frequent rule (FREQ=MINUTELY), never on a real calendar.
 */
const MAX_OCCURRENCES_PER_SERIES = 1000;

function registerTimezones(component: ICAL.Component): void {
  for (const vtimezone of component.getAllSubcomponents('vtimezone')) {
    const timezone = new ICAL.Timezone(vtimezone);
    ICAL.TimezoneService.register(timezone, timezone.tzid);
  }
}

/**
 * A DATE-TIME converts to its instant. A DATE is read from its fields, not through toJSDate(),
 * which would place it at midnight in the runtime's own zone (UTC on Workers, local in Node).
 */
function toIso(time: ICAL.Time): string {
  if (time.isDate) {
    return new Date(Date.UTC(time.year, time.month - 1, time.day)).toISOString();
  }
  return time.toJSDate().toISOString();
}

function stringProperty(component: ICAL.Component, name: string): string | null {
  return (component.getFirstPropertyValue(name) as string | null) ?? null;
}

function isCancelled(component: ICAL.Component): boolean {
  return stringProperty(component, 'status')?.toUpperCase() === 'CANCELLED';
}

function toParsed(vevent: ICAL.Component, uid: string, start: ICAL.Time, end: ICAL.Time | null): ParsedIcsEvent {
  const event = new ICAL.Event(vevent);
  return {
    uid,
    summary: event.summary,
    startUtc: toIso(start),
    endUtc: end ? toIso(end) : null,
    allDay: start.isDate,
    location: stringProperty(vevent, 'location'),
    url: stringProperty(vevent, 'url'),
  };
}

/**
 * Expands one recurring series (its master VEVENT plus any RECURRENCE-ID overrides) into the
 * occurrences that start inside `window`. EXDATEs are dropped by ical.js's expansion itself; an
 * override replaces its occurrence's time, summary and location, and a cancelled override drops it.
 * Each occurrence's uid is `<series uid>/<original start, UTC ISO>`, so it stays stable when an
 * override moves the meeting and is unique within the feed.
 */
function expandSeries(master: ICAL.Component, overrides: ICAL.Component[], window: ExpansionWindow): ParsedIcsEvent[] {
  const event = new ICAL.Event(master);
  for (const override of overrides) {
    event.relateException(override);
  }
  const windowStart = window.start.getTime();
  const windowEnd = window.end.getTime();
  const iterator = event.iterator();
  const results: ParsedIcsEvent[] = [];

  for (let i = 0; i < MAX_OCCURRENCES_PER_SERIES; i++) {
    const next = iterator.next();
    if (!next || Date.parse(toIso(next)) > windowEnd) {
      break;
    }
    const details = event.getOccurrenceDetails(next);
    const start = Date.parse(toIso(details.startDate));
    if (start < windowStart || start > windowEnd || isCancelled(details.item.component)) {
      continue;
    }
    const occurrenceUid = `${event.uid}/${toIso(details.recurrenceId)}`;
    results.push(toParsed(details.item.component, occurrenceUid, details.startDate, details.endDate));
  }
  return results;
}

/**
 * Parses an iCalendar feed into one entry per event.
 *
 * Without `window`, every VEVENT is returned as written, recurrence rules ignored: each series
 * appears once, at its first occurrence. That is all the CivicPlus and Caltrain feeds need.
 *
 * With `window`, recurring series (RRULE/RDATE) are expanded into their occurrences inside it,
 * honouring EXDATE and RECURRENCE-ID overrides, and cancelled events are dropped. Single events
 * are kept whatever their date, as without a window. An override whose series master isn't in
 * the feed is kept as a single event.
 */
export function parseIcsEvents(icsText: string, window?: ExpansionWindow): ParsedIcsEvent[] {
  const component = new ICAL.Component(ICAL.parse(icsText));
  registerTimezones(component);
  const vevents = component.getAllSubcomponents('vevent');

  if (!window) {
    return vevents.map((vevent) => {
      const event = new ICAL.Event(vevent);
      return toParsed(vevent, event.uid, event.startDate, event.endDate);
    });
  }

  const masters = new Map<string, ICAL.Component>();
  const overridesByUid = new Map<string, ICAL.Component[]>();
  const singles: ICAL.Component[] = [];
  for (const vevent of vevents) {
    const event = new ICAL.Event(vevent);
    if (event.isRecurrenceException()) {
      const overrides = overridesByUid.get(event.uid) ?? [];
      overrides.push(vevent);
      overridesByUid.set(event.uid, overrides);
    } else if (event.isRecurring()) {
      masters.set(event.uid, vevent);
    } else {
      singles.push(vevent);
    }
  }

  const results: ParsedIcsEvent[] = [];
  for (const vevent of singles) {
    if (!isCancelled(vevent)) {
      const event = new ICAL.Event(vevent);
      results.push(toParsed(vevent, event.uid, event.startDate, event.endDate));
    }
  }
  for (const [uid, master] of masters) {
    results.push(...expandSeries(master, overridesByUid.get(uid) ?? [], window));
  }
  for (const [uid, overrides] of overridesByUid) {
    if (masters.has(uid)) {
      continue;
    }
    for (const vevent of overrides) {
      if (!isCancelled(vevent)) {
        const event = new ICAL.Event(vevent);
        results.push(toParsed(vevent, `${uid}/${toIso(event.recurrenceId)}`, event.startDate, event.endDate));
      }
    }
  }
  return results.sort((a, b) => a.startUtc.localeCompare(b.startUtc));
}
