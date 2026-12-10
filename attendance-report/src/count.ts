// The counting rules (docs/superpowers/specs/2026-12-01-attendance-report-design.md "How it
// counts"). Pure: the Monday reads happen elsewhere, so every rule here is tested on plain rows.

export interface CountedEvent {
  id: string;
  name: string;
  date: string;      // YYYY-MM-DD, the Events Date (a Pacific day)
  funders: string[]; // tracker Funder labels; empty when counting by Program
}

export interface Registration {
  id: string;
  eventId: string;
  attendance: string | null;
  role: string | null;
  personId: string | null; // the People link
  email: string | null;
  name: string | null;
  zip: string | null;
}

export interface Tally { unique: number; rows: number; unmatched: number }
export interface Breakdown { key: string; attendees: number; registrants: number }
export interface EventLine extends CountedEvent { attended: number; registered: number }

export interface CountResult {
  attendees: Tally;
  registrants: Tally;
  byFunder: Breakdown[];
  byZip: Breakdown[];
  events: EventLine[];
}

const ATTENDED = 'Attended';
const REGISTRANT_LABELS = new Set(['Registered', 'Attended', 'No Show']);
const VOLUNTEER_ROLE = 'Volunteer';

export function normalizeName(name: string | null): string {
  return (name ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const normalizeEmail = (email: string | null): string => (email ?? '').trim().toLowerCase();

export function countUnique(events: CountedEvent[], registrations: Registration[]): CountResult {
  const eventById = new Map(events.map((e) => [e.id, e]));
  const rows = registrations.filter(
    (r) => eventById.has(r.eventId) && r.role !== VOLUNTEER_ROLE && r.attendance !== null && REGISTRANT_LABELS.has(r.attendance),
  );

  // Household: the People link, else the email, where an email seen on a linked row belongs to
  // that row's People item (eventbrite-sync links by email, so they are the same household).
  const householdOfEmail = new Map<string, string>();
  for (const r of rows) {
    const email = normalizeEmail(r.email);
    if (r.personId && email && !householdOfEmail.has(email)) householdOfEmail.set(email, `p:${r.personId}`);
  }
  const household = (r: Registration): string | null => {
    if (r.personId) return `p:${r.personId}`;
    const email = normalizeEmail(r.email);
    return email ? (householdOfEmail.get(email) ?? `e:${email}`) : null;
  };

  const namesByHousehold = new Map<string, Set<string>>();
  for (const r of rows) {
    const h = household(r);
    const name = normalizeName(r.name);
    if (h === null || name === '') continue;
    let names = namesByHousehold.get(h);
    if (!names) namesByHousehold.set(h, (names = new Set()));
    names.add(name);
  }

  // Person = household + name. A blank name joins the household's only named person; with none it
  // is the household's one unnamed person; with several it can't be placed and stays separate.
  const personKey = (r: Registration): string => {
    const h = household(r);
    if (h === null) return `row:${r.id}`;
    const name = normalizeName(r.name);
    if (name !== '') return `${h}|${name}`;
    const names = namesByHousehold.get(h);
    if (!names || names.size === 0) return `${h}|`;
    if (names.size === 1) return `${h}|${[...names][0]}`;
    return `row:${r.id}`;
  };

  const attendees = new Set<string>();
  const registrants = new Set<string>();
  const funderAttendees = new Map<string, Set<string>>();
  const funderRegistrants = new Map<string, Set<string>>();
  const latestZip = new Map<string, { date: string; zip: string }>();
  const perEvent = new Map<string, { attended: number; registered: number }>();
  const tally = { attendees: { rows: 0, unmatched: 0 }, registrants: { rows: 0, unmatched: 0 } };

  const addTo = (map: Map<string, Set<string>>, key: string, person: string) => {
    let set = map.get(key);
    if (!set) map.set(key, (set = new Set()));
    set.add(person);
  };

  for (const r of rows) {
    const event = eventById.get(r.eventId)!;
    const person = personKey(r);
    const unmatched = household(r) === null;
    const attended = r.attendance === ATTENDED;
    const line = perEvent.get(event.id) ?? { attended: 0, registered: 0 };
    perEvent.set(event.id, line);

    registrants.add(person);
    tally.registrants.rows += 1;
    if (unmatched) tally.registrants.unmatched += 1;
    line.registered += 1;
    for (const f of event.funders) addTo(funderRegistrants, f, person);
    if (attended) {
      attendees.add(person);
      tally.attendees.rows += 1;
      if (unmatched) tally.attendees.unmatched += 1;
      line.attended += 1;
      for (const f of event.funders) addTo(funderAttendees, f, person);
    }

    const zip = (r.zip ?? '').trim();
    const seen = latestZip.get(person);
    if (zip !== '' && (!seen || event.date >= seen.date)) latestZip.set(person, { date: event.date, zip });
  }

  const zipOf = (person: string) => latestZip.get(person)?.zip ?? '';
  const zipAttendees = new Map<string, Set<string>>();
  const zipRegistrants = new Map<string, Set<string>>();
  for (const p of registrants) addTo(zipRegistrants, zipOf(p), p);
  for (const p of attendees) addTo(zipAttendees, zipOf(p), p);

  const breakdown = (a: Map<string, Set<string>>, r: Map<string, Set<string>>): Breakdown[] =>
    [...r.keys()].map((key) => ({ key, attendees: a.get(key)?.size ?? 0, registrants: r.get(key)?.size ?? 0 }));

  return {
    attendees: { unique: attendees.size, ...tally.attendees },
    registrants: { unique: registrants.size, ...tally.registrants },
    byFunder: breakdown(funderAttendees, funderRegistrants).sort((x, y) => x.key.localeCompare(y.key)),
    // Most attendees first; "no zip" last.
    byZip: breakdown(zipAttendees, zipRegistrants).sort(
      (x, y) => Number(x.key === '') - Number(y.key === '') || y.attendees - x.attendees || y.registrants - x.registrants || x.key.localeCompare(y.key),
    ),
    events: events
      .map((e) => ({ ...e, attended: perEvent.get(e.id)?.attended ?? 0, registered: perEvent.get(e.id)?.registered ?? 0 }))
      .sort((x, y) => x.date.localeCompare(y.date) || x.name.localeCompare(y.name)),
  };
}
