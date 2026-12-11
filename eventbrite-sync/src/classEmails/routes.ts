// The routes the event email send page (a Google Apps Script web app) calls. They hand real
// attendee addresses to that page and decide who may be emailed, so: every route checks the shared
// secret before anything else (including before the Monday client is built), the ledger is written
// before any Monday write (and under any write mode, on `result`), and nothing personal reaches console.* (ids, counts and error class
// names only; an `error` string from the page may hold an address, so it is never logged).
import type { Context, Hono } from 'hono';
import type { AttendeeStore } from '../db/attendees';
import type { ClassEmailKind, ClassEmailRow, ClassEmailStore } from '../db/classEmails';
import type { EventStore } from '../db/events';
import type { WriteMode } from '../flags';
import { isActive, statusText, type MondayClient, type MondayItemColumns } from '../monday/client';
import type { EventbriteSyncConfig, EventRow } from '../types';
import type { WriteQueueMessage } from '../consumer/processBatch';
import { sendInBatches, type BatchSender } from '../util/sendBatch';
import { secretsMatch } from '../webhook/route';
import { audienceSource } from './audienceSource';
import { classFields } from './fields';
import { shiftFacts, summarizeShifts } from './shifts';
import { latestUpdate, planKind, type AudienceRole, type ClassFacts, type KindPlan, type Recipient, type RosterEntry } from './plan';
import { loadRoster, sandboxRecipients } from './roster';
import { escapeHtml, kindLabel, oneLine } from './text';

export const CLASS_EMAIL_SECRET_HEADER = 'X-Class-Email-Secret';

// A `claimed` row may be a send still running. Apps Script runs stop at about 6 minutes, so a claim
// this old can no longer be sending and a person may release it after checking Sent mail.
export const RELEASE_MIN_CLAIM_AGE_MS = 10 * 60 * 1000;

export interface ClassEmailRouteDeps {
  store: ClassEmailStore;
  // A function so a missing Monday binding can't break the webhook routes, and so it is only
  // called once the secret has passed.
  mondayClient: () => MondayClient;
  secret: string | undefined;
  eventStore: EventStore;
  attendeeStore: AttendeeStore;
  config: EventbriteSyncConfig;
  // Where each sent person's timeline entry and follow-up go (consumer/processClassEmail.ts).
  queue: BatchSender<WriteQueueMessage>;
  writeMode: () => Promise<WriteMode>;
  now?: () => Date;
}

const KINDS: ClassEmailKind[] = ['reminder', 'thank-you', 'missed-you', 'update'];
const MAX_ENTRIES = 500;
// People a sender adds by hand (the event's host, a co-instructor): few, and typed one at a time.
export const MAX_EXTRAS = 20;
// Deliberately loose: it only has to stop obvious junk, Gmail is the real judge of an address.
const ADDRESS_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

class BadRequest extends Error {}

// The route pattern guarantees the segment; the type doesn't know that.
const idOf = (c: Context): string => c.req.param('eventId') ?? '';

const isKind = (value: unknown): value is ClassEmailKind => typeof value === 'string' && (KINDS as string[]).includes(value);

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new BadRequest('The body must be a JSON object.');
  return body as Record<string, unknown>;
}

function kindOf(body: Record<string, unknown>): ClassEmailKind {
  if (!isKind(body.kind)) throw new BadRequest('"kind" must be reminder, thank-you, missed-you or update.');
  return body.kind;
}

// The Shift (volunteer ticket type) a request is about. Absent means every Shift; the empty string is
// the blank Shift (rows with no ticket type), so it is kept apart from absent.
function shiftOf(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new BadRequest('"shift" must be a string.');
  return value;
}

// `Reminder`, or `Reminder (Valet)` for one Shift, as the Events-item updates name an email.
const kindLabelOf = (kind: ClassEmailKind, round: number, shift: string | undefined): string =>
  shift === undefined ? kindLabel(kind, round) : `${kindLabel(kind, round)} (${escapeHtml(oneLine(shift === '' ? 'no ticket type' : shift))})`;

const isAddress = (value: unknown): value is string => typeof value === 'string' && value.length <= 254 && ADDRESS_PATTERN.test(value);

// The event update's number for kind `update`, which must carry one; 0 for every other kind, which
// must not.
function roundOf(body: Record<string, unknown>, kind: ClassEmailKind): number {
  const { update } = body;
  if (kind !== 'update') {
    if (update !== undefined) throw new BadRequest('"update" is only for kind update.');
    return 0;
  }
  if (typeof update !== 'number' || !Number.isSafeInteger(update) || update < 1) throw new BadRequest('"update" must be a whole number from 1 up.');
  return update;
}

function senderOf(body: Record<string, unknown>): string {
  const { sender } = body;
  if (!isAddress(sender)) throw new BadRequest('"sender" must be an email address.');
  return sender;
}

function idsOf(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) throw new BadRequest(`"${name}" must be an array.`);
  if (value.length > MAX_ENTRIES) throw new BadRequest(`"${name}" can hold at most ${MAX_ENTRIES} entries.`);
  if (!value.every((id): id is string => typeof id === 'string' && id !== '')) throw new BadRequest(`"${name}" must be strings.`);
  return value;
}

// Someone added by hand: on no registration, so in no ledger row, and sent only this once.
export interface ExtraRecipient {
  email: string;
  firstName: string;
}

function entriesOf(value: unknown, name: string): Record<string, unknown>[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new BadRequest(`"${name}" must be an array.`);
  if (value.length > MAX_EXTRAS) throw new BadRequest(`"${name}" can hold at most ${MAX_EXTRAS} entries.`);
  return value.map((entry: unknown) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) throw new BadRequest(`Each of "${name}" must be an object.`);
    return entry as Record<string, unknown>;
  });
}

function parseClaim(raw: unknown): { kind: ClassEmailKind; round: number; registrationIds: string[] | null; extras: ExtraRecipient[]; shift: string | undefined } {
  const body = bodyObject(raw);
  const kind = kindOf(body);
  const round = roundOf(body, kind);
  const shift = shiftOf(body.shift);
  // Absent: everyone the plan allows (what the page sent before it had checkboxes).
  const registrationIds = body.registrationIds === undefined ? null : idsOf(body.registrationIds, 'registrationIds');
  const extras = entriesOf(body.extras, 'extras').map(({ email, firstName }): ExtraRecipient => {
    const address = typeof email === 'string' ? email.trim() : email;
    if (!isAddress(address)) throw new BadRequest('Each of "extras" needs an "email" address.');
    if (firstName !== undefined && typeof firstName !== 'string') throw new BadRequest('An extra "firstName" must be a string.');
    return { email: address, firstName: (firstName ?? '').trim().slice(0, 100) };
  });
  return { kind, round, registrationIds, extras, shift };
}

interface SendResult {
  registrationId: string;
  status: 'sent' | 'failed';
  error: string;
}

interface ExtraResult {
  email: string;
  status: 'sent' | 'failed';
  error: string;
}

function parseResult(raw: unknown): { kind: ClassEmailKind; round: number; sender: string; subject: string; results: SendResult[]; extras: ExtraResult[]; shift: string | undefined } {
  const body = bodyObject(raw);
  const kind = kindOf(body);
  const round = roundOf(body, kind);
  const sender = senderOf(body);
  if (typeof body.subject !== 'string') throw new BadRequest('"subject" must be a string.');
  if (!Array.isArray(body.results)) throw new BadRequest('"results" must be an array.');
  if (body.results.length > MAX_ENTRIES) throw new BadRequest(`"results" can hold at most ${MAX_ENTRIES} entries.`);
  const results = body.results.map((entry: unknown): SendResult => {
    if (typeof entry !== 'object' || entry === null) throw new BadRequest('Each result must be an object.');
    const { registrationId, status, error } = entry as Record<string, unknown>;
    if (typeof registrationId !== 'string' || registrationId === '') throw new BadRequest('Each result needs a "registrationId" string.');
    if (status !== 'sent' && status !== 'failed') throw new BadRequest('Each result "status" must be sent or failed.');
    if (error !== undefined && typeof error !== 'string') throw new BadRequest('A result "error" must be a string.');
    return { registrationId, status, error: error ?? '' };
  });
  const extras = entriesOf(body.extras, 'extras').map(({ email, status, error }): ExtraResult => {
    if (!isAddress(email)) throw new BadRequest('Each of "extras" needs an "email" address.');
    if (status !== 'sent' && status !== 'failed') throw new BadRequest('Each extra "status" must be sent or failed.');
    if (error !== undefined && typeof error !== 'string') throw new BadRequest('An extra "error" must be a string.');
    return { email, status, error: error ?? '' };
  });
  return { kind, round, sender, subject: body.subject, results, extras, shift: shiftOf(body.shift) };
}

function parseRelease(raw: unknown): { kind: ClassEmailKind; round: number; sender: string; registrationIds: string[]; shift: string | undefined } {
  const body = bodyObject(raw);
  const kind = kindOf(body);
  const round = roundOf(body, kind);
  const sender = senderOf(body);
  return { kind, round, sender, registrationIds: idsOf(body.registrationIds, 'registrationIds'), shift: shiftOf(body.shift) };
}

// Monday errors can echo what was sent, so only the class of the failure is ever logged.
const errorKind = (err: unknown): string => (err instanceof Error ? err.name : 'unknown error');

export function registerClassEmailRoutes(app: Hono, deps: ClassEmailRouteDeps): void {
  const { store, config } = deps;
  const now = deps.now ?? (() => new Date());
  const boards = config.monday.boards;
  const ev = config.attendeeSync.events;

  const json =(c: Context, body: unknown, status: 200 | 400 | 401 | 404 | 502 | 503 = 200) => {
    // Responses carry names and addresses: nothing may keep a copy.
    c.header('Cache-Control', 'no-store');
    return c.json(body as object, status);
  };
  const fail = (c: Context, status: 400 | 401 | 404 | 502 | 503, error: string) => json(c, { error }, status);

  const authorized = (c: Context) => secretsMatch(c.req.header(CLASS_EMAIL_SECRET_HEADER), deps.secret);

  async function readJson(c: Context): Promise<unknown> {
    try {
      return await c.req.json();
    } catch {
      throw new BadRequest('The body must be JSON.');
    }
  }

  const writesRefusal = (c: Context) => fail(c, 503, 'Event email writes are not switched on, so nothing can be sent right now.');

  // The event: its ledger row, with a Monday item. Null is a 404.
  async function findEvent(eventId: string): Promise<(EventRow & { mondayItemId: string }) | null> {
    const event = await deps.eventStore.getEvent(eventId);
    return event !== null && event.mondayItemId !== null ? { ...event, mondayItemId: event.mondayItemId } : null;
  }

  // A volunteer event's emails go to its Volunteers; every other event's to its Participants. The
  // program is read from the Events item, as the feed wrote it (or as staff corrected it).
  const audienceOf = (item: MondayItemColumns | undefined): AudienceRole =>
    item !== undefined && config.attendeeSync.volunteerPrograms.includes(statusText(item, ev.programColumn)) ? 'Volunteer' : 'Participant';
  const factsOf = (event: EventRow, item: MondayItemColumns | undefined): ClassFacts => ({
    startsAt: event.startsAt, endsAt: event.endsAt, eventbriteStatus: event.eventbriteStatus, audienceRole: audienceOf(item),
  });

  // The Events item with the columns a route needs, and who the event's emails go to. Null when the
  // item is gone. Which board the audience is read from is audienceSource's call (volunteerBoardMode).
  async function loadEventItem(client: MondayClient, event: EventRow & { mondayItemId: string }, columns: string[]): Promise<{ item: MondayItemColumns; audience: AudienceRole } | null> {
    const [item] = await client.getItems(boards.events!, [event.mondayItemId], [...columns, ev.programColumn]);
    if (!isActive(item)) return null;
    return { item, audience: audienceOf(item) };
  }

  const notFound = (c: Context) => fail(c, 404, 'No such event.');
  const unconfigured = (c: Context) => fail(c, 503, 'Event emails are not set up for this environment.');
  const configured = () => boards.events !== null && boards['event-registrations'] !== null;

  // Wraps a route body: validation errors are 400s, anything else is logged by class and answered
  // 502 (the Worker's own bug or Monday/D1 being down), never with the error text.
  function handle(route: string, run: (c: Context) => Promise<Response>) {
    return async (c: Context): Promise<Response> => {
      if (!(await authorized(c))) return fail(c, 401, 'Unauthorized.');
      try {
        return await run(c);
      } catch (err) {
        if (err instanceof BadRequest) return fail(c, 400, err.message);
        console.error(`eventbrite-sync class emails: ${route} failed for event "${idOf(c)}": ${errorKind(err)}`);
        return fail(c, 502, 'The event email service could not finish that request.');
      }
    };
  }

  // Plans one kind (and round) against live roster and ledger, then swaps in the sandbox address
  // (never before: the one-address rule needs the real ones).
  function planShown(kind: ClassEmailKind, round: number, facts: ClassFacts, roster: RosterEntry[], ledger: ClassEmailRow[], at: Date): KindPlan {
    const plan = planKind(kind, facts, roster, ledger, at, round);
    return { ...plan, recipients: sandboxRecipients(plan.recipients, config), unresolved: sandboxRecipients(plan.unresolved, config) };
  }

  // Every kind, with `update` planned as the next update; the event's earlier updates are listed
  // separately (GET's `updates`).
  function planAll(facts: ClassFacts, roster: RosterEntry[], ledger: ClassEmailRow[], at: Date): Record<string, KindPlan> {
    const next = latestUpdate(ledger) + 1;
    const out: Record<string, KindPlan> = {};
    for (const kind of KINDS) out[kind] = planShown(kind, kind === 'update' ? next : 0, facts, roster, ledger, at);
    return out;
  }

  // The facts and times for one Shift of a volunteer event's roster: the listing's facts, narrowed to
  // that Shift and moved to its agreed times. With no Shift, the listing's own facts. The Shift must
  // be a volunteer event's and have a row of any status, else it is a 400.
  function factsForShift(event: EventRow, item: MondayItemColumns, audience: AudienceRole, roster: RosterEntry[], shift: string | undefined): { facts: ClassFacts; event: EventRow } {
    const facts = factsOf(event, item);
    if (shift === undefined) return { facts, event };
    if (audience !== 'Volunteer') throw new BadRequest('"shift" applies only to volunteer events.');
    if (!roster.some((e) => e.shift === shift)) throw new BadRequest('"shift" matches nobody on this event.');
    const { startsAt, endsAt, conflict } = shiftFacts(event, roster, shift);
    return { facts: { ...facts, startsAt, endsAt, shift, shiftConflict: conflict }, event: { ...event, startsAt, endsAt } };
  }

  app.get('/class-emails/:eventId', handle('GET', async (c) => {
    if (!configured()) return unconfigured(c);
    const shift = shiftOf(c.req.query('shift'));
    const eventId = idOf(c);
    const event = await findEvent(eventId);
    if (event === null) return notFound(c);

    const client = deps.mondayClient();
    const found = await loadEventItem(client, event, [ev.venueColumn, ev.addressColumn]);
    if (found === null) return notFound(c);
    const { item, audience } = found;
    if (audienceSource(config, audience).board === null) return unconfigured(c);
    const [roster, ledger, mode] = await Promise.all([
      loadRoster(eventId, { attendeeStore: deps.attendeeStore, mondayClient: client, config }, audience),
      store.listByEvent(eventId),
      deps.writeMode(),
    ]);

    const scoped = factsForShift(event, item, audience, roster, shift);
    const at = now();
    // Update numbers are the event's, whatever the Shift; each update's people are this Shift's.
    const latest = latestUpdate(ledger);
    // The latest update also says who finishing it would still reach (people reminded since it
    // went out, or released); older ones are closed, so they don't.
    const updates = Array.from({ length: latest }, (_, i) => {
      const { sent, unresolved, recipients } = planShown('update', i + 1, scoped.facts, roster, ledger, at);
      return { number: i + 1, sent, unresolved, ...(i + 1 === latest ? { recipients } : {}) };
    });
    return json(c, {
      event: { name: item.name, startsAt: event.startsAt, endsAt: event.endsAt, status: event.eventbriteStatus },
      fields: classFields(scoped.event, item.columns[ev.venueColumn] ?? '', item.columns[ev.addressColumn] ?? ''),
      writesOn: mode === 'on',
      shifts: audience === 'Volunteer' ? summarizeShifts(roster) : [],
      kinds: planAll(scoped.facts, roster, ledger, at),
      latestUpdate: latest,
      updates,
    });
  }));

  app.post('/class-emails/:eventId/claim', handle('claim', async (c) => {
    const { kind, round, registrationIds, extras, shift } = parseClaim(await readJson(c));
    if ((await deps.writeMode()) !== 'on') return writesRefusal(c);
    if (!configured()) return unconfigured(c);
    const eventId = idOf(c);
    const event = await findEvent(eventId);
    if (event === null) return notFound(c);

    // Always re-planned from live data: what the page was shown earlier may be stale.
    const client = deps.mondayClient();
    const at = now();
    const found = await loadEventItem(client, event, []);
    if (found === null) return notFound(c);
    const { item, audience } = found;
    if (audienceSource(config, audience).board === null) return unconfigured(c);
    const [roster, ledger] = await Promise.all([
      loadRoster(eventId, { attendeeStore: deps.attendeeStore, mondayClient: client, config }, audience),
      store.listByEvent(eventId),
    ]);
    if (kind === 'update') {
      // Finish the latest update or start the next one; an older one stays closed. Two tabs starting
      // the same next update each get a share of the people, never the same person.
      const latest = latestUpdate(ledger);
      if (round !== latest && round !== latest + 1) {
        return fail(c, 400, latest === 0 ? 'Only update 1 can be sent now.' : `Only update ${latest} or ${latest + 1} can be sent now.`);
      }
    }
    const plan = planKind(kind, factsForShift(event, item, audience, roster, shift).facts, roster, ledger, at, round);
    if (plan.refusal !== null) return json(c, { refusal: plan.refusal, recipients: [], extras: [] });

    // Only the people the sender left checked; anyone unchecked stays unclaimed, free for a later send.
    // Someone who registered after the page loaded is not on its list, so is not sent to either.
    const chosen = registrationIds === null ? plan.recipients : plan.recipients.filter((r) => registrationIds.includes(r.registrationId));
    // Only what this call newly claimed goes back; a concurrent claim keeps its own.
    const claimed = new Set(chosen.length === 0 ? [] : await store.claim(eventId, kind, chosen.map((r) => r.registrationId), at.toISOString(), round));
    const granted: Recipient[] = chosen.filter((r) => claimed.has(r.registrationId));

    // Added by hand, so the at-most-once ledger doesn't cover them: each address once, and not one
    // a registration in this send already has. Never written to D1.
    const taken = new Set(granted.map((r) => r.email.trim().toLowerCase()));
    const added: ExtraRecipient[] = [];
    for (const extra of extras) {
      const address = extra.email.toLowerCase();
      if (taken.has(address)) continue;
      taken.add(address);
      added.push(extra);
    }
    console.log(`eventbrite-sync class emails: claimed ${granted.length} of ${plan.recipients.length} ${kind}${round > 0 ? ` ${round}` : ''} (${chosen.length} chosen, ${added.length} added) for event "${eventId}"`);
    return json(c, { refusal: null, recipients: sandboxRecipients(granted, config), extras: sandboxExtras(added) });
  }));

  // The sandbox sends everything to its one inbox, added people included.
  const sandboxExtras = (extras: ExtraRecipient[]): ExtraRecipient[] => {
    const { sandboxRecipient } = config.attendeeSync.classEmails;
    return sandboxRecipient === null ? extras : extras.map((e) => ({ ...e, email: sandboxRecipient }));
  };

  app.post('/class-emails/:eventId/result', handle('result', async (c) => {
    const { kind, round, sender, subject, results, extras, shift } = parseResult(await readJson(c));
    if (!configured()) return unconfigured(c);
    const eventId = idOf(c);
    const event = await findEvent(eventId);
    if (event === null) return notFound(c);

    // Only a registration this event and kind has claimed, and not yet resolved, can be recorded.
    const ledger = await store.listByEvent(eventId);
    const mine = ledger.filter((r) => r.kind === kind && r.round === round);
    const claimedIds = new Set(mine.filter((r) => r.status === 'claimed').map((r) => r.registrationId));
    const acted = new Map<string, SendResult>();
    for (const r of results) if (claimedIds.has(r.registrationId) && !acted.has(r.registrationId)) acted.set(r.registrationId, r);

    // Ledger first: whatever Monday does next cannot lose what was sent.
    const resolvedAt = now().toISOString();
    await store.resolveMany(eventId, kind, [...acted.values()].map((r) => ({ registrationId: r.registrationId, status: r.status })), resolvedAt, round);

    const sentIds = [...acted.values()].filter((r) => r.status === 'sent').map((r) => r.registrationId);
    const failed = [...acted.values()].filter((r) => r.status === 'failed');
    const unresolved = mine.filter((r) => (acted.get(r.registrationId)?.status ?? r.status) !== 'sent').length;
    const extrasSent = extras.filter((e) => e.status === 'sent').length;
    console.log(`eventbrite-sync class emails: result for event "${eventId}" ${kind}${round > 0 ? ` ${round}` : ''}: ${sentIds.length} sent, ${failed.length} failed, ${results.length - acted.size} ignored, ${extrasSent} of ${extras.length} added sent`);

    // Still `claimed` after this call: handed out, never confirmed. The update names them so staff
    // check Sent mail; the page shows them too (GET's `unresolved`).
    const unconfirmed = mine.filter((r) => !acted.has(r.registrationId) && r.status === 'claimed').map((r) => r.registrationId);

    const answer = { ok: true, sent: sentIds.length, failed: failed.length, unresolved, ...(extras.length > 0 ? { extrasSent, extrasFailed: extras.length - extrasSent } : {}) };

    // These emails went out whatever the switch says now, so the ledger above is written under any
    // mode (a switch flipped mid-send must not leave them unconfirmed). Monday is what the switch
    // guards, and nothing replays these writes later.
    const mode = await deps.writeMode();
    if (mode !== 'on') {
      console.log(`eventbrite-sync class emails: Monday writes skipped after result for event "${eventId}": write mode ${mode}`);
      return json(c, answer);
    }

    if (acted.size > 0 || unconfirmed.length > 0 || extras.length > 0) {
      let client: MondayClient | null = null;
      try {
        client = deps.mondayClient();
      } catch (err) {
        console.error(`eventbrite-sync class emails: no Monday client after result for event "${eventId}": ${errorKind(err)}`);
      }
      if (client !== null) {
        const monday = client;
        // Which board the sent ids are items on, read once and only when something needs it, so the
        // update never waits on it. Without it the update still goes out, but the address lookup and the
        // follow-ups (which write to those items) are skipped. Never rejects.
        let audienceLookup: Promise<AudienceRole | null> | null = null;
        const audienceOnce = (): Promise<AudienceRole | null> => (audienceLookup ??= (async () => {
          try {
            return (await loadEventItem(monday, event, []))?.audience ?? null;
          } catch (err) {
            console.error(`eventbrite-sync class emails: could not read the Events item after result for event "${eventId}": ${errorKind(err)}`);
            return null;
          }
        })());
        // The update first: it is the record of the send, and nothing after it can cost it.
        await postResultUpdate(client, event.mondayItemId, eventId, kind, round, shift, sender, subject, sentIds.length, failed, unconfirmed, extras, audienceOnce);
        await enqueueFollowUps(client, event.mondayItemId, eventId, kind, round, shift, sender, subject, sentIds, audienceOnce);
      }
    }
    return json(c, answer);
  }));

  app.post('/class-emails/:eventId/release', handle('release', async (c) => {
    const { kind, round, sender, registrationIds, shift } = parseRelease(await readJson(c));
    if ((await deps.writeMode()) !== 'on') return writesRefusal(c);
    if (!configured()) return unconfigured(c);
    const eventId = idOf(c);
    const event = await findEvent(eventId);
    if (event === null) return notFound(c);

    // A `sent` row is never released; ids with no row are ignored. A `failed` row goes at any time,
    // since its send has finished; a `claimed` row only once it is too old to be still running.
    const claimedBefore = new Date(now().getTime() - RELEASE_MIN_CLAIM_AGE_MS).toISOString();
    const wanted = (await store.listByEvent(eventId)).filter((r) => r.kind === kind && r.round === round && r.status !== 'sent' && registrationIds.includes(r.registrationId));
    const released = (await store.release(eventId, kind, wanted.map((r) => r.registrationId), claimedBefore, round)).length;
    const tooRecent = wanted.filter((r) => r.status === 'claimed' && r.claimedAt > claimedBefore).length;
    console.log(`eventbrite-sync class emails: released ${released} ${kind}${round > 0 ? ` ${round}` : ''} for event "${eventId}", ${tooRecent} too recent`);

    if (released > 0) {
      const people = released === 1 ? 'person' : 'people';
      await postUpdate(event.mondayItemId, eventId, `Event email: ${kindLabelOf(kind, round, shift)}. ${escapeHtml(sender)} released ${released} ${people} who ${released === 1 ? 'was' : 'were'} not confirmed sent, so they can be emailed again.`);
    }
    return json(c, { ok: true, released, tooRecent });
  }));

  async function postUpdate(itemId: string, eventId: string, body: string, client?: MondayClient): Promise<void> {
    try {
      await (client ?? deps.mondayClient()).postUpdate(itemId, body);
    } catch (err) {
      console.error(`eventbrite-sync class emails: update on event "${eventId}" not posted: ${errorKind(err)}`);
    }
  }

  // Each sent person's timeline entry and follow-up (No Show, People link) go to the write queue, one
  // message per person, so they are retried and are not cut off by the wall-clock a response leaves
  // for background work (GL#96). The email has gone: a failure to enqueue is reported on the Events
  // item, since nothing would otherwise do the work. Never rejects.
  async function enqueueFollowUps(
    client: MondayClient, itemId: string, eventId: string, kind: ClassEmailKind, round: number, shift: string | undefined, sender: string, subject: string, sentIds: string[], audienceOnce: () => Promise<AudienceRole | null>
  ): Promise<void> {
    const logsTimeline = config.attendeeSync.classEmails.timelineActivityId !== null;
    // A reminder or an event update has no follow-up, so without timeline entries there is nothing to queue.
    if (sentIds.length === 0 || (!logsTimeline && (kind === 'reminder' || kind === 'update'))) return;
    const audience = await audienceOnce();
    let hasBoard = false;
    try {
      hasBoard = audience !== null && audienceSource(config, audience).board !== null;
    } catch {
      // A half-configured Volunteers board; the same skip as no board.
    }
    if (audience === null || !hasBoard) {
      console.error(`eventbrite-sync class emails: timeline and follow-ups skipped after result for event "${eventId}": no board to read`);
      return;
    }
    const base = { kind: 'class-email' as const, eventId, emailKind: kind, audience, ...(kind === 'update' ? { update: round } : {}) };
    const sentAt = now().toISOString();
    const messages: WriteQueueMessage[] = sentIds.map((registrationId): WriteQueueMessage =>
      logsTimeline ? { ...base, step: 'timeline' as const, registrationId, sender, subject, sentAt } : { ...base, step: 'follow-up' as const, registrationId }
    );
    try {
      await sendInBatches(deps.queue, messages);
    } catch (err) {
      console.error(`eventbrite-sync class emails: could not queue ${messages.length} follow-ups for event "${eventId}" ${kind}: ${errorKind(err)}`);
      await postUpdate(itemId, eventId, `Event email: ${kindLabelOf(kind, round, shift)}. Sent, but the timeline entries and follow-up writes could not be queued for ${messages.length} ${messages.length === 1 ? 'person' : 'people'}. Add them by hand.`, client);
    }
  }

  async function postResultUpdate(
    client: MondayClient, itemId: string, eventId: string, kind: ClassEmailKind, round: number, shift: string | undefined, sender: string, subject: string, sent: number, failed: SendResult[], unconfirmed: string[], extras: ExtraResult[], audienceOnce: () => Promise<AudienceRole | null>
  ): Promise<void> {
    // A Monday update body is HTML: the subject, sender and failure text come from the page and the
    // addresses from Monday, so each is escaped before it goes in.
    const lines = [`Event email: ${kindLabelOf(kind, round, shift)}, "${escapeHtml(oneLine(subject))}". Sent by ${escapeHtml(sender)} to ${sent} ${sent === 1 ? 'person' : 'people'}.`];
    if (failed.length > 0 || unconfirmed.length > 0) {
      // Addresses come from Monday now, not from the page; in the sandbox they are the replaced one.
      let addresses = new Map<string, string>();
      try {
        const audience = await audienceOnce();
        if (audience === null) throw new Error('audience unknown');
        const roster = await loadRoster(eventId, { attendeeStore: deps.attendeeStore, mondayClient: client, config }, audience);
        const shown = sandboxRecipients(roster.map((e) => ({ registrationId: e.registrationId, email: e.email, firstName: e.firstName, name: e.name })), config);
        addresses = new Map(shown.map((r) => [r.registrationId, r.email]));
      } catch (err) {
        console.error(`eventbrite-sync class emails: could not look up addresses for event "${eventId}": ${errorKind(err)}`);
      }
      const who = (id: string) => escapeHtml(addresses.get(id) || `registration ${id}`);
      for (const f of failed) lines.push(`Failed: ${who(f.registrationId)} (${escapeHtml(oneLine(f.error)) || 'no reason given'})`);
      for (const id of unconfirmed) lines.push(`Unconfirmed: ${who(id)}, check Sent mail`);
    }
    // People added by hand are on no registration, so this update is their only record here.
    const extrasSent = extras.filter((e) => e.status === 'sent').map((e) => escapeHtml(e.email));
    if (extrasSent.length > 0) lines.push(`Also sent to, added by hand: ${extrasSent.join(', ')}`);
    for (const e of extras) if (e.status === 'failed') lines.push(`Failed, added by hand: ${escapeHtml(e.email)} (${escapeHtml(oneLine(e.error)) || 'no reason given'})`);
    await postUpdate(itemId, eventId, lines.join('\n'), client);
  }
}
