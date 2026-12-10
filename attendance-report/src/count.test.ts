import { describe, expect, it } from 'vitest';
import { countUnique, normalizeName, type CountedEvent, type Registration } from './count';

const ev = (id: string, funders: string[] = ['VTA']): CountedEvent => ({ id, name: `Event ${id}`, date: '2026-10-01', funders });
let seq = 0;
const reg = (eventId: string, attendance: string, over: Partial<Registration> = {}): Registration => ({
  id: `r${++seq}`, eventId, attendance, role: 'Participant', personId: null, email: null, name: null, zip: null, ...over,
});

describe('normalizeName', () => {
  it('folds case, accents, punctuation and spacing', () => {
    expect(normalizeName('  José  O’Brien-Smith ')).toBe('jose obriensmith');
    expect(normalizeName(null)).toBe('');
  });
});

describe('countUnique', () => {
  it('counts one person at three classes once', () => {
    const rows = ['a', 'b', 'c'].map((e) => reg(e, 'Attended', { email: 'pat@example.org', name: 'Pat Lee' }));
    const r = countUnique([ev('a'), ev('b'), ev('c')], rows);
    expect(r.attendees.unique).toBe(1);
    expect(r.attendees.rows).toBe(3);
    expect(r.registrants.unique).toBe(1);
  });

  it('counts two names under one email as two people, also when both link to one People item', () => {
    const rows = [
      reg('a', 'Attended', { email: 'parent@example.org', name: 'Kid One', personId: '9' }),
      reg('a', 'Attended', { email: 'parent@example.org', name: 'Kid Two', personId: '9' }),
    ];
    expect(countUnique([ev('a')], rows).attendees.unique).toBe(2);
  });

  it('joins an email-only row to the linked household with the same email and name', () => {
    const rows = [
      reg('a', 'Attended', { email: 'Pat@Example.org', name: 'Pat Lee', personId: '9' }),
      reg('b', 'Attended', { email: 'pat@example.org ', name: 'pat lee' }),
    ];
    expect(countUnique([ev('a'), ev('b')], rows).attendees.unique).toBe(1);
  });

  it('a blank name joins the household’s only named person, else stays separate', () => {
    const one = [reg('a', 'Attended', { email: 'x@e.org', name: 'Ana' }), reg('b', 'Attended', { email: 'x@e.org' })];
    expect(countUnique([ev('a'), ev('b')], one).attendees.unique).toBe(1);
    const two = [...one, reg('a', 'Attended', { email: 'x@e.org', name: 'Ben' })];
    expect(countUnique([ev('a'), ev('b')], two).attendees.unique).toBe(3);
    const none = [reg('a', 'Attended', { email: 'y@e.org' }), reg('b', 'Attended', { email: 'y@e.org' })];
    expect(countUnique([ev('a'), ev('b')], none).attendees.unique).toBe(1);
  });

  it('counts a row with no link and no email as its own person and reports it', () => {
    const rows = [reg('a', 'Attended', { name: 'Same' }), reg('a', 'Attended', { name: 'Same' })];
    const r = countUnique([ev('a')], rows);
    expect(r.attendees.unique).toBe(2);
    expect(r.attendees.unmatched).toBe(2);
  });

  it('attendees are Attended only; registrants add Registered and No Show; Canceled and volunteers never count', () => {
    const rows = [
      reg('a', 'Attended', { email: 'a@e.org', name: 'A' }),
      reg('a', 'No Show', { email: 'b@e.org', name: 'B' }),
      reg('a', 'Registered', { email: 'c@e.org', name: 'C' }),
      reg('a', 'Canceled', { email: 'd@e.org', name: 'D' }),
      reg('a', 'Attended', { email: 'v@e.org', name: 'V', role: 'Volunteer' }),
    ];
    const r = countUnique([ev('a')], rows);
    expect(r.attendees.unique).toBe(1);
    expect(r.registrants.unique).toBe(3);
  });

  it('ignores rows for events outside the set', () => {
    const r = countUnique([ev('a')], [reg('z', 'Attended', { email: 'a@e.org', name: 'A' })]);
    expect(r.attendees.unique).toBe(0);
  });

  it('breaks down by funder (a person in two counts in each) and by latest zip', () => {
    const events = [{ ...ev('a', ['VTA']), date: '2026-10-01' }, { ...ev('b', ['SMC']), date: '2026-11-01' }];
    const rows = [
      reg('a', 'Attended', { email: 'p@e.org', name: 'P', zip: '95112' }),
      reg('b', 'Attended', { email: 'p@e.org', name: 'P', zip: '94301' }),
      reg('a', 'Attended', { email: 'q@e.org', name: 'Q' }),
    ];
    const r = countUnique(events, rows);
    expect(r.attendees.unique).toBe(2);
    expect(r.byFunder).toEqual([
      { key: 'SMC', attendees: 1, registrants: 1 },
      { key: 'VTA', attendees: 2, registrants: 2 },
    ]);
    expect(r.byZip).toEqual([
      { key: '94301', attendees: 1, registrants: 1 },
      { key: '', attendees: 1, registrants: 1 },
    ]);
  });

  it('lists events with their check-ins and registrations, by date', () => {
    const events = [{ ...ev('b'), date: '2026-11-01' }, { ...ev('a'), date: '2026-10-01' }];
    const rows = [reg('a', 'Attended', { email: 'a@e.org', name: 'A' }), reg('a', 'No Show', { email: 'b@e.org', name: 'B' })];
    const r = countUnique(events, rows);
    expect(r.events.map((e) => [e.id, e.attended, e.registered])).toEqual([['a', 1, 2], ['b', 0, 0]]);
  });
});
