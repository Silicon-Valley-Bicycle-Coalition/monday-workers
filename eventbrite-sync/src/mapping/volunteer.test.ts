import { describe, it, expect } from 'vitest';
import { mergeAttendance } from './attendee';
import { mapVolunteer, recruitmentSource, recruitmentSourceNote, toAttendance, toVolunteerStatus } from './volunteer';
import { testConfig } from '../test/testConfig';
import { PLACEHOLDER_COLUMN_ID } from '../config';
import type { EventbriteAttendee } from '../eventbrite/client';

const config = testConfig();
const facts = { eventName: 'Trail Work Day', classDate: '2026-10-30', classDay: 'Friday', classLocation: 'online', program: 'Volunteering' as string | null, startsAt: null as string | null, endsAt: null as string | null };

function attendee(overrides: Partial<EventbriteAttendee> = {}): EventbriteAttendee {
  return { id: 'a1', profile: { name: 'Jane Rider', first_name: 'Jane', email: 'jane@example.com' }, ...overrides };
}

describe('toVolunteerStatus', () => {
  it.each([
    ['Registered', 'RSVP'],
    ['Attended', 'Completed'],
    ['Canceled', 'Canceled'],
    ['No-show', 'No-show'],
  ])('maps %s to %s', (attendance, status) => expect(toVolunteerStatus(attendance)).toBe(status));

  it('treats an unknown attendance as RSVP', () => expect(toVolunteerStatus('Whatever')).toBe('RSVP'));
});

describe('toAttendance', () => {
  it.each([
    ['RSVP', 'Registered'],
    ['Completed', 'Attended'],
    ['Canceled', 'Canceled'],
    ['No-show', 'No-show'],
  ])('maps %s to %s', (status, attendance) => expect(toAttendance(status)).toBe(attendance));

  it('returns null for Prospect, Confirmed and unknown labels', () => {
    expect(toAttendance('Prospect')).toBeNull();
    expect(toAttendance('Confirmed')).toBeNull();
    expect(toAttendance('Other')).toBeNull();
  });

  it('keeps a staff-set No-show against a Registered signal', () => {
    expect(mergeAttendance(toAttendance('No-show'), 'Registered')).toBe('No-show');
  });
});

describe('mapVolunteer', () => {
  it('writes the Volunteers columns', () => {
    const m = mapVolunteer(attendee(), facts, config, 'Attended');
    expect(m.itemName).toBe('Jane Rider');
    expect(m.columnValues).toEqual({
      vol_att_col: 'a1',
      vol_status_col: 'Completed',
      vol_job_col: 'Trail Work Day',
      vol_date_col: { date: '2026-10-30' },
      vol_hist_col: { checked: 'false' },
      vol_name_col: 'Jane Rider',
      vol_email_col: { email: 'jane@example.com', text: 'jane@example.com' },
    });
  });

  it('never sets the Event, Eventbrite Listing or Volunteer links', () => {
    const m = mapVolunteer(attendee(), facts, config, 'Registered');
    for (const key of ['vol_event_col', 'vol_listing_col', 'vol_person_col']) expect(m.columnValues).not.toHaveProperty(key);
  });

  it('omits the email and names the item by id for a placeholder attendee', () => {
    const m = mapVolunteer(attendee({ profile: { name: 'Info Requested', email: 'Info Requested' } }), facts, config, 'Registered');
    expect(m.itemName).toBe('Eventbrite attendee a1');
    expect(m.columnValues).not.toHaveProperty('vol_email_col');
    expect(m.columnValues).not.toHaveProperty('vol_name_col');
  });

  it('omits Date when the event has no class date', () => {
    const m = mapVolunteer(attendee(), { ...facts, classDate: null }, config, 'Registered');
    expect(m.columnValues).not.toHaveProperty('vol_date_col');
  });

  // GL#115: a person's Shift 1 and Shift 2 rows (one order, two ticket classes) looked like duplicates.
  it('writes the ticket class, trimmed, to Ticket Type', () => {
    const m = mapVolunteer(attendee({ ticket_class_name: '  Shift 2 (10am-noon) ' }), facts, config, 'Registered');
    expect(m.columnValues.vol_ticket_col).toBe('Shift 2 (10am-noon)');
  });

  it.each([[undefined], [null], [''], ['   ']])('omits Ticket Type when the ticket class is %j', (ticketClass) => {
    const m = mapVolunteer(attendee({ ticket_class_name: ticketClass as string | null | undefined }), facts, config, 'Registered');
    expect(m.columnValues).not.toHaveProperty('vol_ticket_col');
  });

  it('writes no Ticket Type while the column is the placeholder', () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.ticketTypeColumn = PLACEHOLDER_COLUMN_ID;
    const m = mapVolunteer(attendee({ ticket_class_name: 'Shift 1' }), facts, cfg, 'Registered');
    expect(Object.keys(m.columnValues)).not.toContain(PLACEHOLDER_COLUMN_ID);
    expect(Object.values(m.columnValues)).not.toContain('Shift 1');
  });

  it('writes the cell phone as entered', () => {
    const m = mapVolunteer(attendee({ profile: { name: 'Jane Rider', cell_phone: ' (408) 555-0100 ' } }), facts, config, 'Registered');
    expect(m.columnValues.vol_phone_col).toBe('(408) 555-0100');
  });

  it.each([
    ['nothing given', {}],
    ['a placeholder', { profile: { cell_phone: 'Info Requested' } }],
    ['only an emergency contact', { answers: [{ question: 'Emergency contact phone', answer: '408-555-0199' }] }],
  ])('omits the phone for %s, so a stored one stays', (_label, overrides) => {
    const m = mapVolunteer(attendee(overrides as Partial<EventbriteAttendee>), facts, config, 'Registered');
    expect(m.columnValues).not.toHaveProperty('vol_phone_col');
  });

  const shift = { ...facts, startsAt: '2026-06-13T15:00:00Z', endsAt: '2026-06-13T19:00:00Z' };

  it("writes the listing's shift time", () => {
    expect(mapVolunteer(attendee(), shift, config, 'Registered').columnValues.vol_time_col).toBe('8:00 AM–12:00 PM');
  });

  it('omits the shift time without a start, so a stored one stays', () => {
    expect(mapVolunteer(attendee(), { ...shift, startsAt: null }, config, 'Registered').columnValues).not.toHaveProperty('vol_time_col');
  });

  it('writes no shift time while the column is the placeholder', () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.shiftTimeColumn = PLACEHOLDER_COLUMN_ID;
    const m = mapVolunteer(attendee(), shift, cfg, 'Registered');
    expect(Object.keys(m.columnValues)).not.toContain(PLACEHOLDER_COLUMN_ID);
    expect(Object.values(m.columnValues)).not.toContain('8:00 AM–12:00 PM');
  });

  it('writes no phone while the column is the placeholder', () => {
    const cfg = testConfig();
    cfg.attendeeSync.volunteers.attendeePhoneColumn = PLACEHOLDER_COLUMN_ID;
    const m = mapVolunteer(attendee({ profile: { cell_phone: '408-555-0100' } }), facts, cfg, 'Registered');
    expect(Object.keys(m.columnValues)).not.toContain(PLACEHOLDER_COLUMN_ID);
    expect(Object.values(m.columnValues)).not.toContain('408-555-0100');
  });
});

describe('recruitment source', () => {
  const withSource = { ...config, attendeeSync: { ...config.attendeeSync, volunteers: { ...config.attendeeSync.volunteers, recruitmentSourceColumn: 'vol_source_col' } } };

  it("writes the tracking link code Eventbrite reports, trimmed", () => {
    expect(recruitmentSource({ affiliate: '  claimstub ' })).toBe('claimstub');
    const m = mapVolunteer(attendee({ affiliate: 'claimstub' }), facts, withSource, 'Registered');
    expect(m.columnValues.vol_source_col).toBe('claimstub');
  });

  it('writes nothing when Eventbrite reports no tracking link', () => {
    for (const affiliate of [undefined, null, '', '   ']) {
      expect(mapVolunteer(attendee({ affiliate }), facts, withSource, 'Registered').columnValues).not.toHaveProperty('vol_source_col');
    }
  });

  it('writes nothing when the column is not configured or is the placeholder', () => {
    expect(Object.keys(mapVolunteer(attendee({ affiliate: 'claimstub' }), facts, config, 'Registered').columnValues)).not.toContain('undefined');
    const placeholder = { ...config, attendeeSync: { ...config.attendeeSync, volunteers: { ...config.attendeeSync.volunteers, recruitmentSourceColumn: PLACEHOLDER_COLUMN_ID } } };
    expect(mapVolunteer(attendee({ affiliate: 'claimstub' }), facts, placeholder, 'Registered').columnValues).not.toHaveProperty(PLACEHOLDER_COLUMN_ID);
  });

  it('caps a long code at 200 characters', () => {
    expect(recruitmentSource({ affiliate: 'x'.repeat(300) })).toHaveLength(200);
  });

  it('says in the log whether the attendee carried the field', () => {
    const without = attendee();
    delete (without as { affiliate?: unknown }).affiliate;
    expect(recruitmentSourceNote(without)).toBe('no "affiliate" field on the attendee');
    expect(recruitmentSourceNote(attendee({ affiliate: null }))).toBe('"affiliate" is blank');
    expect(recruitmentSourceNote(attendee({ affiliate: ' claimstub ' }))).toBe('"affiliate" is "claimstub"');
  });
});
