// Pure helpers for scripts/backfill-classes.mjs, split out so they can be unit-tested without the
// network (same pattern as backfill-orders-lib.mjs).

// Funder from the event name, first match wins: the VTA and SMC rows of FUNDER_PATTERNS in
// attendance-report/scripts/backfill-tracker.mjs, which runs after this and must agree on which
// events are classes. Copied because Workers share no code across packages.
export const FUNDER_PATTERNS = [
  { pattern: /\(VTA\s*\)|\bVTA (and|&) SVBC\b/i, funder: 'VTA' },
  { pattern: /commute\.org|c\/cag|\(SMC(TA)?\)/i, funder: 'SMC' },
];
export const FUNDERS = FUNDER_PATTERNS.map((p) => p.funder);
const NOT_A_CLASS = /^volunteer\b|volunteer:|\btest event\b/i;

export function funderFromName(name) {
  if (NOT_A_CLASS.test(name)) return null;
  return FUNDER_PATTERNS.find((p) => p.pattern.test(name))?.funder ?? null;
}

// One Eventbrite organizer per program, told apart by the suffix on its name
// (src/mapping/event.ts, programFromOrganizer). These programs aren't classes.
const OTHER_PROGRAM = /\((volunteering|bike parking|group rides)\)\s*$/i;

// GET /v3/organizations/{id}/events/. The order and filters only shorten the list: one report says
// Eventbrite can ignore them, so pickClasses applies every rule again itself.
export function listEventsUrl(apiUrl, organizationId, { continuation = null } = {}) {
  if (!/^\d+$/.test(String(organizationId))) throw new Error(`organization id must be numeric, got "${organizationId}"`);
  const url = new URL(`${apiUrl}/organizations/${organizationId}/events/`);
  url.searchParams.set('status', 'all');
  url.searchParams.set('time_filter', 'past');
  url.searchParams.set('order_by', 'start_asc');
  url.searchParams.set('expand', 'organizer,event_sales_status');
  if (continuation) url.searchParams.set('continuation', continuation);
  return url.toString();
}

export function parseOrganizationIds(body) {
  if (!Array.isArray(body?.organizations)) throw new Error('the organizations response has no "organizations" array');
  return body.organizations.map((o) => String(o?.id ?? '')).filter((id) => /^\d+$/.test(id));
}

function nextToken(body) {
  const { has_more_items: more, continuation } = body.pagination ?? {};
  if (more !== true) return null;
  // Stopping here would silently drop the rest of the list.
  if (typeof continuation !== 'string' || continuation === '') throw new Error('Eventbrite says there are more pages but gave no continuation token');
  return continuation;
}

// One page → { events, continuation }, with only the fields pickClasses reads.
export function parseEventsPage(body) {
  if (!Array.isArray(body?.events)) throw new Error('the events response has no "events" array');
  return {
    events: body.events.map((e) => ({
      id: String(e?.id ?? ''),
      name: clean(e?.name?.text),
      startsAt: e?.start?.utc ?? null,
      endsAt: e?.end?.utc ?? null,
      status: e?.status ?? null,
      canceled: e?.event_sales_status?.message_code === 'event_cancelled',
      organizer: clean(e?.organizer?.name),
    })),
    continuation: nextToken(body),
  };
}

// One page of an event's attendees → { attendees: [{ id, checkedIn }], continuation }. Nothing
// personal leaves this function.
export function parseAttendeeMarks(body) {
  if (!Array.isArray(body?.attendees)) throw new Error('the attendees response has no "attendees" array');
  return {
    attendees: body.attendees.map((a) => ({ id: String(a?.id ?? ''), checkedIn: a?.checked_in === true })),
    continuation: nextToken(body),
  };
}

const pacificDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });
export function pacificDate(iso) {
  const time = Date.parse(iso ?? '');
  return Number.isNaN(time) ? null : pacificDay.format(new Date(time));
}

// `status` misses many canceled events (src/mapping/event.ts, effectiveEventStatus), so the sales
// status decides first. A draft never ran.
const DID_NOT_RUN = new Set(['canceled', 'deleted', 'draft']);

// Sorts the organization's events into the classes to load and the rest of what ran in the range,
// oldest first:
//   classes: VTA or SMC in the name, or named in `also`
//   others:  ran, could be a class, but no funder in the name: for a person to look over
// `also` and `skip` are event ids. An `also` id that isn't a past, uncanceled event in the list is an
// error, not a silent miss; one outside the dates comes back in `outside`, so a later run can keep
// the same --also. `also` classes with no funder in the name read "?": the tracker needs a person to say.
export function pickClasses(events, { from, to, funder = null, also = [], skip = [], now = new Date() }) {
  const byId = new Map(events.map((e) => [e.id, e]));
  const classes = [];
  const others = [];
  const outside = [];
  for (const event of byId.values()) {
    if (!/^\d+$/.test(event.id)) continue;
    const date = pacificDate(event.startsAt);
    const ended = Date.parse(event.endsAt ?? event.startsAt ?? '') <= now.getTime();
    if (date === null || !ended || event.canceled || DID_NOT_RUN.has(event.status) || skip.includes(event.id)) continue;
    if (date < from || date > to) {
      if (also.includes(event.id)) outside.push(event.id);
      continue;
    }
    const named = OTHER_PROGRAM.test(event.organizer) ? null : funderFromName(event.name);
    const row = { id: event.id, date, name: event.name, funder: named ?? '?' };
    if (also.includes(event.id)) classes.push(row);
    else if (named !== null) {
      if (funder === null || named === funder) classes.push(row);
    } else if (!OTHER_PROGRAM.test(event.organizer) && !NOT_A_CLASS.test(event.name)) others.push(row);
  }
  const missing = also.filter((id) => !outside.includes(id) && !classes.some((c) => c.id === id));
  if (missing.length > 0) throw new Error(`--also ${missing.join(',')}: not a past, uncanceled event of ours`);
  const byDate = (a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id, undefined, { numeric: true });
  return { classes: classes.sort(byDate), others: others.sort(byDate), outside };
}

// The classes, oldest first, that fit in `max` deliveries (an event plus its attendees). Whole days
// only, so the next run can start from a date: `nextFrom` is it, null when everything fits.
// The first day always goes in, or a day bigger than `max` could never load.
export function planRun(classes, max) {
  const run = [];
  let deliveries = 0;
  for (const date of [...new Set(classes.map((c) => c.date))]) {
    const day = classes.filter((c) => c.date === date);
    const size = day.reduce((n, c) => n + 1 + c.attendees.length, 0);
    if (run.length > 0 && deliveries + size > max) return { run, deliveries, nextFrom: date };
    run.push(...day);
    deliveries += size;
  }
  return { run, deliveries, nextFrom: null };
}

export function parseDay(value, name) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value) throw new Error(`${name} must be a date as YYYY-MM-DD, got "${value}"`);
  return value;
}

export function parseIds(value, name) {
  if (value === null) return [];
  const ids = value.split(',').map((s) => s.trim()).filter((s) => s !== '');
  if (ids.length === 0 || ids.some((id) => !/^\d+$/.test(id))) throw new Error(`${name} takes Eventbrite event ids separated by commas`);
  return ids;
}

export function parseCount(value, name, min) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be a whole number of at least ${min}, got "${value}"`);
  return n;
}

// Every flag this command takes, true when it needs a value. A typo such as --form must not fall
// back to a default range.
export const FLAGS = {
  '--from': true, '--to': true, '--funder': true, '--also': true, '--skip': true, '--max': true,
  '--worker-url': true, '--env': true, '--pause-ms': true, '--apply': false,
};
export function checkFlags(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (!(argv[i] in FLAGS)) throw new Error(`unknown argument "${argv[i]}"`);
    if (FLAGS[argv[i]]) i++;
  }
}

function clean(text) {
  return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
}
