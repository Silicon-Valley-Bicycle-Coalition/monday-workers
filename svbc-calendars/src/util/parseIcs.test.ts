import { describe, it, expect } from 'vitest';
import { parseIcsEvents } from './parseIcs';
import { GOOGLE_TEAM_FIXTURE } from './googleTeamFixture.test-data';

// Shaped like the real CivicPlus (Campbell/Saratoga) feed output: a VTIMEZONE block,
// TZID-qualified DTSTART/DTEND.
const CIVICPLUS_FIXTURE = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//CivicPlus//iCalendar//EN
BEGIN:VTIMEZONE
TZID:America/Los_Angeles
BEGIN:DAYLIGHT
TZOFFSETFROM:-0800
TZOFFSETTO:-0700
TZNAME:PDT
DTSTART:19700308T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:-0700
TZOFFSETTO:-0800
TZNAME:PST
DTSTART:19701101T020000
RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:campbell-bpac-2026-11-19@campbellca.gov
DTSTAMP:20260101T000000Z
DTSTART;TZID=America/Los_Angeles:20261119T170000
DTEND;TZID=America/Los_Angeles:20261119T180000
SUMMARY:Bicycle and Pedestrian Advisory Committee Meeting
LOCATION:Council Chamber\\, 70 N First St\\, Campbell\\, CA 95008
URL:https://www.campbellca.gov/calendar.aspx?EID=1234
END:VEVENT
END:VCALENDAR`;

// Shaped like the real caltrain.com embedded data:text/calendar output: no VTIMEZONE, DTSTART
// already UTC ('Z' suffix), no LOCATION/URL.
const CALTRAIN_FIXTURE = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:Spatie calendar-links
BEGIN:VEVENT
UID:eaafd89e85503a83d5c4455522fbbe8e
SUMMARY:JPB Bicycle and Active Transportation Advisory Committee (BATAC)
DTSTAMP:20260918T004500Z
DTSTART:20260918T004500Z
DTEND:20260918T004500Z
END:VEVENT
END:VCALENDAR`;

describe('parseIcsEvents', () => {
  it('resolves a VTIMEZONE-qualified DTSTART/DTEND to the correct UTC instant', () => {
    const events = parseIcsEvents(CIVICPLUS_FIXTURE);
    expect(events).toEqual([
      {
        uid: 'campbell-bpac-2026-11-19@campbellca.gov',
        summary: 'Bicycle and Pedestrian Advisory Committee Meeting',
        startUtc: '2026-11-20T01:00:00.000Z',
        endUtc: '2026-11-20T02:00:00.000Z',
        allDay: false,
        location: 'Council Chamber, 70 N First St, Campbell, CA 95008',
        url: 'https://www.campbellca.gov/calendar.aspx?EID=1234',
      },
    ]);
  });

  it('parses a bare UTC DTSTART with no VTIMEZONE and null location/url', () => {
    const events = parseIcsEvents(CALTRAIN_FIXTURE);
    expect(events).toEqual([
      {
        uid: 'eaafd89e85503a83d5c4455522fbbe8e',
        summary: 'JPB Bicycle and Active Transportation Advisory Committee (BATAC)',
        startUtc: '2026-09-18T00:45:00.000Z',
        endUtc: '2026-09-18T00:45:00.000Z',
        allDay: false,
        location: null,
        url: null,
      },
    ]);
  });

  it('returns an empty array for a calendar with no VEVENTs', () => {
    expect(parseIcsEvents('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR')).toEqual([]);
  });
});

describe('parseIcsEvents with an expansion window', () => {
  const window = { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2027-04-30T00:00:00Z') };

  it('expands a monthly series, honouring EXDATE, a moved override and a cancelled override', () => {
    const events = parseIcsEvents(GOOGLE_TEAM_FIXTURE, window);
    expect(events).toEqual([
      {
        uid: 'king-tides@google.com',
        summary: 'King Tides Ride',
        startUtc: '2026-11-15T17:00:00.000Z',
        endUtc: '2026-11-15T20:00:00.000Z',
        allDay: false,
        location: 'Alviso Marina County Park',
        url: null,
      },
      {
        uid: 'sj-team-monthly@google.com/2026-12-10T02:30:00.000Z',
        summary: 'San Jose Local Team meeting',
        startUtc: '2026-12-10T02:30:00.000Z',
        endUtc: '2026-12-10T04:00:00.000Z',
        allDay: false,
        location: 'Online',
        url: null,
      },
      // 2027-01-13 is an EXDATE.
      {
        uid: 'sj-team-monthly@google.com/2027-02-11T02:30:00.000Z',
        summary: 'San Jose Local Team meeting (moved)',
        startUtc: '2027-02-12T03:00:00.000Z',
        endUtc: '2027-02-12T04:30:00.000Z',
        allDay: false,
        location: 'Japantown',
        url: null,
      },
      // 2027-03-10's override is CANCELLED.
      {
        uid: 'sj-team-monthly@google.com/2027-04-15T01:30:00.000Z',
        summary: 'San Jose Local Team meeting',
        startUtc: '2027-04-15T01:30:00.000Z', // PDT now: 18:30 local is 01:30Z, not 02:30Z
        endUtc: '2027-04-15T03:00:00.000Z',
        allDay: false,
        location: 'Online',
        url: null,
      },
    ]);
  });

  it('drops occurrences before the window but keeps single events whatever their date', () => {
    const events = parseIcsEvents(GOOGLE_TEAM_FIXTURE, { start: new Date('2027-04-01T00:00:00Z'), end: new Date('2027-06-01T00:00:00Z') });
    expect(events.map((e) => e.startUtc)).toEqual(['2026-11-15T17:00:00.000Z', '2027-04-15T01:30:00.000Z', '2027-05-13T01:30:00.000Z']);
  });

  it('without a window, still returns each VEVENT as written', () => {
    expect(parseIcsEvents(GOOGLE_TEAM_FIXTURE).map((e) => e.uid)).toEqual([
      'sj-team-monthly@google.com',
      'sj-team-monthly@google.com',
      'sj-team-monthly@google.com',
      'king-tides@google.com',
    ]);
  });
});

// Google writes an all-day event as VALUE=DATE with an exclusive DTEND (the day after).
const ALL_DAY_FIXTURE = `BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//Google Inc//Google Calendar 70.9054//EN
BEGIN:VEVENT
DTSTART;VALUE=DATE:20270417
DTEND;VALUE=DATE:20270419
DTSTAMP:20261201T000000Z
UID:ebike-summit@google.com
SUMMARY:E-Bike Summit
END:VEVENT
BEGIN:VEVENT
DTSTART;VALUE=DATE:20261201
DTEND;VALUE=DATE:20261202
RRULE:FREQ=MONTHLY;BYMONTHDAY=1
DTSTAMP:20261201T000000Z
UID:newsletter-deadline@google.com
SUMMARY:Newsletter deadline
END:VEVENT
END:VCALENDAR`;

describe('parseIcsEvents with all-day events', () => {
  it('keeps the calendar date of a DATE event instead of converting it through a time zone', () => {
    expect(parseIcsEvents(ALL_DAY_FIXTURE)[0]).toEqual({
      uid: 'ebike-summit@google.com',
      summary: 'E-Bike Summit',
      startUtc: '2027-04-17T00:00:00.000Z',
      endUtc: '2027-04-19T00:00:00.000Z',
      allDay: true,
      location: null,
      url: null,
    });
  });

  it('expands an all-day series and keys each occurrence by its date', () => {
    const events = parseIcsEvents(ALL_DAY_FIXTURE, { start: new Date('2026-12-15T00:00:00Z'), end: new Date('2027-03-15T00:00:00Z') });
    expect(events.filter((e) => e.summary === 'Newsletter deadline')).toEqual(
      ['2027-01-01', '2027-02-01', '2027-03-01'].map((day) => ({
        uid: `newsletter-deadline@google.com/${day}T00:00:00.000Z`,
        summary: 'Newsletter deadline',
        startUtc: `${day}T00:00:00.000Z`,
        endUtc: `${day.slice(0, 8)}02T00:00:00.000Z`,
        allDay: true,
        location: null,
        url: null,
      }))
    );
  });
});
