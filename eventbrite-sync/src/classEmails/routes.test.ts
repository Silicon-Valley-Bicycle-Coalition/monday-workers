import { env } from 'cloudflare:workers';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { RELEASE_MIN_CLAIM_AGE_MS, registerClassEmailRoutes } from './routes';
import { D1ClassEmailStore, type ClassEmailRow, type ClassEmailStore } from '../db/classEmails';
import type { MondayClient, MondayItemColumns, TimelineItemInput } from '../monday/client';
import type { WriteMode } from '../flags';
import type { AttendeeRow, EventRow } from '../types';
import { fakeAttendeeStore, fakeClassEmailStore, fakeEventStore } from '../test/fakeStores';
import { mondayItem } from '../test/mondayItem';
import { testConfig } from '../test/testConfig';
import { NEW_VOLUNTEER_COLUMN_KEYS, PLACEHOLDER_COLUMN_ID } from '../config';
import { processClassEmail } from '../consumer/processClassEmail';
import type { ProcessBatchDeps, WriteQueueMessage } from '../consumer/processBatch';

const SECRET = 'class-secret';
const NOW = new Date('2026-11-10T12:00:00.000Z');
const rc = testConfig().attendeeSync.registrations;
const vc = testConfig().attendeeSync.volunteers;
const evc = testConfig().attendeeSync.events;

// Ends before NOW: thank-you and missed-you are open, the reminder is refused.
const PAST = { startsAt: '2026-11-05T17:00:00.000Z', endsAt: '2026-11-05T19:00:00.000Z' };
const UPCOMING = { startsAt: '2026-11-12T17:00:00.000Z', endsAt: '2026-11-12T19:00:00.000Z' };

function eventRow(over: Partial<EventRow> = {}): EventRow {
  return { eventId: 'e1', mondayItemId: '900', ...UPCOMING, locationKey: null, eventbriteStatus: 'live', status: 'written', lastAction: 'event.updated', error: null, deliveries: 1, receivedAt: '2026-11-01T00:00:00.000Z', writtenAt: null, ...over };
}

function attendee(attendeeId: string, mondayItemId: string | null, eventId = 'e1'): AttendeeRow {
  return { attendeeId, eventId, mondayItemId, matchedPersonItemId: null, status: 'written', lastAction: 'attendee.updated', error: null, deliveries: 1, receivedAt: '2026-11-01T00:00:00.000Z', writtenAt: null } as AttendeeRow;
}

const NAMES: Record<string, string> = { '10': 'Al One', '11': 'Bo Two', '12': 'Cy Three', '13': 'Di Four' };
function reg(id: string, over: Record<string, string> = {}): MondayItemColumns {
  return mondayItem(id, NAMES[id] ?? `Person ${id}`, {
    [rc.attendanceColumn]: 'Registered', [rc.roleColumn]: 'Participant', [rc.attendeeEmailColumn]: `p${id}@real.org`,
    [rc.firstNameColumn]: `F${id}`, [rc.attendeeLinkColumn]: '', ...over,
  });
}

function vol(id: string, over: Record<string, string> = {}): MondayItemColumns {
  return mondayItem(id, NAMES[id] ?? `Person ${id}`, {
    [vc.statusColumn]: 'RSVP', [vc.attendeeEmailColumn]: `v${id}@real.org`, [vc.attendeeNameColumn]: NAMES[id] ?? `Person ${id}`, [vc.volunteerLinkColumn]: '', ...over,
  });
}
const volunteerEvent = () => mondayItem('900', 'Summit volunteers', { [evc.programColumn]: 'Volunteering' });

function row(kind: ClassEmailRow['kind'], registrationId: string, status: ClassEmailRow['status'] = 'claimed', eventId = 'e1'): ClassEmailRow {
  return { eventId, kind, registrationId, status, claimedAt: '2026-11-10T11:00:00.000Z', resolvedAt: null, round: 0 };
}

interface Options {
  event?: Partial<EventRow> | null;
  items?: MondayItemColumns[];
  ledger?: ClassEmailRow[];
  mode?: WriteMode;
  sandbox?: string | null;
  secret?: string | undefined;
  peopleLookup?: () => Promise<{ id: string } | null>;
  postUpdate?: () => Promise<void>;
  createTimelineItem?: (input: TimelineItemInput) => Promise<string>;
  timelineActivityId?: string | null;
  store?: ClassEmailStore;
  volunteersBoard?: number | null;
  // 'placeholder' sets all five new Volunteers-board columns to the placeholder: the pre-cutover (legacy) config.
  volunteerColumns?: 'placeholder';
  queueFails?: boolean;
  now?: Date;
}

function harness(o: Options = {}) {
  const config = testConfig({}, 'volunteersBoard' in o ? { volunteers: o.volunteersBoard ?? null } : {});
  config.attendeeSync.classEmails.sandboxRecipient = o.sandbox ?? null;
  config.attendeeSync.classEmails.timelineActivityId = o.timelineActivityId ?? null;
  if (o.volunteerColumns === 'placeholder') for (const key of NEW_VOLUNTEER_COLUMN_KEYS) config.attendeeSync.volunteers[key] = PLACEHOLDER_COLUMN_ID;
  const items = new Map<string, MondayItemColumns>();
  for (const i of [mondayItem('900', 'Learn to Ride', {}), ...(o.items ?? [reg('10'), reg('11')])]) items.set(i.id, i);
  const client = {
    getItems: vi.fn(async (_board: number, ids: string[]) => ids.flatMap((id) => (items.has(id) ? [items.get(id)!] : []))),
    changeColumnValues: vi.fn().mockResolvedValue(undefined),
    findItemByColumnValue: vi.fn(o.peopleLookup ?? (async () => ({ id: '50' }))),
    createItem: vi.fn().mockResolvedValue({ id: '51' }),
    postUpdate: vi.fn(o.postUpdate ?? (async () => undefined)),
    createTimelineItem: vi.fn<(input: TimelineItemInput) => Promise<string>>(o.createTimelineItem ?? (async () => 'tl1')),
   
  };
  const mondayClient = vi.fn(() => client as unknown as MondayClient);
  const store = fakeClassEmailStore(o.ledger ?? []);
  const routeStore = o.store ?? store;
  const eventStore = fakeEventStore({ getEvent: vi.fn(async (id: string) => (o.event === null || id !== 'e1' ? null : eventRow(o.event))) });
  const attendeeStore = fakeAttendeeStore({
    listByEvent: vi.fn(async (eventId: string) => (eventId === 'e1' ? [...items.keys()].filter((k) => k !== '900').map((k) => attendee(`a${k}`, k)) : [attendee('zz', '99', eventId)])),
  });
  const queued: WriteQueueMessage[] = [];
  const queue = {
    send: async (message: WriteQueueMessage) => void queued.push(message),
    sendBatch: async (messages: WriteQueueMessage[]) => {
      if (o.queueFails) throw new Error('queue down');
      queued.push(...messages);
    },
  };
  // What the write queue consumer would do with the follow-ups the route enqueued: runs each
  // message (and any it chains) against this harness's Monday client, collecting what throws.
  const errors: unknown[] = [];
  const drain = async () => {
    while (queued.length > 0) {
      const message = queued.shift()!;
      if (message.kind !== 'class-email') continue;
      try {
        await processClassEmail(message, { eventStore, mondayClient: client as unknown as MondayClient, config, queue } as unknown as ProcessBatchDeps);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  const app = new Hono();
  registerClassEmailRoutes(app, {
    queue, store: routeStore, mondayClient, secret: 'secret' in o ? o.secret : SECRET, eventStore, attendeeStore, config,
    writeMode: async () => o.mode ?? 'on', now: () => o.now ?? NOW,
  });
  return { app, client, mondayClient, store, items, eventStore, attendeeStore, queued, drain, errors };
}

type App = ReturnType<typeof harness>['app'];
function call(app: App, method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = { 'X-Class-Email-Secret': SECRET }, ctx?: ExecutionContext) {
  return app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  }, undefined, ctx);
}
const get = (h: { app: App }, eventId = 'e1') => call(h.app, 'GET', `/class-emails/${eventId}`);
// A result is followed by the queue consumer's turn, as it would be in production.
async function post(h: { app: App; drain?: () => Promise<void> }, route: 'claim' | 'result' | 'release', body: unknown) {
  const res = await call(h.app, 'POST', `/class-emails/e1/${route}`, body);
  if (route === 'result') await h.drain?.();
  return res;
}
const sendResult = (kind: string, results: unknown, over: Record<string, unknown> = {}) => ({ kind, sender: 'coach@svbc.org', subject: 'See you soon', results, ...over });

afterEach(() => vi.restoreAllMocks());

describe('authentication', () => {
  const routes: [string, string, unknown][] = [
    ['GET', '/class-emails/e1', undefined],
    ['POST', '/class-emails/e1/claim', { kind: 'reminder' }],
    ['POST', '/class-emails/e1/result', sendResult('reminder', [])],
    ['POST', '/class-emails/e1/release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: [] }],
  ];

  it('rejects a missing or wrong secret on all four routes', async () => {
    const h = harness({ ledger: [row('reminder', '10')] });
    for (const [method, path, body] of routes) {
      for (const headers of [{}, { 'X-Class-Email-Secret': 'wrong' }, { 'X-Class-Email-Secret': '' }] as Record<string, string>[]) {
        const res = await call(h.app, method as 'GET' | 'POST', path, body, headers);
        expect(res.status, `${method} ${path}`).toBe(401);
      }
    }
    expect(h.mondayClient).not.toHaveBeenCalled();
    expect(h.eventStore.getEvent).not.toHaveBeenCalled();
    expect(h.store.rows).toEqual([row('reminder', '10')]);
  });

  it('rejects every request when the secret is unset', async () => {
    for (const secret of [undefined, '']) {
      const h = harness({ secret });
      for (const [method, path, body] of routes) {
        for (const headers of [{}, { 'X-Class-Email-Secret': '' }, { 'X-Class-Email-Secret': 'anything' }] as Record<string, string>[]) {
          expect((await call(h.app, method as 'GET' | 'POST', path, body, headers)).status).toBe(401);
        }
      }
      expect(h.mondayClient).not.toHaveBeenCalled();
    }
  });
});

describe('GET /class-emails/:eventId', () => {
  it('returns all three kinds, and 404s an unknown event', async () => {
    const h = harness({ event: { ...PAST, eventbriteStatus: 'completed' }, items: [reg('10', { [rc.attendanceColumn]: 'Attended' }), reg('11')], ledger: [row('thank-you', '12', 'sent')] });
    const res = await get(h);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as any;
    expect(body.event).toEqual({ name: 'Learn to Ride', startsAt: PAST.startsAt, endsAt: PAST.endsAt, status: 'completed' });
    expect(body.writesOn).toBe(true);
    expect(Object.keys(body.kinds).sort()).toEqual(['missed-you', 'reminder', 'thank-you', 'update']);
    expect(body.kinds.reminder.refusal).toMatch(/already started/);
    expect(body.kinds['thank-you'].recipients.map((r: any) => r.registrationId)).toEqual(['10']);
    expect(body.kinds['thank-you'].sent).toBe(1);
    expect(body.kinds['missed-you'].recipients.map((r: any) => r.registrationId)).toEqual(['11']);

    expect((await get(h, 'nope')).status).toBe(404);
    expect(((await (await get(h, 'nope')).json()) as any).error).toEqual(expect.any(String));
    expect((await get(harness({ event: { mondayItemId: null } }))).status).toBe(404);
    expect((await get(harness({ event: null }))).status).toBe(404);
  });

  it('on a volunteer event, plans for the Volunteers board, read from the Events item Program', async () => {
    const h = harness({ items: [volunteerEvent(), vol('10'), vol('11', { [vc.statusColumn]: 'Canceled' })] });
    const body = (await (await get(h)).json()) as any;
    expect(body.kinds.reminder.recipients.map((r: any) => [r.registrationId, r.email, r.firstName])).toEqual([['10', 'v10@real.org', 'Al']]);
    expect(h.client.getItems).toHaveBeenCalledWith(666, ['10', '11'], [vc.statusColumn, vc.attendeeEmailColumn, vc.attendeeNameColumn, vc.ticketTypeColumn, vc.startTimeColumn, vc.endTimeColumn]);
    expect(h.client.getItems).not.toHaveBeenCalledWith(333, expect.anything(), expect.anything());

    const claim = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(claim.recipients.map((r: any) => r.registrationId)).toEqual(['10']);
  });

  it('a participant event still reads Event Registrations', async () => {
    const h = harness({ items: [reg('10')] });
    await get(h);
    expect(h.client.getItems).toHaveBeenCalledWith(333, ['10'], [rc.attendanceColumn, rc.roleColumn, rc.attendeeEmailColumn, rc.firstNameColumn]);
  });

  it('a volunteer event fails loudly when the Volunteers board is half-configured', async () => {
    const h = harness({ items: [volunteerEvent(), vol('10')], volunteersBoard: null });
    // The route wrapper logs the config error and answers 502, never the error text.
    expect((await get(h)).status).toBe(502);
    expect((await post(h, 'claim', { kind: 'reminder' })).status).toBe(502);
    expect(h.client.getItems).not.toHaveBeenCalledWith(333, ['10'], expect.anything());
    // A participant event does not need it.
    expect((await get(harness({ items: [reg('10')], volunteersBoard: null }))).status).toBe(200);
  });

  describe('before the Volunteers board is configured (legacy)', () => {
    it.each([['board set', 666], ['board null', null]] as const)('a volunteer event plans from Event Registrations by Role (%s), never the Volunteers board', async (_name, board) => {
      const h = harness({
        items: [volunteerEvent(), reg('10', { [rc.roleColumn]: 'Volunteer' }), reg('11')], volunteersBoard: board, volunteerColumns: 'placeholder',
      });
      const res = await get(h);
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.kinds.reminder.recipients.map((r: any) => [r.registrationId, r.email, r.firstName])).toEqual([['10', 'p10@real.org', 'F10']]);
      expect(h.client.getItems).toHaveBeenCalledWith(333, ['10', '11'], [rc.attendanceColumn, rc.roleColumn, rc.attendeeEmailColumn, rc.firstNameColumn]);
      expect(h.client.getItems.mock.calls.map((call) => call[0])).not.toContain(666);
    });

    it('a missed-you on a volunteer event sets No-show on Event Registrations', async () => {
      const h = harness({
        items: [volunteerEvent(), reg('10', { [rc.roleColumn]: 'Volunteer' })], ledger: [row('missed-you', '10')], event: PAST, volunteerColumns: 'placeholder',
      });
      await post(h, 'result', sendResult('missed-you', [{ registrationId: '10', status: 'sent' }]));
      expect(h.client.changeColumnValues).toHaveBeenCalledWith(333, '10', { [rc.attendanceColumn]: 'No-show' });
      expect(h.client.getItems.mock.calls.map((call) => call[0])).not.toContain(666);
    });
  });

  it('returns the event fields, reading the venue and address from the Events item', async () => {
    const ev = testConfig().attendeeSync.events;
    const items = [mondayItem('900', 'Learn to Ride', { [ev.venueColumn]: 'Millbrae Rec', [ev.addressColumn]: '477 Lincoln Cir' }), reg('10')];
    const h = harness({ items });
    const body = (await (await get(h)).json()) as any;
    expect(body.fields).toEqual({
      'Class Day': 'Thursday',
      'Class Date': 'November 12',
      'Start Time': '9:00 AM',
      'End Time': '11:00 AM',
      'Arrival Time': '8:55 AM',
      'Spanish Day': 'jueves',
      'Spanish Date': '12 de noviembre',
      'Spanish Time': '9:00 a.m.',
      'Spanish Arrival Time': '8:55 a.m.',
      'Class Location': 'Millbrae Rec, 477 Lincoln Cir',
      'Event Day': 'Thursday',
      'Event Date': 'November 12',
      'Event Location': 'Millbrae Rec, 477 Lincoln Cir',
    });
    expect(h.client.getItems).toHaveBeenCalledWith(expect.any(Number), ['900'], [ev.venueColumn, ev.addressColumn, ev.programColumn]);
  });

  it('returns null for a class field Eventbrite has not given', async () => {
    const body = (await (await get(harness())).json()) as any;
    expect(body.fields['Class Location']).toBeNull();
    expect(body.fields['Class Day']).toBe('Thursday');
  });

  it('reports writesOn false and still serves the plan when writes are not on', async () => {
    const res = await get(harness({ mode: 'hold' }));
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).writesOn).toBe(false);
  });

  it("never includes other events' registrations", async () => {
    const h = harness({ ledger: [row('reminder', '99', 'claimed', 'other'), row('reminder', '98', 'sent', 'other')] });
    const text = await (await get(h)).text();
    expect(h.attendeeStore.listByEvent).toHaveBeenCalledTimes(1);
    expect(h.attendeeStore.listByEvent).toHaveBeenCalledWith('e1');
    const body = JSON.parse(text);
    expect(body.kinds.reminder.sent).toBe(0);
    expect(body.kinds.reminder.unresolved).toEqual([]);
    expect(body.kinds.reminder.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11']);
    expect(text).not.toContain('"99"');
    expect(text).not.toContain('"98"');
  });
});

describe('POST claim', () => {
  it('re-plans from live Monday data', async () => {
    const h = harness();
    const before = ((await (await get(h)).json()) as any).kinds.reminder.recipients;
    expect(before.map((r: any) => r.registrationId)).toEqual(['10', '11']);

    h.items.set('11', reg('11', { [rc.attendanceColumn]: 'Canceled' }));
    const res = await post(h, 'claim', { kind: 'reminder' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.refusal).toBeNull();
    expect(body.recipients).toEqual([{ registrationId: '10', email: 'p10@real.org', firstName: 'F10', name: 'Al One' }]);
    expect(h.store.rows.map((r) => [r.registrationId, r.status])).toEqual([['10', 'claimed']]);
  });

  it('claim refuses a canceled event', async () => {
    const h = harness({ event: { eventbriteStatus: 'canceled' } });
    const res = await post(h, 'claim', { kind: 'reminder' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.refusal).toMatch(/canceled/);
    expect(body.recipients).toEqual([]);
    expect(h.store.rows).toEqual([]);
  });

  it('refuses a reminder once the class has started, claiming nothing', async () => {
    const h = harness({ event: PAST });
    const body = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(body.refusal).toMatch(/already started/);
    expect(h.store.rows).toEqual([]);
  });

  it('a second claim returns no recipients', async () => {
    const h = harness();
    expect((((await (await post(h, 'claim', { kind: 'reminder' })).json()) as any).recipients as unknown[]).length).toBe(2);
    const second = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(second).toEqual({ refusal: null, recipients: [], extras: [] });
  });

  it('claims only the registrations the page left checked, leaving the rest for a later send', async () => {
    const h = harness({ items: [reg('10'), reg('11'), reg('12')] });
    const body = (await (await post(h, 'claim', { kind: 'reminder', registrationIds: ['10', '12', '99'] })).json()) as any;
    expect(body.recipients.map((r: any) => r.registrationId)).toEqual(['10', '12']);
    expect(h.store.rows.map((r) => r.registrationId)).toEqual(['10', '12']);
    const later = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(later.recipients.map((r: any) => r.registrationId)).toEqual(['11']);
  });

  it('an empty selection claims nobody', async () => {
    const h = harness();
    const body = (await (await post(h, 'claim', { kind: 'reminder', registrationIds: [] })).json()) as any;
    expect(body).toEqual({ refusal: null, recipients: [], extras: [] });
    expect(h.store.rows).toEqual([]);
  });

  it('hands back added recipients, recording nothing for them, and drops repeats and planned addresses', async () => {
    const h = harness();
    const extras = [
      { email: ' Host@Example.org ', firstName: ' Hana ' },
      { email: 'host@example.org', firstName: 'Again' },
      { email: 'P10@real.org', firstName: 'Al' },
      { email: 'coach@example.org' },
    ];
    const body = (await (await post(h, 'claim', { kind: 'reminder', extras })).json()) as any;
    expect(body.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11']);
    expect(body.extras).toEqual([{ email: 'Host@Example.org', firstName: 'Hana' }, { email: 'coach@example.org', firstName: '' }]);
    expect(h.store.rows.map((r) => r.registrationId)).toEqual(['10', '11']);
  });

  it('keeps an added address that matches an unchecked registration', async () => {
    const h = harness();
    const body = (await (await post(h, 'claim', { kind: 'reminder', registrationIds: ['11'], extras: [{ email: 'p10@real.org', firstName: 'Al' }] })).json()) as any;
    expect(body.recipients.map((r: any) => r.registrationId)).toEqual(['11']);
    expect(body.extras).toEqual([{ email: 'p10@real.org', firstName: 'Al' }]);
  });

  it('sends added recipients even when every registration already has the email', async () => {
    const h = harness({ ledger: [row('reminder', '10', 'sent'), row('reminder', '11', 'sent')] });
    const body = (await (await post(h, 'claim', { kind: 'reminder', extras: [{ email: 'host@example.org', firstName: 'Hana' }] })).json()) as any;
    expect(body).toEqual({ refusal: null, recipients: [], extras: [{ email: 'host@example.org', firstName: 'Hana' }] });
  });

  it('hands back no added recipients when the email is refused', async () => {
    const h = harness({ event: PAST });
    const body = (await (await post(h, 'claim', { kind: 'reminder', extras: [{ email: 'host@example.org', firstName: 'Hana' }] })).json()) as any;
    expect(body.refusal).toMatch(/already started/);
    expect(body.extras).toEqual([]);
  });

  it('returns only what the store says it newly claimed, when another claim wins a race', async () => {
    const h = harness();
    const claim = h.store.claim;
    h.store.claim = async (e, k, ids, at) => claim(e, k, ids.filter((id) => id !== '10'), at);
    const body = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(body.recipients.map((r: any) => r.registrationId)).toEqual(['11']);
  });

  it('claim returns 503 and records nothing unless writes are on', async () => {
    for (const mode of ['off', 'hold', 'unknown'] as const) {
      const h = harness({ mode });
      const res = await post(h, 'claim', { kind: 'reminder' });
      expect(res.status, mode).toBe(503);
      expect(((await res.json()) as any).error).toEqual(expect.any(String));
      expect(h.store.rows).toEqual([]);
      expect(h.mondayClient).not.toHaveBeenCalled();
    }
  });

  it('404s an unknown event', async () => {
    const h = harness({ event: null });
    expect((await post(h, 'claim', { kind: 'reminder' })).status).toBe(404);
  });

  it('refuses when the Events item is archived, deleted or purged, claiming nothing', async () => {
    for (const state of ['archived', 'deleted']) {
      const h = harness();
      h.items.set('900', mondayItem('900', 'Learn to Ride', {}, { state }));
      expect((await post(h, 'claim', { kind: 'reminder' })).status, state).toBe(404);
      expect(h.store.rows).toEqual([]);
    }
    const purged = harness();
    purged.items.delete('900');
    expect((await post(purged, 'claim', { kind: 'reminder' })).status).toBe(404);
    expect(purged.store.rows).toEqual([]);
  });
});

describe('POST result', () => {
  it('result marks rows, and ignores ids that were not claimed for this event and kind', async () => {
    const h = harness({
      items: [reg('10'), reg('11'), reg('12'), reg('13')],
      ledger: [row('reminder', '10'), row('reminder', '11'), row('thank-you', '12'), row('reminder', '13', 'claimed', 'other')],
    });
    const res = await post(h, 'result', sendResult('reminder', [
      { registrationId: '10', status: 'sent' },
      { registrationId: '11', status: 'failed', error: 'bounced' },
      { registrationId: '12', status: 'sent' },
      { registrationId: '13', status: 'sent' },
      { registrationId: '14', status: 'sent' },
    ]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, sent: 1, failed: 1, unresolved: 1 });
    const state = h.store.rows.map((r) => `${r.eventId}/${r.kind}/${r.registrationId}=${r.status}`);
    expect(state).toEqual(['e1/reminder/10=sent', 'e1/reminder/11=failed', 'e1/thank-you/12=claimed', 'other/reminder/13=claimed']);
  });

  it('does not resolve a row that is already sent or failed', async () => {
    const h = harness({ ledger: [row('reminder', '10', 'sent'), row('reminder', '11', 'failed')] });
    const body = (await (await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'failed' }, { registrationId: '11', status: 'sent' }]))).json()) as any;
    expect(body).toMatchObject({ sent: 0, failed: 0 });
    expect(h.store.rows.map((r) => r.status)).toEqual(['sent', 'failed']);
    expect(h.client.postUpdate).not.toHaveBeenCalled();
  });

  it('result on a missed-you sets No-show only on confirmed rows still Registered', async () => {
    const h = harness({
      items: [reg('10'), reg('11', { [rc.attendanceColumn]: 'Attended' }), reg('12', { [rc.attendanceColumn]: 'No-show' }), reg('13')],
      ledger: [row('missed-you', '10'), row('missed-you', '11'), row('missed-you', '12'), row('missed-you', '13')],
    });
    await post(h, 'result', sendResult('missed-you', [
      { registrationId: '10', status: 'sent' },
      { registrationId: '11', status: 'sent' },
      { registrationId: '12', status: 'sent' },
      { registrationId: '13', status: 'failed', error: 'x' },
      { registrationId: '14', status: 'sent' },
    ]));
    expect(h.client.changeColumnValues).toHaveBeenCalledTimes(1);
    expect(h.client.changeColumnValues).toHaveBeenCalledWith(333, '10', { [rc.attendanceColumn]: 'No-show' });
    // Read fresh for each sent id that was claimed.
    for (const id of ['10', '11', '12']) expect(h.client.getItems).toHaveBeenCalledWith(333, [id], [rc.attendanceColumn]);
    expect(h.client.getItems).not.toHaveBeenCalledWith(333, ['13'], expect.anything());
  });

  it('writes no Attendance for a reminder or a thank-you', async () => {
    const h = harness({ items: [reg('10', { [rc.attendanceColumn]: 'Attended', [rc.attendeeLinkColumn]: '5550001' })], ledger: [row('thank-you', '10'), row('reminder', '10')] });
    await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
  });

  it('result on a thank-you links People when Attendee is blank, and never overwrites a link', async () => {
    const h = harness({
      items: [reg('10', { [rc.attendanceColumn]: 'Attended' }), reg('11', { [rc.attendanceColumn]: 'Attended', [rc.attendeeLinkColumn]: '5550001' })],
      ledger: [row('thank-you', '10'), row('thank-you', '11')],
    });
    await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }]));
    expect(h.client.findItemByColumnValue).toHaveBeenCalledTimes(1);
    expect(h.client.findItemByColumnValue).toHaveBeenCalledWith(42, 'people_email_col', 'p10@real.org');
    expect(h.client.changeColumnValues).toHaveBeenCalledTimes(1);
    expect(h.client.changeColumnValues).toHaveBeenCalledWith(333, '10', { [rc.attendeeLinkColumn]: { item_ids: [50] } });
  });

  describe('on a volunteer event', () => {
    const volHarness = (items: MondayItemColumns[], ledger: ClassEmailRow[], over: Options = {}) => harness({ items: [volunteerEvent(), ...items], ledger, event: PAST, ...over });

    it('a missed-you sets No-show on the Volunteers board, only on rows still RSVP', async () => {
      const h = volHarness([vol('10'), vol('11', { [vc.statusColumn]: 'Completed' }), vol('12', { [vc.statusColumn]: 'No-show' })], [row('missed-you', '10'), row('missed-you', '11'), row('missed-you', '12')]);
      await post(h, 'result', sendResult('missed-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }, { registrationId: '12', status: 'sent' }]));
      expect(h.client.changeColumnValues).toHaveBeenCalledTimes(1);
      expect(h.client.changeColumnValues).toHaveBeenCalledWith(666, '10', { [vc.statusColumn]: 'No-show' });
      for (const id of ['10', '11', '12']) expect(h.client.getItems).toHaveBeenCalledWith(666, [id], [vc.statusColumn]);
    });

    it('a thank-you links People through the Volunteer column when it is blank, never overwriting', async () => {
      const h = volHarness([vol('10', { [vc.statusColumn]: 'Completed' }), vol('11', { [vc.statusColumn]: 'Completed', [vc.volunteerLinkColumn]: '5550001' })], [row('thank-you', '10'), row('thank-you', '11')]);
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }]));
      expect(h.client.findItemByColumnValue).toHaveBeenCalledTimes(1);
      expect(h.client.findItemByColumnValue).toHaveBeenCalledWith(42, 'people_email_col', 'v10@real.org');
      expect(h.client.changeColumnValues).toHaveBeenCalledTimes(1);
      expect(h.client.changeColumnValues).toHaveBeenCalledWith(666, '10', { [vc.volunteerLinkColumn]: { item_ids: [50] } });
    });

    it('a thank-you that creates the person splits the volunteer name into First and Last Name', async () => {
      const h = volHarness([vol('10', { [vc.statusColumn]: 'Completed' })], [row('thank-you', '10')], { peopleLookup: async () => null });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
      expect(h.client.createItem).toHaveBeenCalledWith(42, 'Al One', expect.anything());
      expect(h.client.changeColumnValues).toHaveBeenCalledWith(42, '51', { first_col: 'Al', last_col: 'One' });
    });

    it.each([
      ['Eventbrite attendee 123', 'Unknown'],
      ['Casey Staff', 'Casey Staff'],
    ])('names a person created from item "%s", with no name column, "%s"', async (itemName, personName) => {
      const item = mondayItem('10', itemName, { [vc.statusColumn]: 'Completed', [vc.attendeeEmailColumn]: 'v10@real.org', [vc.volunteerLinkColumn]: '' });
      const h = volHarness([item], [row('thank-you', '10')], { peopleLookup: async () => null });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
      expect(h.client.createItem).toHaveBeenCalledWith(42, personName, expect.anything());
    });

    it('names a person from the name column when the item still has the fallback name', async () => {
      const item = mondayItem('10', 'Eventbrite attendee 123', { [vc.statusColumn]: 'Completed', [vc.attendeeEmailColumn]: 'v10@real.org', [vc.attendeeNameColumn]: 'Al One', [vc.volunteerLinkColumn]: '' });
      const h = volHarness([item], [row('thank-you', '10')], { peopleLookup: async () => null });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
      expect(h.client.createItem).toHaveBeenCalledWith(42, 'Al One', expect.anything());
    });

    it('writes no names from the item name when the volunteer name column is blank', async () => {
      const blank = mondayItem('10', 'Eventbrite attendee 123', { [vc.statusColumn]: 'Completed', [vc.attendeeEmailColumn]: 'v10@real.org', [vc.volunteerLinkColumn]: '' });
      const h = volHarness([blank], [row('thank-you', '10')], { peopleLookup: async () => null });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
      expect(h.client.createItem).toHaveBeenCalledTimes(1);
      expect(h.client.changeColumnValues).not.toHaveBeenCalledWith(42, expect.anything(), expect.anything());
    });

    it('timeline entries read the Volunteers board for the address and first name', async () => {
      const h = volHarness([vol('10', { [vc.statusColumn]: 'Completed' })], [row('thank-you', '10')], { timelineActivityId: 'act-1' });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }], { subject: 'Thanks {{First Name}}' }));
      expect(h.client.getItems).toHaveBeenCalledWith(666, ['10'], [vc.attendeeEmailColumn, vc.attendeeNameColumn]);
      expect(h.client.findItemByColumnValue).toHaveBeenCalledWith(42, 'people_email_col', 'v10@real.org');
      expect(h.client.createTimelineItem).toHaveBeenCalledWith(expect.objectContaining({ itemId: '50', title: 'Thanks Al' }));
    });

    it('a volunteer with no name column gets no first-name fill, not the placeholder item name', async () => {
      const blank = mondayItem('10', 'Eventbrite attendee 123', { [vc.statusColumn]: 'Completed', [vc.attendeeEmailColumn]: 'v10@real.org' });
      const h = volHarness([blank], [row('thank-you', '10')], { timelineActivityId: 'act-1' });
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }], { subject: 'Thanks {{First Name}}' }));
      expect(h.client.createTimelineItem).toHaveBeenCalledWith(expect.objectContaining({ title: 'Thanks {{First Name}}' }));
    });

    it('the result update names a failed volunteer by address, from the Volunteers board', async () => {
      const h = volHarness([vol('10')], [row('thank-you', '10')]);
      await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'failed', error: 'bounced' }]));
      const body = (h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1];
      expect(body).toContain('Failed: v10@real.org (bounced)');
    });
  });

  it('a thank-you that creates the person writes First Name from its column and Last Name from the rest of the name', async () => {
    const h = harness({
      event: PAST, ledger: [row('thank-you', '10')], peopleLookup: async () => null,
      items: [reg('10', { [rc.attendanceColumn]: 'Attended', [rc.attendeeNameColumn]: 'Al Bo One', [rc.firstNameColumn]: 'Al Bo' })],
    });
    await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }]));
    expect(h.client.getItems).toHaveBeenCalledWith(333, ['10'], [rc.attendeeEmailColumn, rc.attendeeLinkColumn, rc.attendeeNameColumn, rc.firstNameColumn]);
    expect(h.client.createItem).toHaveBeenCalledWith(42, 'Al One', expect.anything());
    expect(h.client.changeColumnValues).toHaveBeenCalledWith(42, '51', { first_col: 'Al Bo', last_col: 'One' });
  });

  it('does not link People for a failed thank-you', async () => {
    const h = harness({ items: [reg('10', { [rc.attendanceColumn]: 'Attended' })], ledger: [row('thank-you', '10')] });
    await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'failed', error: 'x' }]));
    expect(h.client.findItemByColumnValue).not.toHaveBeenCalled();
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
  });

  it("a People match failure doesn't lose the result", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({
      items: [reg('10', { [rc.attendanceColumn]: 'Attended' }), reg('11', { [rc.attendanceColumn]: 'Attended' })],
      ledger: [row('thank-you', '10'), row('thank-you', '11')],
      peopleLookup: async () => { throw new Error('Monday refused p10@real.org'); },
    });
    const res = await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }]));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sent: 2 });
    expect(h.store.rows.map((r) => r.status)).toEqual(['sent', 'sent']);
    // Each failing People match is the queue's to retry; the request's own log never carries an address.
    expect(h.errors).toHaveLength(2);
    expect(JSON.stringify(error.mock.calls)).not.toContain('real.org');
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
  });

  it('a Monday client that cannot be built does not lose the result', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ ledger: [row('reminder', '10')] });
    h.mondayClient.mockImplementation(() => { throw new Error('no MONDAY_AUTH'); });
    const res = await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    expect(res.status).toBe(200);
    expect(h.store.rows[0]!.status).toBe('sent');
  });

  it('result posts one update with kind, sender, subject, counts and failed addresses', async () => {
    const h = harness({ items: [reg('10'), reg('11'), reg('12')], ledger: [row('reminder', '10'), row('reminder', '11'), row('reminder', '12')] });
    const long = 'x'.repeat(300);
    await post(h, 'result', sendResult('reminder', [
      { registrationId: '10', status: 'sent' },
      { registrationId: '11', status: 'failed', error: 'Invalid\nrecipient' },
      { registrationId: '12', status: 'failed', error: long },
    ]));
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
    const [itemId, text] = h.client.postUpdate.mock.calls[0] as unknown as [string, string];
    expect(itemId).toBe('900');
    expect(text.split('\n')).toEqual([
      'Event email: Reminder, "See you soon". Sent by coach@svbc.org to 1 person.',
      'Failed: p11@real.org (Invalid recipient)',
      `Failed: p12@real.org (${'x'.repeat(200)})`,
    ]);
  });

  it('escapes the subject and failure text, which go into an HTML update body', async () => {
    const h = harness({ items: [reg('10'), reg('11')], ledger: [row('reminder', '10'), row('reminder', '11')] });
    await post(h, 'result', sendResult('reminder', [
      { registrationId: '10', status: 'sent' },
      { registrationId: '11', status: 'failed', error: '<img src=x onerror=alert(1)> & "more"' },
    ], { subject: 'Bring <b>lights</b> & "locks"' }));
    const text = (h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1];
    expect(text.split('\n')).toEqual([
      'Event email: Reminder, "Bring &lt;b&gt;lights&lt;/b&gt; &amp; &quot;locks&quot;". Sent by coach@svbc.org to 1 person.',
      'Failed: p11@real.org (&lt;img src=x onerror=alert(1)&gt; &amp; &quot;more&quot;)',
    ]);
  });

  it('result posts Unconfirmed lines for claimed rows left over, even when this call recorded nothing new', async () => {
    const h = harness({ items: [reg('10'), reg('11'), reg('12')], ledger: [row('reminder', '10'), row('reminder', '11'), row('reminder', '77'), row('thank-you', '12')] });
    await post(h, 'result', sendResult('reminder', [{ registrationId: '12', status: 'sent' }]));
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
    expect((h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1].split('\n')).toEqual([
      'Event email: Reminder, "See you soon". Sent by coach@svbc.org to 0 people.',
      'Unconfirmed: p10@real.org, check Sent mail',
      'Unconfirmed: p11@real.org, check Sent mail',
      'Unconfirmed: registration 77, check Sent mail',
    ]);
  });

  it('lists only still-claimed rows as unconfirmed, with the sandbox address in the sandbox', async () => {
    const h = harness({ sandbox: 'sink@svbc.org', ledger: [row('reminder', '10'), row('reminder', '11')] });
    await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    const text = (h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1];
    expect(text.split('\n')).toEqual([
      'Event email: Reminder, "See you soon". Sent by coach@svbc.org to 1 person.',
      'Unconfirmed: sink@svbc.org, check Sent mail',
    ]);
    expect(text).not.toContain('real.org');
  });

  it('posts no update when nothing was acted on and nothing is unconfirmed', async () => {
    const h = harness({ ledger: [row('reminder', '10', 'sent')] });
    await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    expect(h.client.postUpdate).not.toHaveBeenCalled();
  });

  it('says "people" for a plural count and omits Failed lines when none failed', async () => {
    const h = harness({ ledger: [row('thank-you', '10'), row('thank-you', '11')] });
    await post(h, 'result', sendResult('thank-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }], { subject: 'Thanks' }));
    expect(h.client.postUpdate).toHaveBeenCalledWith('900', 'Event email: Thank-you, "Thanks". Sent by coach@svbc.org to 2 people.');
  });

  it('names the added recipients in the update, with any that failed', async () => {
    const h = harness({ ledger: [row('reminder', '10')] });
    const res = await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }], {
      extras: [{ email: 'host@example.org', status: 'sent' }, { email: 'a&b@example.org', status: 'failed', error: 'Gmail said no' }],
    }));
    expect(await res.json()).toEqual({ ok: true, sent: 1, failed: 0, unresolved: 0, extrasSent: 1, extrasFailed: 1 });
    expect((h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1].split('\n')).toEqual([
      'Event email: Reminder, "See you soon". Sent by coach@svbc.org to 1 person.',
      'Also sent to, added by hand: host@example.org',
      'Failed, added by hand: a&amp;b@example.org (Gmail said no)',
    ]);
    expect(h.queued).toEqual([]);
  });

  it('posts an update for a send that went only to added recipients', async () => {
    const h = harness();
    await post(h, 'result', sendResult('reminder', [], { extras: [{ email: 'host@example.org', status: 'sent' }, { email: 'co@example.org', status: 'sent' }] }));
    expect((h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1].split('\n')).toEqual([
      'Event email: Reminder, "See you soon". Sent by coach@svbc.org to 0 people.',
      'Also sent to, added by hand: host@example.org, co@example.org',
    ]);
  });

  it("a failed update post doesn't lose the result", async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = harness({ ledger: [row('reminder', '10')], postUpdate: async () => { throw new Error('boom for p10@real.org'); } });
    const res = await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sent: 1 });
    expect(h.store.rows[0]!.status).toBe('sent');
    expect(error).toHaveBeenCalled();
    expect(JSON.stringify(error.mock.calls)).not.toContain('real.org');
  });

  it('records the ledger under any write mode, and skips every Monday write unless on', async () => {
    for (const mode of ['off', 'hold', 'unknown'] as const) {
      const h = harness({ mode, ledger: [row('missed-you', '10'), row('missed-you', '11'), row('missed-you', '12')] });
      const res = await post(h, 'result', sendResult('missed-you', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'failed', error: 'x' }]));
      expect(res.status, mode).toBe(200);
      expect(await res.json()).toEqual({ ok: true, sent: 1, failed: 1, unresolved: 2 });
      expect(h.store.rows.map((r) => r.status)).toEqual(['sent', 'failed', 'claimed']);
      expect(h.mondayClient).not.toHaveBeenCalled();
    }
  });

  it('still refuses a malformed result under any write mode', async () => {
    const h = harness({ mode: 'off', ledger: [row('reminder', '10')] });
    expect((await post(h, 'result', sendResult('reminder', 'nope'))).status).toBe(400);
    expect(h.store.rows[0]!.status).toBe('claimed');
  });

  it('404s an unknown event', async () => {
    expect((await post(harness({ event: null }), 'result', sendResult('reminder', []))).status).toBe(404);
  });
});

describe('POST result: the update comes before the follow-ups', () => {
  const missedYou = (o: Options = {}) => harness({ ledger: [row('missed-you', '10')], ...o });
  const sentOne = sendResult('missed-you', [{ registrationId: '10', status: 'sent' }]);

  it('posts the update and queues the follow-ups; nothing else is written in the request', async () => {
    const h = missedYou();
    const res = await call(h.app, 'POST', '/class-emails/e1/result', sentOne);
    expect(res.status).toBe(200);
    expect(h.store.rows[0]!.status).toBe('sent');
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
    expect(h.queued).toEqual([{ kind: 'class-email', step: 'follow-up', eventId: 'e1', emailKind: 'missed-you', audience: 'Participant', registrationId: '10' }]);

    await h.drain();
    expect(h.client.changeColumnValues).toHaveBeenCalledWith(333, '10', { [rc.attendanceColumn]: 'No-show' });
    expect(h.client.postUpdate.mock.invocationCallOrder[0]!).toBeLessThan(h.client.changeColumnValues.mock.invocationCallOrder[0]!);
  });

  it('queues one message per sent person however many there are, with no Monday call per person', async () => {
    const ids = Array.from({ length: 150 }, (_, i) => String(1000 + i));
    const h = harness({ items: ids.map((id) => reg(id)), ledger: ids.map((id) => row('thank-you', id)), event: PAST });
    await call(h.app, 'POST', '/class-emails/e1/result', sendResult('thank-you', ids.map((registrationId) => ({ registrationId, status: 'sent' }))));
    expect(h.queued.map((m) => (m as { registrationId: string }).registrationId)).toEqual(ids);
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
    expect(h.client.findItemByColumnValue).not.toHaveBeenCalled();
  });

  it('queues nothing for a reminder with no timeline activity, or for failed people', async () => {
    const reminder = harness({ ledger: [row('reminder', '10')] });
    await post(reminder, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }]));
    expect(reminder.queued).toEqual([]);
    const failed = missedYou();
    await post(failed, 'result', sendResult('missed-you', [{ registrationId: '10', status: 'failed', error: 'x' }]));
    expect(failed.queued).toEqual([]);
  });

  it('reports on the Events item, without ids or addresses, when the follow-ups cannot be queued', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = missedYou({ queueFails: true });
    expect((await call(h.app, 'POST', '/class-emails/e1/result', sentOne)).status).toBe(200);
    const updates = h.client.postUpdate.mock.calls.map((c) => String((c as unknown[])[1]));
    expect(updates.some((u) => u.includes('could not be queued for 1 person'))).toBe(true);
    expect(JSON.stringify(error.mock.calls)).not.toContain('real.org');
  });

  it('still queues the follow-ups when the update fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const h = missedYou({ postUpdate: async () => { throw new Error('boom'); } });
    await post(h, 'result', sentOne);
    expect(h.client.changeColumnValues).toHaveBeenCalledTimes(1);
  });

  it('a follow-up that throws is left to the queue to retry, not swallowed', async () => {
    const h = missedYou();
    await call(h.app, 'POST', '/class-emails/e1/result', sentOne);
    h.client.getItems.mockImplementation(async () => { throw new Error('Monday refused p10@real.org'); });
    await h.drain();
    expect(h.errors).toHaveLength(1);
  });
});

describe('POST release', () => {
  const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
  const claimedAgo = (registrationId: string, ms: number): ClassEmailRow => ({ ...row('reminder', registrationId), claimedAt: ago(ms) });
  const release = (h: { app: App }, registrationIds: string[]) => post(h, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds });

  it('keeps the age limit at 10 minutes, longer than an Apps Script run', () => {
    expect(RELEASE_MIN_CLAIM_AGE_MS).toBe(10 * 60 * 1000);
  });

  it('release frees old claims and failed rows and counts them in the update', async () => {
    const h = harness({ ledger: [row('reminder', '10'), row('reminder', '11', 'failed'), row('reminder', '12', 'sent'), row('thank-you', '13')] });
    const res = await release(h, ['10', '11', '12', '14']);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, released: 2, tooRecent: 0 });
    expect(h.store.rows.map((r) => `${r.kind}/${r.registrationId}=${r.status}`)).toEqual(['reminder/12=sent', 'thank-you/13=claimed']);
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
    expect(h.client.postUpdate).toHaveBeenCalledWith('900', 'Event email: Reminder. coach@svbc.org released 2 people who were not confirmed sent, so they can be emailed again.');
  });

  it('refuses a claim younger than 10 minutes and counts only what was released', async () => {
    const h = harness({ ledger: [claimedAgo('10', RELEASE_MIN_CLAIM_AGE_MS - 1), claimedAgo('11', RELEASE_MIN_CLAIM_AGE_MS), claimedAgo('12', 60_000)] });
    expect(await (await release(h, ['10', '11', '12'])).json()).toEqual({ ok: true, released: 1, tooRecent: 2 });
    expect(h.store.rows.map((r) => r.registrationId)).toEqual(['10', '12']);
    expect(h.client.postUpdate).toHaveBeenCalledTimes(1);
    expect(h.client.postUpdate).toHaveBeenCalledWith('900', 'Event email: Reminder. coach@svbc.org released 1 person who was not confirmed sent, so they can be emailed again.');
  });

  it('releases a failed row at any age', async () => {
    const h = harness({ ledger: [{ ...claimedAgo('10', 1000), status: 'failed' }] });
    expect(await (await release(h, ['10'])).json()).toEqual({ ok: true, released: 1, tooRecent: 0 });
    expect(h.store.rows).toEqual([]);
  });

  it('posts nothing when every id is too recent', async () => {
    const h = harness({ ledger: [claimedAgo('10', 1000)] });
    expect(await (await release(h, ['10'])).json()).toEqual({ ok: true, released: 0, tooRecent: 1 });
    expect(h.store.rows).toHaveLength(1);
    expect(h.client.postUpdate).not.toHaveBeenCalled();
    expect(h.mondayClient).not.toHaveBeenCalled();
  });

  it('applies the guard through the real D1 store, leaving sent rows', async () => {
    await env.DB.exec('DELETE FROM class_email_recipients');
    const store = new D1ClassEmailStore(env.DB);
    await store.claim('e1', 'reminder', ['10', '11', '12'], ago(RELEASE_MIN_CLAIM_AGE_MS));
    await store.claim('e1', 'reminder', ['13', '14'], ago(1000));
    await store.resolve('e1', 'reminder', '11', 'sent', ago(500));
    await store.resolve('e1', 'reminder', '14', 'failed', ago(500));
    const h = harness({ store, items: [reg('10'), reg('11'), reg('12'), reg('13')] });
    expect(await (await release(h, ['10', '11', '13', '14'])).json()).toEqual({ ok: true, released: 2, tooRecent: 1 });
    expect((await store.listByEvent('e1')).map((r) => [r.registrationId, r.status]).sort()).toEqual([['11', 'sent'], ['12', 'claimed'], ['13', 'claimed']]);
  });

  it('posts no update when nothing was released, and survives a failed post', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const none = harness({ ledger: [row('reminder', '12', 'sent')] });
    expect((await post(none, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['12'] })).status).toBe(200);
    expect(none.client.postUpdate).not.toHaveBeenCalled();
    expect(none.store.rows).toHaveLength(1);

    const failing = harness({ ledger: [row('reminder', '10')], postUpdate: async () => { throw new Error('boom'); } });
    expect((await post(failing, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['10'] })).status).toBe(200);
    expect(failing.store.rows).toEqual([]);
  });

  it('returns 503 unless writes are on, and 404s an unknown event', async () => {
    const h = harness({ mode: 'off', ledger: [row('reminder', '10')] });
    expect((await post(h, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['10'] })).status).toBe(503);
    expect(h.store.rows).toHaveLength(1);
    expect((await post(harness({ event: null }), 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['10'] })).status).toBe(404);
  });
});

describe('validation', () => {
  const ok = { registrationId: '10', status: 'sent' };
  const cases: [string, 'claim' | 'result' | 'release', unknown][] = [
    ['unknown kind on claim', 'claim', { kind: 'newsletter' }],
    ['missing kind on claim', 'claim', {}],
    ['non-object body', 'claim', [1]],
    ['unknown kind on result', 'result', sendResult('newsletter', [])],
    ['non-array results', 'result', sendResult('reminder', 'nope')],
    ['non-string sender', 'result', sendResult('reminder', [], { sender: 7 })],
    ['sender that is not an address', 'result', sendResult('reminder', [], { sender: 'coach' })],
    ['sender with a space', 'result', sendResult('reminder', [], { sender: 'a b@svbc.org' })],
    ['non-string subject', 'result', sendResult('reminder', [], { subject: null })],
    ['501 results', 'result', sendResult('reminder', Array.from({ length: 501 }, (_, i) => ({ registrationId: `${i}`, status: 'sent' })))],
    ['unknown result status', 'result', sendResult('reminder', [{ registrationId: '10', status: 'maybe' }])],
    ['non-string registrationId', 'result', sendResult('reminder', [{ registrationId: 10, status: 'sent' }])],
    ['non-string error', 'result', sendResult('reminder', [{ ...ok, status: 'failed', error: 4 }])],
    ['non-object result entry', 'result', sendResult('reminder', ['10'])],
    ['unknown kind on release', 'release', { kind: 'x', sender: 'coach@svbc.org', registrationIds: [] }],
    ['non-array registrationIds', 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: '10' }],
    ['non-string registrationIds', 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: [10] }],
    ['501 registrationIds', 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: Array.from({ length: 501 }, (_, i) => `${i}`) }],
    ['release sender that is not an address', 'release', { kind: 'reminder', sender: 'x', registrationIds: [] }],
    ['non-array registrationIds on claim', 'claim', { kind: 'reminder', registrationIds: '10' }],
    ['non-string registrationIds on claim', 'claim', { kind: 'reminder', registrationIds: [10] }],
    ['non-array extras on claim', 'claim', { kind: 'reminder', extras: 'host@example.org' }],
    ['an extra that is not an address', 'claim', { kind: 'reminder', extras: [{ email: 'host' }] }],
    ['an extra with a non-string first name', 'claim', { kind: 'reminder', extras: [{ email: 'host@example.org', firstName: 3 }] }],
    ['21 extras', 'claim', { kind: 'reminder', extras: Array.from({ length: 21 }, (_, i) => ({ email: `h${i}@example.org` })) }],
    ['non-array extras on result', 'result', sendResult('reminder', [], { extras: {} })],
    ['an extra result that is not an address', 'result', sendResult('reminder', [], { extras: [{ email: 'host', status: 'sent' }] })],
    ['an extra result with an unknown status', 'result', sendResult('reminder', [], { extras: [{ email: 'host@example.org', status: 'maybe' }] })],
    ['21 extra results', 'result', sendResult('reminder', [], { extras: Array.from({ length: 21 }, (_, i) => ({ email: `h${i}@example.org`, status: 'sent' })) })],
  ];

  it.each(cases)('400s %s', async (_name, route, body) => {
    const h = harness({ ledger: [row('reminder', '10')] });
    const res = await post(h, route, body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toEqual(expect.any(String));
    expect(h.store.rows).toEqual([row('reminder', '10')]);
  });

  it('400s a body that is not JSON', async () => {
    const h = harness();
    expect((await call(h.app, 'POST', '/class-emails/e1/claim', '{nope')).status).toBe(400);
  });

  it('accepts exactly 500 results', async () => {
    const h = harness();
    const res = await post(h, 'result', sendResult('reminder', Array.from({ length: 500 }, (_, i) => ({ registrationId: `${i}`, status: 'sent' }))));
    expect(res.status).toBe(200);
  });
});

describe('sandbox lock', () => {
  const SANDBOX = 'sandbox-sink@svbc.org';
  const sandboxItems = () => [reg('10'), reg('11'), reg('12')];

  it('no real address appears in any response when sandboxRecipient is set, and a class of several still returns several', async () => {
    const h = harness({ sandbox: SANDBOX, items: sandboxItems(), ledger: [row('thank-you', '13')] });
    const gotten = await (await get(h)).text();
    const claimed = await (await post(h, 'claim', { kind: 'reminder' })).text();
    const again = await (await post(h, 'claim', { kind: 'reminder' })).text();
    const released = await (await post(h, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['10'] })).text();
    for (const text of [gotten, claimed, again, released]) expect(text).not.toContain('real.org');

    const kinds = JSON.parse(gotten).kinds;
    expect(kinds.reminder.recipients).toHaveLength(3);
    expect(kinds.reminder.recipients.every((r: any) => r.email === SANDBOX)).toBe(true);
    expect(kinds['thank-you'].unresolved.every((r: any) => r.email === SANDBOX)).toBe(true);
    const claimBody = JSON.parse(claimed);
    expect(claimBody.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11', '12']);
    expect(claimBody.recipients.every((r: any) => r.email === SANDBOX)).toBe(true);
  });

  it('plans on the real addresses, so duplicates are still caught before the swap', async () => {
    const h = harness({ sandbox: SANDBOX, items: [reg('10', { [rc.attendeeEmailColumn]: 'same@real.org' }), reg('11', { [rc.attendeeEmailColumn]: 'Same@real.org' })] });
    const body = (await (await post(h, 'claim', { kind: 'reminder' })).json()) as any;
    expect(body.recipients.map((r: any) => r.registrationId)).toEqual(['10']);
  });

  it('keeps each unresolved status, and checkedIn, through the swap', async () => {
    const h = harness({ sandbox: SANDBOX, event: PAST, items: [reg('10', { [rc.attendanceColumn]: 'Attended' }), reg('11')], ledger: [row('thank-you', '10'), row('missed-you', '11', 'failed')] });
    const kinds = ((await (await get(h)).json()) as any).kinds;
    expect(kinds['thank-you'].unresolved).toEqual([{ registrationId: '10', email: SANDBOX, firstName: 'F10', name: 'Al One', status: 'claimed' }]);
    expect(kinds['missed-you'].unresolved).toEqual([{ registrationId: '11', email: SANDBOX, firstName: 'F11', name: 'Bo Two', status: 'failed' }]);
    expect(kinds['missed-you'].checkedIn).toBe(1);
  });

  it('swaps added recipients for the sandbox address too', async () => {
    const h = harness({ sandbox: SANDBOX });
    const text = await (await post(h, 'claim', { kind: 'reminder', extras: [{ email: 'host@real.org', firstName: 'Hana' }] })).text();
    expect(text).not.toContain('real.org');
    expect(JSON.parse(text).extras).toEqual([{ email: SANDBOX, firstName: 'Hana' }]);
  });

  it('uses the replaced address in the update Failed lines', async () => {
    const h = harness({ sandbox: SANDBOX, ledger: [row('reminder', '10'), row('reminder', '11')] });
    const res = await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'failed', error: 'bounced' }]));
    expect(await res.text()).not.toContain('real.org');
    const text = (h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1];
    expect(text).toContain(`Failed: ${SANDBOX} (bounced)`);
    expect(text).not.toContain('real.org');
  });
});

describe('logging', () => {
  it('no address or name reaches console.*', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const h = harness({
      event: PAST,
      items: [reg('10', { [rc.attendanceColumn]: 'Attended' }), reg('11', { [rc.attendanceColumn]: 'Attended' })],
      peopleLookup: async () => { throw new Error('Monday refused p10@real.org for Al One'); },
      postUpdate: async () => { throw new Error('update for Bo Two at p11@real.org failed'); },
    });
    await get(h);
    const claim = (await (await post(h, 'claim', { kind: 'thank-you', extras: [{ email: 'host@real.org', firstName: 'Hana' }] })).json()) as any;
    expect(claim.recipients).toHaveLength(2);
    await post(h, 'result', sendResult('thank-you', [
      { registrationId: '10', status: 'sent' },
      { registrationId: '11', status: 'failed', error: 'rejected p11@real.org Bo Two' },
    ], { extras: [{ email: 'host@real.org', status: 'failed', error: 'rejected Hana' }] }));
    await post(h, 'release', { kind: 'thank-you', sender: 'coach@svbc.org', registrationIds: ['11'] });
    const logged = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    for (const secretBit of ['real.org', 'Al One', 'Bo Two', 'Hana', 'coach@svbc.org', 'See you soon', 'rejected']) expect(logged).not.toContain(secretBit);
    expect(spies.some((s) => s.mock.calls.length > 0)).toBe(true);
  });
});

describe('POST result: the timeline entries', () => {
  const on = (o: Options) => harness({ timelineActivityId: 'activity-1', ...o });
  const entry = (h: ReturnType<typeof harness>, i: number) => h.client.createTimelineItem.mock.calls[i]![0]!;
  const result = (kind: ClassEmailRow['kind'], subject: string, ids: string[]) => ({
    kind, sender: 'coach@svbc.org', subject, results: ids.map((registrationId) => ({ registrationId, status: 'sent' })),
  });

  it('posts one entry per sent person on their People item, for every kind', async () => {
    for (const kind of ['reminder', 'thank-you', 'missed-you'] as const) {
      const h = on({ ledger: [row(kind, '10'), row(kind, '11')], event: kind === 'reminder' ? {} : PAST });
      const res = await post(h, 'result', result(kind, 'Your class', ['10', '11']));
      expect(res.status).toBe(200);
      expect(h.client.createTimelineItem).toHaveBeenCalledTimes(2);
      expect(entry(h, 0)).toMatchObject({ itemId: '50', customActivityId: 'activity-1', title: 'Your class' });
      expect(entry(h, 0).timestamp).toBe(NOW.toISOString());
      expect(entry(h, 0).summary).toContain('coach@svbc.org');
      expect(entry(h, 0).summary).toContain('Learn to Ride');
    }
  });

  it('an event update entry is numbered and queues no follow-up', async () => {
    const h = on({});
    h.queued.push({ kind: 'class-email', step: 'timeline', eventId: 'e1', emailKind: 'update', update: 2, audience: 'Participant', registrationId: '10', sender: 'coach@svbc.org', subject: 'Moved', sentAt: NOW.toISOString() });
    await h.drain();
    expect(h.errors).toEqual([]);
    expect(h.client.createTimelineItem).toHaveBeenCalledTimes(1);
    expect(entry(h, 0).summary).toMatch(/^Event update 2 for Learn to Ride\./);
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
    expect(h.client.findItemByColumnValue).toHaveBeenCalledTimes(1);
  });

  it('a follow-up message for an event update writes nothing', async () => {
    const h = on({});
    h.queued.push({ kind: 'class-email', step: 'follow-up', eventId: 'e1', emailKind: 'update', update: 1, audience: 'Participant', registrationId: '10' });
    await h.drain();
    expect(h.errors).toEqual([]);
    expect(h.client.getItems).not.toHaveBeenCalled();
    expect(h.client.changeColumnValues).not.toHaveBeenCalled();
  });

  it('falls back to the registration, and never creates a person', async () => {
    const h = on({ ledger: [row('reminder', '10')], peopleLookup: async () => null });
    await post(h, 'result', result('reminder', 'Your class', ['10']));
    expect(entry(h, 0).itemId).toBe('10');
    expect(h.client.createItem).not.toHaveBeenCalled();
  });

  it('skips failed and unconfirmed people', async () => {
    const h = on({ ledger: [row('reminder', '10'), row('reminder', '11'), row('reminder', '12')], items: [reg('10'), reg('11'), reg('12')] });
    await post(h, 'result', { kind: 'reminder', sender: 'coach@svbc.org', subject: 'S', results: [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'failed', error: 'x' }] });
    expect(h.client.createTimelineItem).toHaveBeenCalledTimes(1);
    expect(entry(h, 0).itemId).toBe('50');
  });

  it("fills the person's name and the class details into the title", async () => {
    const h = on({ ledger: [row('reminder', '10')] });
    await post(h, 'result', result('reminder', 'Hi {{First Name}}: {{Class Day}} {{Unknown}}', ['10']));
    expect(entry(h, 0).title).toBe('Hi F10: Thursday {{Unknown}}');
  });

  it('escapes the entry content', async () => {
    const h = on({ ledger: [row('reminder', '10')] });
    await post(h, 'result', result('reminder', 'A <b> & C', ['10']));
    expect(entry(h, 0).content).toContain('A &lt;b&gt; &amp; C');
  });

  it("a failed entry throws for the queue to retry, and doesn't hold up the others", async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue('tl2');
    const h = on({ ledger: [row('reminder', '10'), row('reminder', '11')], createTimelineItem: create });
    const res = await post(h, 'result', result('reminder', 'S', ['10', '11']));
    expect(res.status).toBe(200);
    expect(create).toHaveBeenCalledTimes(2);
    expect(h.errors).toHaveLength(1);
  });

  it('posts nothing when the write switch is off, or no activity is configured', async () => {
    const off = on({ ledger: [row('reminder', '10')], mode: 'off' });
    await post(off, 'result', result('reminder', 'S', ['10']));
    expect(off.client.createTimelineItem).not.toHaveBeenCalled();
    const none = harness({ ledger: [row('reminder', '10')] });
    await post(none, 'result', result('reminder', 'S', ['10']));
    expect(none.client.createTimelineItem).not.toHaveBeenCalled();
  });

  it('still links People on a thank-you, and posts entries first', async () => {
    const h = on({ ledger: [row('thank-you', '10')], event: PAST, items: [reg('10', { [rc.attendanceColumn]: 'Attended' })] });
    await post(h, 'result', result('thank-you', 'Thanks', ['10']));
    expect(h.client.createTimelineItem.mock.invocationCallOrder[0]!).toBeLessThan(h.client.changeColumnValues.mock.invocationCallOrder[0]!);
  });
});

describe('event updates', () => {
  const reminded = [row('reminder', '10', 'sent'), row('reminder', '11', 'sent')];
  const upd = (registrationId: string, status: ClassEmailRow['status'], round: number): ClassEmailRow => ({ ...row('update', registrationId, status), round });
  const claimIds = async (h: { app: App }, update: number) => (((await (await post(h, 'claim', { kind: 'update', update })).json()) as any).recipients as { registrationId: string }[]).map((r) => r.registrationId);

  it('claim validates the update number', async () => {
    const h = harness({ ledger: reminded });
    for (const body of [{ kind: 'update' }, { kind: 'reminder', update: 1 }, { kind: 'update', update: 0 }, { kind: 'update', update: 1.5 }, { kind: 'update', update: '1' }]) {
      const res = await post(h, 'claim', body);
      expect(res.status).toBe(400);
    }
    expect(h.store.rows).toEqual(reminded);
  });

  it('claim refuses an update number that is not latest or next', async () => {
    const h = harness({ ledger: reminded });
    const early = await post(h, 'claim', { kind: 'update', update: 2 });
    expect(early.status).toBe(400);
    expect(((await early.json()) as any).error).toBe('Only update 1 can be sent now.');
    expect(await claimIds(h, 1)).toEqual(['10', '11']);
    expect(await claimIds(h, 1)).toEqual([]);
    const skip = await post(h, 'claim', { kind: 'update', update: 3 });
    expect(skip.status).toBe(400);
    expect(((await skip.json()) as any).error).toBe('Only update 1 or 2 can be sent now.');
    expect(await claimIds(h, 2)).toEqual(['10', '11']);
    expect((await post(h, 'claim', { kind: 'update', update: 1 })).status).toBe(400);
    expect(h.store.rows.filter((r) => r.kind === 'update').map((r) => `${r.round}/${r.registrationId}`)).toEqual(['1/10', '1/11', '2/10', '2/11']);
  });

  it('two claims of the next update split the recipients', async () => {
    const h = harness({ ledger: reminded });
    const [a, b] = await Promise.all([claimIds(h, 1), claimIds(h, 1)]);
    expect([...a, ...b].sort()).toEqual(['10', '11']);
  });

  it('claim of the latest update hands out only who it has not reached', async () => {
    const h = harness({ ledger: [...reminded, upd('10', 'sent', 1)] });
    expect(await claimIds(h, 1)).toEqual(['11']);
  });

  it('goes to everyone Registered before any reminder, who can all still get the reminder', async () => {
    const h = harness();
    const before = (await (await get(h)).json()) as any;
    expect(before.kinds.update.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11']);
    expect(await claimIds(h, 1)).toEqual(['10', '11']);
    const after = (await (await get(h)).json()) as any;
    expect(after.kinds.reminder.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11']);
  });

  it('can be sent once the event has started, and is refused once it has ended', async () => {
    const during = harness({ ledger: reminded, event: { startsAt: '2026-11-10T11:00:00.000Z', endsAt: '2026-11-10T13:00:00.000Z' } });
    expect(await claimIds(during, 1)).toEqual(['10', '11']);
    const ended = harness({ ledger: reminded, event: PAST });
    const body = (await (await post(ended, 'claim', { kind: 'update', update: 1 })).json()) as any;
    expect(body.refusal).toBe('This event has ended, so an update can no longer be sent.');
    expect(ended.store.rows).toEqual(reminded);
  });

  it('GET lists earlier updates and plans the next one', async () => {
    const h = harness({ ledger: [...reminded, upd('10', 'sent', 1), upd('11', 'failed', 1)] });
    const body = (await (await get(h)).json()) as any;
    expect(body.latestUpdate).toBe(1);
    expect(body.updates).toEqual([{ number: 1, sent: 1, unresolved: [{ registrationId: '11', email: 'p11@real.org', firstName: 'F11', name: 'Bo Two', status: 'failed' }], recipients: [] }]);
    expect(body.kinds.update.recipients.map((r: any) => r.registrationId)).toEqual(['10', '11']);
    expect(body.kinds.update.sent).toBe(0);
    const none = (await (await get(harness({ ledger: reminded }))).json()) as any;
    expect(none).toMatchObject({ latestUpdate: 0, updates: [] });
  });

  it('GET says who the latest update would still reach, and only for the latest', async () => {
    const h = harness({ ledger: [...reminded, upd('10', 'sent', 1), upd('11', 'sent', 1), upd('10', 'sent', 2)] });
    const body = (await (await get(h)).json()) as any;
    expect(body.updates[0]).not.toHaveProperty('recipients');
    expect(body.updates[1].recipients).toEqual([{ registrationId: '11', email: 'p11@real.org', firstName: 'F11', name: 'Bo Two' }]);
  });

  it('result records an update round and posts "Event update N"', async () => {
    const h = harness({ ledger: [...reminded, upd('10', 'sent', 1), upd('10', 'claimed', 2), upd('11', 'claimed', 2)], timelineActivityId: 'activity-1' });
    const res = await call(h.app, 'POST', '/class-emails/e1/result', sendResult('update', [{ registrationId: '10', status: 'sent' }, { registrationId: '11', status: 'sent' }], { update: 2, subject: 'Moved' }));
    expect(await res.json()).toEqual({ ok: true, sent: 2, failed: 0, unresolved: 0 });
    expect(h.store.rows.filter((r) => r.kind === 'update').map((r) => `${r.round}/${r.registrationId}=${r.status}`)).toEqual(['1/10=sent', '2/10=sent', '2/11=sent']);
    expect(h.client.postUpdate).toHaveBeenCalledWith('900', 'Event email: Event update 2, "Moved". Sent by coach@svbc.org to 2 people.');
    expect(h.queued).toEqual([expect.objectContaining({ step: 'timeline', emailKind: 'update', update: 2, registrationId: '10' }), expect.objectContaining({ registrationId: '11', update: 2 })]);
  });

  it('queues nothing for an update with no timeline activity', async () => {
    const h = harness({ ledger: [...reminded, upd('10', 'claimed', 1)] });
    await call(h.app, 'POST', '/class-emails/e1/result', sendResult('update', [{ registrationId: '10', status: 'sent' }], { update: 1 }));
    expect(h.queued).toEqual([]);
  });

  it('release frees only that update round', async () => {
    const h = harness({ ledger: [upd('10', 'failed', 1), upd('10', 'failed', 2)] });
    const res = await post(h, 'release', { kind: 'update', update: 2, sender: 'coach@svbc.org', registrationIds: ['10'] });
    expect(await res.json()).toEqual({ ok: true, released: 1, tooRecent: 0 });
    expect(h.store.rows.map((r) => r.round)).toEqual([1]);
    expect(h.client.postUpdate).toHaveBeenCalledWith('900', 'Event email: Event update 2. coach@svbc.org released 1 person who was not confirmed sent, so they can be emailed again.');
  });

  it('result and release validate the update number too', async () => {
    const h = harness({ ledger: [upd('10', 'claimed', 1)] });
    expect((await call(h.app, 'POST', '/class-emails/e1/result', sendResult('update', [{ registrationId: '10', status: 'sent' }]))).status).toBe(400);
    expect((await post(h, 'release', { kind: 'reminder', update: 1, sender: 'coach@svbc.org', registrationIds: ['10'] })).status).toBe(400);
    expect(h.store.rows[0]!.status).toBe('claimed');
  });
});

describe('per-Shift volunteer emails', () => {
  const hour = (h: number) => JSON.stringify({ hour: h, minute: 0 });
  // A listing at 08:00 to 12:00 Pacific; Valet works 12:00 PM to 4:00 PM, Setup 8:00 AM to 12:00 PM.
  const LISTING = { startsAt: '2026-11-12T16:00:00.000Z', endsAt: '2026-11-12T20:00:00.000Z' };
  function shiftVol(id: string, shift: string, times: [number, number] | null, over: Record<string, string> = {}): MondayItemColumns {
    const base = vol(id, { [vc.ticketTypeColumn]: shift, ...over });
    return times === null ? base : { ...base, values: { ...base.values, [vc.startTimeColumn]: hour(times[0]), [vc.endTimeColumn]: hour(times[1]) } };
  }
  const shiftHarness = (items: MondayItemColumns[], over: Options = {}) => harness({ items: [volunteerEvent(), ...items], event: LISTING, ...over });
  const standard = () => [shiftVol('10', 'Valet', [12, 16]), shiftVol('11', 'Valet', [12, 16]), shiftVol('12', 'Setup', [8, 12])];
  const getShift = (h: { app: App }, shift: string) => call(h.app, 'GET', `/class-emails/e1?shift=${encodeURIComponent(shift)}`);
  const ids = (list: any[]) => list.map((r) => r.registrationId);

  it('GET lists each Shift with its times, and none for a class', async () => {
    const body = (await (await get(shiftHarness(standard()))).json()) as any;
    expect(body.shifts).toEqual([
      { shift: 'Setup', label: 'Setup', recipients: 1, blankRows: 0, startTime: '8:00 AM', endTime: '12:00 PM', conflict: null },
      { shift: 'Valet', label: 'Valet', recipients: 2, blankRows: 0, startTime: '12:00 PM', endTime: '4:00 PM', conflict: null },
    ]);
    expect(ids(body.kinds.reminder.recipients)).toEqual(['10', '11', '12']);
    expect(((await (await get(harness())).json()) as any).shifts).toEqual([]);
  });

  it('GET with a Shift gives that Shift its times and only its people', async () => {
    const body = (await (await getShift(shiftHarness(standard()), 'Valet')).json()) as any;
    expect(body.fields['Start Time']).toBe('12:00 PM');
    expect(body.fields['Arrival Time']).toBe('11:55 AM');
    expect(ids(body.kinds.reminder.recipients)).toEqual(['10', '11']);
    expect(body.shifts).toHaveLength(2);
    // The event block stays the listing's.
    expect(body.event.startsAt).toBe(LISTING.startsAt);
  });

  it('an empty ?shift= is the blank Shift, and a Shift with only Canceled rows is valid with nobody', async () => {
    const items = [shiftVol('10', '', null), shiftVol('11', 'Valet', [12, 16], { [vc.statusColumn]: 'Canceled' })];
    const blank = await getShift(shiftHarness(items), '');
    expect(blank.status).toBe(200);
    expect(ids(((await blank.json()) as any).kinds.reminder.recipients)).toEqual(['10']);
    const canceled = await getShift(shiftHarness(items), 'Valet');
    expect(canceled.status).toBe(200);
    expect(((await canceled.json()) as any).kinds.reminder.recipients).toEqual([]);
  });

  it('claims only the named Shift', async () => {
    const h = shiftHarness(standard());
    const body = (await (await post(h, 'claim', { kind: 'reminder', shift: 'Valet' })).json()) as any;
    expect(body.refusal).toBeNull();
    expect(ids(body.recipients)).toEqual(['10', '11']);
    expect(h.store.rows.map((r) => r.registrationId)).toEqual(['10', '11']);
  });

  it('refuses a Shift whose rows disagree, and claims nothing', async () => {
    const h = shiftHarness([shiftVol('10', 'Valet', [12, 16]), shiftVol('11', 'Valet', [13, 16])]);
    const body = (await (await post(h, 'claim', { kind: 'reminder', shift: 'Valet' })).json()) as any;
    expect(body.refusal).toMatch(/Shift "Valet" has different times/);
    expect(body.recipients).toEqual([]);
    expect(h.store.rows).toEqual([]);
  });

  it('a reminder uses the Shift start, not the listing start', async () => {
    const at = (iso: string) => shiftHarness(standard(), { now: new Date(iso) });
    const early = at('2026-11-12T19:00:00.000Z');
    expect(((await (await post(early, 'claim', { kind: 'reminder', shift: 'Valet' })).json()) as any).refusal).toBeNull();
    const late = at('2026-11-12T20:30:00.000Z');
    expect(((await (await post(late, 'claim', { kind: 'reminder', shift: 'Valet' })).json()) as any).refusal).toBe('This shift has already started, so the reminder can no longer be sent.');
  });

  it('answers 400 for a Shift on a class, a Shift matching nobody, or a non-string Shift', async () => {
    const cls = harness();
    const onClass = await post(cls, 'claim', { kind: 'reminder', shift: 'Valet' });
    expect(onClass.status).toBe(400);
    expect(((await onClass.json()) as any).error).toBe('"shift" applies only to volunteer events.');
    expect((await getShift(cls, 'Valet')).status).toBe(400);

    const h = shiftHarness(standard());
    const none = await post(h, 'claim', { kind: 'reminder', shift: 'Parking' });
    expect(none.status).toBe(400);
    expect(((await none.json()) as any).error).toBe('"shift" matches nobody on this event.');
    expect((await getShift(h, 'Parking')).status).toBe(400);
    expect(h.store.rows).toEqual([]);

    for (const route of ['claim', 'result', 'release'] as const) {
      const bad = await post(h, route, { ...sendResult('reminder', []), registrationIds: [], shift: 5 });
      expect(bad.status, route).toBe(400);
      expect(((await bad.json()) as any).error, route).toBe('"shift" must be a string.');
    }
  });

  describe('event updates', () => {
    // 10 and 12 were reminded; 11 (Valet) was not, and still gets every update.
    const reminded = [row('reminder', '10', 'sent'), row('reminder', '12', 'sent')];
    const updRow = (registrationId: string, status: ClassEmailRow['status'], round: number): ClassEmailRow => ({ ...row('update', registrationId, status), round });
    const claimUpdate = async (h: { app: App }, shift: string, update: number, extra: Record<string, unknown> = {}) =>
      (await (await post(h, 'claim', { kind: 'update', update, shift, ...extra })).json()) as any;

    it('a per-Shift update reaches only that Shift\'s people, reminded or not', async () => {
      const h = shiftHarness(standard(), { ledger: reminded });
      expect(ids((await claimUpdate(h, 'Valet', 1)).recipients)).toEqual(['10', '11']);
      expect(h.store.rows.filter((r) => r.kind === 'update').map((r) => r.registrationId)).toEqual(['10', '11']);
    });

    it('Shift B can send update 1 after Shift A has sent it', async () => {
      const h = shiftHarness(standard(), { ledger: [...reminded, updRow('10', 'sent', 1)] });
      expect(ids((await claimUpdate(h, 'Setup', 1)).recipients)).toEqual(['12']);
      // Numbers stay the event's: update 3 is still out of reach.
      const skip = await post(h, 'claim', { kind: 'update', update: 3, shift: 'Setup' });
      expect(skip.status).toBe(400);
      expect(((await skip.json()) as any).error).toBe('Only update 1 or 2 can be sent now.');
    });

    it('GET with a Shift lists each update for that Shift only', async () => {
      const h = shiftHarness(standard(), { ledger: [...reminded, updRow('10', 'sent', 1), updRow('12', 'failed', 1)] });
      const valet = (await (await getShift(h, 'Valet')).json()) as any;
      expect(valet.latestUpdate).toBe(1);
      expect(valet.updates).toEqual([{ number: 1, sent: 1, unresolved: [], recipients: [expect.objectContaining({ registrationId: '11' })] }]);
      expect(ids(valet.kinds.update.recipients)).toEqual(['10', '11']);
      const setup = (await (await getShift(h, 'Setup')).json()) as any;
      expect(setup.updates).toEqual([{ number: 1, sent: 0, unresolved: [expect.objectContaining({ registrationId: '12', status: 'failed' })], recipients: [] }]);
      const all = (await (await get(h)).json()) as any;
      expect(all.updates[0]).toMatchObject({ number: 1, sent: 1 });
      expect(ids(all.updates[0].unresolved)).toEqual(['12']);
    });

    it('extras on a per-Shift claim come back as for any claim', async () => {
      const h = shiftHarness(standard(), { ledger: reminded });
      const body = await claimUpdate(h, 'Valet', 1, { extras: [{ email: 'host@example.org', firstName: 'Hana' }] });
      expect(body.refusal).toBeNull();
      expect(ids(body.recipients)).toEqual(['10', '11']);
      expect(body.extras).toEqual([{ email: 'host@example.org', firstName: 'Hana' }]);
      const reminder = (await (await post(shiftHarness(standard()), 'claim', { kind: 'reminder', shift: 'Setup', extras: [{ email: 'host@example.org' }] })).json()) as any;
      expect(ids(reminder.recipients)).toEqual(['12']);
      expect(reminder.extras).toEqual([{ email: 'host@example.org', firstName: '' }]);
    });

    it('a Shift\'s update is refused once that Shift has ended, in Shift words', async () => {
      // Setup ends at 12:00 PM Pacific (20:00Z); Valet runs until 4:00 PM.
      const h = shiftHarness(standard(), { ledger: reminded, now: new Date('2026-11-12T21:00:00.000Z') });
      expect((await claimUpdate(h, 'Setup', 1)).refusal).toBe('This shift has ended, so an update can no longer be sent.');
      expect(ids((await claimUpdate(h, 'Valet', 1)).recipients)).toEqual(['10', '11']);
    });
  });

  it('names the Shift in the result and release updates', async () => {
    const h = shiftHarness(standard(), { ledger: [row('reminder', '10')] });
    await post(h, 'result', sendResult('reminder', [{ registrationId: '10', status: 'sent' }], { shift: 'Valet' }));
    expect((h.client.postUpdate.mock.calls[0] as unknown as [string, string])[1]).toMatch(/^Event email: Reminder \(Valet\), "See you soon"\./);

    const blank = shiftHarness(standard(), { ledger: [{ ...row('reminder', '10'), claimedAt: '2026-11-10T01:00:00.000Z' }] });
    await post(blank, 'release', { kind: 'reminder', sender: 'coach@svbc.org', registrationIds: ['10'], shift: '' });
    expect((blank.client.postUpdate.mock.calls[0] as unknown as [string, string])[1]).toMatch(/^Event email: Reminder \(no ticket type\)\. /);
  });
});
