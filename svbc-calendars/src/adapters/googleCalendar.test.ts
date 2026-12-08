import { describe, it, expect, vi, afterEach } from 'vitest';
import { fetchGoogleCalendarEvents, googleCalendarFeedUrl } from './googleCalendar';
import { GOOGLE_TEAM_FIXTURE } from '../util/googleTeamFixture.test-data';
import type { GoogleCalendarSourceConfig } from '../types';

const SOURCE: GoogleCalendarSourceConfig = {
  id: 'san-jose-team',
  name: 'San Jose Local Team',
  committeeName: 'San Jose Local Team',
  adapter: 'googleCalendar',
  calendarId: 'abc123@group.calendar.google.com',
};

describe('fetchGoogleCalendarEvents', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('fetches the public feed and expands recurring events up to six months ahead', async () => {
    const fetchMock = vi.fn(async (_url: string | URL) => new Response(GOOGLE_TEAM_FIXTURE, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const events = await fetchGoogleCalendarEvents(SOURCE, new Date('2027-01-01T00:00:00Z'));

    expect(String(fetchMock.mock.calls[0]![0])).toBe('https://calendar.google.com/calendar/ical/abc123%40group.calendar.google.com/public/basic.ics');
    // Window is 2026-12-01 .. 2027-07-03: Dec, (Jan EXDATE), moved Feb, (Mar cancelled), Apr, May, Jun, plus the one-off ride.
    expect(events.map((e) => e.startUtc)).toEqual([
      '2026-11-15T17:00:00.000Z',
      '2026-12-10T02:30:00.000Z',
      '2027-02-12T03:00:00.000Z',
      '2027-04-15T01:30:00.000Z',
      '2027-05-13T01:30:00.000Z',
      '2027-06-10T01:30:00.000Z',
    ]);
    expect(events[2]).toEqual({
      sourceId: 'san-jose-team',
      externalId: 'sj-team-monthly@google.com/2027-02-11T02:30:00.000Z',
      title: 'San Jose Local Team meeting (moved)',
      committeeName: 'San Jose Local Team',
      startUtc: '2027-02-12T03:00:00.000Z',
      endUtc: '2027-02-12T04:30:00.000Z',
      location: 'Japantown',
      url: null,
    });
    expect(new Set(events.map((e) => e.externalId)).size).toBe(events.length);
  });

  it('says to check public sharing when the feed 404s', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('Not Found', { status: 404, statusText: 'Not Found' })));
    await expect(fetchGoogleCalendarEvents(SOURCE, new Date())).rejects.toThrow(
      'googleCalendar: san-jose-team fetch failed: 404 Not Found (is the calendar shared publicly?)'
    );
  });

  it('encodes the calendar id into the feed path', () => {
    expect(googleCalendarFeedUrl('a/b@x')).toBe('https://calendar.google.com/calendar/ical/a%2Fb%40x/public/basic.ics');
  });
});
