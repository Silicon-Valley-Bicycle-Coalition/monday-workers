import { describe, it, expect } from 'vitest';
import production from './svbc.json';
import sandbox from './sandbox.json';
import { binding, bindingsOfType, configFor, crons, queueConsumers, queueProducers, textBindings } from '../test/cloudflareConfig';
import { validateConfig, volunteerBoardMode, PLACEHOLDER_COLUMN_ID } from '../src/config';
import { queueBaseName } from '../src/environment';
import { isDeadLetterBatch } from '../src/index';
import { validateAttendeeDelivery } from '../src/webhook/validateAttendee';
import type { EventbriteSyncConfig } from '../src/types';

// Keeps the sandbox and production deployments apart at the repo level: sandbox.json is the
// real CRM Sandbox config; svbc.json is production and may hold no sandbox id; and
// cloudflare.config.ts's sandbox mode shares no resource with production. See the design doc
// docs/superpowers/specs/2026-09-18-sandbox-environment-design.md §5.

type Json = Record<string, unknown>;
const get = (obj: unknown, path: string): unknown => path.split('.').reduce<unknown>((o, key) => (o as Json | undefined)?.[key], obj);

const prodConfig = configFor('production');
const sandboxConfig = configFor('sandbox');

const BOARD_KEYS = ['donations:live', 'people-live', 'events', 'event-registrations'];
const PLEDGE_COLUMN_KEYS = [
  'attendeeIdColumn', 'yearColumn', 'statusColumn', 'dateColumn', 'emailColumn', 'detailsColumn', 'zipColumn', 'countyColumn',
  'daysPledgedColumn', 'riderTypeColumn', 'heardAboutColumn', 'whoAskedColumn', 'consentColumn', 'otherAnswersColumn',
].map((key) => `pledge.columns.${key}`);
const COLUMN_KEYS = [
  'eventbriteSync.amountColumn',
  'eventbriteSync.statusColumn',
  'eventbriteSync.dateColumn',
  'eventbriteSync.thankYouSentColumn',
  'eventbriteSync.giftTypeColumn',
  'eventbriteSync.fiscalYearColumn',
  'eventbriteSync.donorEmailColumn',
  'eventbriteSync.donorFirstNameColumn',
  'eventbriteSync.donorLastNameColumn',
  'eventbriteSync.donorLinkColumn',
  'attendeeSync.events.eventbriteIdColumn',
  'attendeeSync.events.dateColumn',
  'attendeeSync.events.endColumn',
  'attendeeSync.events.venueColumn',
  'attendeeSync.events.addressColumn',
  'attendeeSync.events.cityColumn',
  'attendeeSync.events.programColumn',
  'attendeeSync.events.eventStatusColumn',
  'attendeeSync.events.sourceColumn',
  'attendeeSync.events.urlColumn',
  'attendeeSync.events.sendLinkColumn',
  'attendeeSync.events.grantColumn',
  'attendeeSync.registrations.attendeeIdColumn',
  'attendeeSync.registrations.attendeeNameColumn',
  'attendeeSync.registrations.attendeeEmailColumn',
  'attendeeSync.registrations.attendeePhoneColumn',
  'attendeeSync.registrations.firstNameColumn',
  'attendeeSync.registrations.attendanceColumn',
  'attendeeSync.registrations.sourceColumn',
  'attendeeSync.registrations.roleColumn',
  'attendeeSync.registrations.eventLinkColumn',
  'attendeeSync.registrations.attendeeLinkColumn',
  'attendeeSync.registrations.classDateColumn',
  'attendeeSync.registrations.classDayColumn',
  'attendeeSync.registrations.classLocationColumn',
  'attendeeSync.registrations.homeZipColumn',
  'attendeeSync.registrations.homeCountyColumn',
  'attendeeSync.registrations.heardAboutColumn',
  'attendeeSync.registrations.registrantsLinkColumn',
  'attendeeSync.peopleEmailColumn',
  ...PLEDGE_COLUMN_KEYS,
];

describe('config split: board and column ids', () => {
  it.each(BOARD_KEYS)('monday.boards.%s is a real sandbox id and null in production', (key) => {
    const sb = (sandbox.monday.boards as Record<string, unknown>)[key];
    const prod = (production.monday.boards as Record<string, unknown>)[key];
    expect(typeof sb).toBe('number');
    expect(sb).toBeGreaterThan(0);
    expect(prod === null || prod !== sb).toBe(true);
  });

  it.each(COLUMN_KEYS)('%s: a real sandbox id never appears in production', (path) => {
    const sb = get(sandbox, path);
    const prod = get(production, path);
    // A placeholder is "not created yet" (sendLinkColumn until the column exists); only a real id is checked.
    if (sb === null || sb === PLACEHOLDER_COLUMN_ID) return;
    expect(prod === PLACEHOLDER_COLUMN_ID || prod === null || prod !== sb).toBe(true);
  });

  // The idempotency key. salesforce-import creates the column on production Donations at the load
  // (GL#44, README "Prerequisite column"), so the cutover fills production's id while the sandbox
  // config may still hold the placeholder: either side may be the placeholder, but a real sandbox
  // id must never reach production.
  it('orderIdColumn: a real sandbox id never appears in production', () => {
    const sb = sandbox.eventbriteSync.orderIdColumn;
    const prod = production.eventbriteSync.orderIdColumn;
    expect(sb === PLACEHOLDER_COLUMN_ID || prod !== sb).toBe(true);
  });

  // The order path is live in production (2026-11-02): every Donations/People key is filled from
  // the production boards.
  it('production fills the order path: both boards and every eventbriteSync column', () => {
    expect(production.monday.boards['donations:live']).toBe(18437909794);
    expect(production.monday.boards['people-live']).toBe(18437909781);
    for (const [key, value] of Object.entries(production.eventbriteSync)) {
      if (key.endsWith('Column')) expect(value, key).toMatch(/^[a-z_]+_mm[0-9a-z]+$/);
    }
  });

  it('pledges: a real sandbox board never appears in production, and both zip lists agree', () => {
    const sb = get(sandbox, 'monday.boards.pledge-to-ride');
    const prod = (production.monday.boards as Record<string, unknown>)['pledge-to-ride'];
    if (typeof sb === 'number') expect(prod).not.toBe(sb);
    const prodZips = get(production, 'pledge.zipCounty');
    if (prodZips !== undefined) expect(prodZips).toEqual(get(sandbox, 'pledge.zipCounty'));
  });

  it('both configs work out the same counties', () => {
    expect(production.attendeeSync.zipCounty).toEqual(sandbox.attendeeSync.zipCounty);
  });

  it('both configs read the same Heard About It question and choices', () => {
    expect(production.attendeeSync.heardAbout).toEqual(sandbox.attendeeSync.heardAbout);
  });

  it('both shipped configs validate', () => {
    expect(() => validateConfig(sandbox)).not.toThrow();
    expect(() => validateConfig(production)).not.toThrow();
  });

  it('the sandbox writes volunteers to the Volunteers board; production is never half-configured', () => {
    expect(volunteerBoardMode(validateConfig(sandbox))).toBe('ready');
    expect(['legacy', 'ready']).toContain(volunteerBoardMode(validateConfig(production)));
  });

  it('production fills the attendee feed: both boards and every attendeeSync column', () => {
    expect(production.monday.boards['events']).toBe(18437909790);
    expect(production.monday.boards['event-registrations']).toBe(18437909792);
    // Home Zip, Home County and Grant are columns staff create after this ships; each stays the placeholder until then.
    for (const path of COLUMN_KEYS.filter((k) => k.startsWith('attendeeSync.') && !/(homeZip|homeCounty|heardAbout|grant)Column$/.test(k))) {
      expect(get(production, path), path).toMatch(/^[a-z_]+_mm[0-9a-z]+$/);
    }
  });

  it('production and sandbox share no Home Zip column id once both are set', () => {
    const sb = get(sandbox, 'attendeeSync.registrations.homeZipColumn');
    const prod = get(production, 'attendeeSync.registrations.homeZipColumn');
    expect(sb === PLACEHOLDER_COLUMN_ID || prod === PLACEHOLDER_COLUMN_ID || sb !== prod).toBe(true);
  });

  it('production and sandbox share no tracker board once both are set', () => {
    const sb = get(sandbox, 'attendeeSync.tracker.boardId');
    const prod = get(production, 'attendeeSync.tracker.boardId');
    if (sb !== undefined && prod !== undefined) expect(sb).not.toBe(prod);
  });

  it('production and sandbox share no question list once both are set', () => {
    const sb = get(sandbox, 'attendeeSync.questionList.boardId');
    const prod = get(production, 'attendeeSync.questionList.boardId');
    if (sb !== undefined && prod !== undefined) expect(sb).not.toBe(prod);
  });

  it('class emails: production never redirects to the sandbox inbox; sandbox always does', () => {
    expect(production.attendeeSync.classEmails.sandboxRecipient).toBeNull();
    expect(sandbox.attendeeSync.classEmails.sandboxRecipient).toBe('sandbox@bikesiliconvalley.org');
  });

  it('class emails: sandbox and production send pages differ when both are set', () => {
    const sb = sandbox.attendeeSync.classEmails.pageUrl;
    const prod = production.attendeeSync.classEmails.pageUrl;
    if (sb !== null && prod !== null) expect(sb).not.toBe(prod);
  });

  it('sandbox.json targets the CRM Sandbox (sandbox v3) Donations and People boards — the same ones funraise-sync writes', () => {
    expect(sandbox.monday.boards['donations:live']).toBe(18437342657);
    expect(sandbox.monday.boards['people-live']).toBe(18437342592);
  });

  it('sandbox.json targets the Events and Event Registrations (sandbox v3) boards; production never shares them', () => {
    expect(sandbox.monday.boards['events']).toBe(18437342639);
    expect(sandbox.monday.boards['event-registrations']).toBe(18437342649);
    expect(production.monday.boards['events']).not.toBe(18437342639);
    expect(production.monday.boards['event-registrations']).not.toBe(18437342649);
  });

  it('sandbox.json maps the People email column', () => {
    expect(sandbox.attendeeSync.peopleEmailColumn).toBe('email_mm8h4kkb');
  });

  it('both configs subscribe the three order actions and map placed/refunded to the labels funraise-sync writes', () => {
    for (const cfg of [sandbox, production]) {
      expect(cfg.eventbrite.actions).toEqual(['order.placed', 'order.updated', 'order.refunded']);
      expect(cfg.eventbriteSync.statusLabelMap).toEqual({ placed: 'Received', refunded: 'Refunded' });
      expect(cfg.eventbriteSync.giftTypeValue).toBe('Event Ticket');
      expect(cfg.eventbrite.apiUrl).toBe('https://www.eventbriteapi.com/v3');
    }
  });

  it('no sandbox column id string-appears anywhere in production', () => {
    const ids = new Set<string>();
    const collect = (value: unknown): void => {
      if (typeof value === 'string' && /^[a-z_]+_mm[0-9a-z]+$/.test(value)) ids.add(value);
      else if (value !== null && typeof value === 'object') Object.values(value as Record<string, unknown>).forEach(collect);
    };
    collect(sandbox.eventbriteSync);
    collect(sandbox.attendeeSync);
    expect(ids.size).toBeGreaterThan(25);
    const productionText = JSON.stringify(production);
    for (const id of ids) {
      expect(productionText, id).not.toContain(`"${id}"`);
    }
  });
});

describe('cloudflare.config.ts sandbox mode', () => {
  it('sets only the ENVIRONMENT text binding, and never in production', () => {
    expect(textBindings(sandboxConfig)).toEqual({ ENVIRONMENT: 'sandbox' });
    expect(binding(prodConfig, 'ENVIRONMENT')).toBeUndefined();
  });

  it('uses sandbox-suffixed queue names that map back to the production queues', () => {
    const prodProducers = queueProducers(prodConfig).map((p) => p.queue);
    const sbProducers = queueProducers(sandboxConfig);
    expect(sbProducers.length).toBeGreaterThan(0);
    for (const producer of sbProducers) {
      expect(producer.queue.endsWith('-sandbox')).toBe(true);
      expect(prodProducers).toContain(queueBaseName(producer.queue));
    }
    const writers = queueConsumers(sandboxConfig).filter((c) => c.deadLetterQueue !== undefined);
    expect(writers.length).toBeGreaterThan(0);
    for (const consumer of writers) {
      expect(consumer.name.endsWith('-sandbox')).toBe(true);
      expect(consumer.deadLetterQueue).toBe(`${consumer.name}-dlq`);
    }
  });

  it('routes each dead-letter queue to the dead-letter consumer, in both modes', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      const writer = consumers.find((c) => c.deadLetterQueue !== undefined)!;
      const dlq = consumers.find((c) => c.deadLetterQueue === undefined)!;
      expect(dlq.name).toBe(writer.deadLetterQueue);
      expect(isDeadLetterBatch(dlq.name)).toBe(true);
      expect(isDeadLetterBatch(writer.name)).toBe(false);
    }
  });

  it('binds FLAGS to a different KV namespace than production', () => {
    const flagsId = (config: typeof prodConfig) => binding(config, 'FLAGS')?.id;
    expect(flagsId(prodConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).toBeTruthy();
    expect(flagsId(sandboxConfig)).not.toBe(flagsId(prodConfig));
  });

  it('gives the write consumer about four days of retries (maxRetries 100) in both modes; the DLQ consumer is unchanged', () => {
    for (const config of [prodConfig, sandboxConfig]) {
      const consumers = queueConsumers(config);
      expect(consumers.find((c) => c.deadLetterQueue !== undefined)!.maxRetries).toBe(100);
      expect(consumers.find((c) => c.deadLetterQueue === undefined)!.maxRetries).toBe(2);
    }
  });

  it('has its own D1 database, never production’s', () => {
    const [, prodDb] = bindingsOfType(prodConfig, 'd1')[0]!;
    const [, sbDb] = bindingsOfType(sandboxConfig, 'd1')[0]!;
    expect(sbDb.name).toBe('svbc-eventbrite-sync-sandbox');
    expect(sbDb.name).not.toBe(prodDb.name);
    expect(sbDb.id).not.toBe(prodDb.id);
  });

  it('has its own rate-limit namespace', () => {
    const [, prod] = bindingsOfType(prodConfig, 'rate-limit')[0]!;
    const [, sb] = bindingsOfType(sandboxConfig, 'rate-limit')[0]!;
    expect(sb.namespace).not.toBe(prod.namespace);
  });

  it('runs the follow-up sweep hourly in production and no cron schedule in the sandbox', () => {
    expect(crons(prodConfig)).toEqual(['0 * * * *']);
    expect(crons(sandboxConfig)).toEqual([]); // sandbox crons are disabled to save cost
  });

  it("binds EMPLOYER_ANSWERS to each mode's own impact-attribution", () => {
    expect(binding(sandboxConfig, 'EMPLOYER_ANSWERS')).toEqual({ type: 'worker', worker: 'svbc-impact-attribution-sandbox', exportName: 'EmployerAnswers' });
    expect(binding(prodConfig, 'EMPLOYER_ANSWERS')).toEqual({ type: 'worker', worker: 'svbc-impact-attribution', exportName: 'EmployerAnswers' });
  });

  it('turns newsletterOptIn on in production only, with the wording added to the live order forms on 2026-11-30', () => {
    expect(production.newsletterOptIn).toEqual({
      enabled: true,
      questions: ['SVBC email newsletter'],
      yesAnswers: ["Yes, send me SVBC's monthly newsletter and occasional action alerts"],
    });
  });

  // The sandbox's attendee webhook is organization-wide (no event filter), so it sees every real
  // registrant. Enabled here, a real person who ticked the box would get a second confirm email,
  // from the "SVBC Sandbox" audience: outbound data from the sandbox, which the split forbids.
  it('keeps newsletterOptIn off in the sandbox, which receives real registrants', () => {
    expect(sandbox.newsletterOptIn).toEqual({ enabled: false, questions: [], yesAnswers: [] });
  });

  it('turns employerAnswers on in both configs (#127, after the pre-enable checklist passed in each)', () => {
    expect(production.employerAnswers).toEqual({ enabled: true });
    expect(sandbox.employerAnswers).toEqual({ enabled: true });
  });

  it('names the sandbox Worker svbc-eventbrite-sync-sandbox', () => {
    expect(sandboxConfig.worker.name).toBe('svbc-eventbrite-sync-sandbox');
    expect(prodConfig.worker.name).toBe('svbc-eventbrite-sync');
  });

  it('throws on a mode it does not know, rather than deploying production', () => {
    expect(() => configFor('sandox')).toThrow(/no mode "sandox"/);
  });
});

describe('check-in deliveries', () => {
  // Eventbrite stores attendee.checked_in/out as these on the webhook, and the route ignores an
  // action the config doesn't list, which would leave a checked-in attendee as Registered.
  it.each([['production', production], ['sandbox', sandbox]])('%s accepts the names Eventbrite stores', (_name, config) => {
    for (const action of ['barcode.checked_in', 'barcode.un_checked_in']) {
      const verdict = validateAttendeeDelivery(
        { api_url: 'https://www.eventbriteapi.com/v3/events/1001/attendees/2002/', config: { action } },
        config as unknown as EventbriteSyncConfig,
      );
      expect(verdict).toEqual({ kind: 'process', delivery: { kind: 'attendee', eventId: '1001', attendeeId: '2002', action } });
    }
  });
});
