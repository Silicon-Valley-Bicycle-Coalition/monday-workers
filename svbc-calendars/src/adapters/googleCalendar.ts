import type { GoogleCalendarSourceConfig, NormalizedEvent } from '../types';
import { parseIcsEvents } from '../util/parseIcs';
import { toValidUrl } from '../util/toValidUrl';
import { SOURCE_FETCH_TIMEOUT_MS } from '../util/fetchTimeout';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Recurring series are expanded from a month back, so a meeting just past stays on the calendar. */
export const RECURRENCE_LOOKBACK_DAYS = 31;
/** …to six months ahead (GH#313): far enough to plan around, short enough to keep the feed small. */
export const RECURRENCE_HORIZON_DAYS = 183;

export function googleCalendarFeedUrl(calendarId: string): string {
  return `https://calendar.google.com/calendar/ical/${encodeURIComponent(calendarId)}/public/basic.ics`;
}

/**
 * A Local Team's own Google Calendar, read from its public iCal feed. The calendar must be shared
 * publicly ("Make available to public"); a private one answers 404, which fails the source
 * through the usual alert path.
 */
export async function fetchGoogleCalendarEvents(source: GoogleCalendarSourceConfig, now: Date): Promise<NormalizedEvent[]> {
  const response = await fetch(googleCalendarFeedUrl(source.calendarId), { signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS) });
  if (!response.ok) {
    const hint = response.status === 404 ? ' (is the calendar shared publicly?)' : '';
    throw new Error(`googleCalendar: ${source.id} fetch failed: ${response.status} ${response.statusText}${hint}`);
  }
  const icsText = await response.text();
  const window = {
    start: new Date(now.getTime() - RECURRENCE_LOOKBACK_DAYS * DAY_MS),
    end: new Date(now.getTime() + RECURRENCE_HORIZON_DAYS * DAY_MS),
  };

  return parseIcsEvents(icsText, window).map((parsed) => ({
    sourceId: source.id,
    externalId: parsed.uid,
    title: parsed.summary,
    committeeName: source.committeeName,
    startUtc: parsed.startUtc,
    endUtc: parsed.endUtc,
    ...(parsed.allDay ? { allDay: true } : {}),
    location: parsed.location,
    url: toValidUrl(parsed.url),
  }));
}
