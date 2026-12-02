import { describe, it, expect, vi } from 'vitest';
import { consumeChangeQueueBatch, invalidRowReason, processChangeQueueBatch } from './processBatch';
import type { WriteMode, WriteStamp } from '../flags';
import { MEMBER_PORTAL_PII_KEYS, type BatchSkipContext } from '../writeSwitch';
import type { ChangeRequestStore, ChangeRequestRow } from '../db/changeRequests';
import { AmbiguousWriteError, type MondayClient } from '../monday/client';
import type { Config } from '../types';

const row: ChangeRequestRow = {
  id: 42,
  donorItemId: '1001',
  donorName: 'Jane Example',
  field: 'address',
  oldValue: '1 Old St',
  newValue: '2 New Ave',
  status: 'queued',
  createdAt: '2026-08-24T09:00:00.000Z',
};

// Full valid test Config shape, copied from the Task 1 fixture in routes.test.ts — only
// changeRequests matters here.
const config: Config = {
  monday: { apiUrl: 'x', donorsBoardId: 1, donationsBoardId: 2, organizationsBoardId: 3, volunteersBoardId: null, columns: {} as never },
  email: { fromAddress: 'a@example.org', fromName: 'Test', logoUrl: 'https://example.org/email/logo.png' },
  auth: { magicLinkTtlMinutes: 15, letterLinkTtlHours: 168, sessionTtlHours: 24, emailSessionTtlHours: 1, portalBaseUrl: 'https://portal.example.org' },
  rateLimit: { emailCooldownSeconds: 60, emailWindowSeconds: 900, emailMaxAttempts: 5, emailDailyMax: 10, emailDailyMaxPerAddress: 25, codeFailuresPerClientDaily: 10, codeFailuresPerAddressDaily: 50, codeFailuresGlobalHourlyAlert: 50, attemptRetentionHours: 24 },
  taxLetter: {
    orgLegalName: 'SVBC',
    ein: '00-0000000',
    officeAddress: 'addr',
    signatureName: 'Alex',
    signatureTitle: 'ED',
    plainStatement: 'plain',
    benefitStatement: 'benefit',
    benefitTiers: ['Champion'],
    acknowledgedGiftTypes: ['Donation'],
    excludedGiftTypes: [],
    separateGiftTypes: [],
    separateGiftsStatement: 'SEPARATE-STATEMENT',
  },
  changeRequests: {
    boardId: 99,
    columns: { donorLink: 'c1', field: 'c2', oldValue: 'c3', newValue: 'c4', submittedAt: 'c5' },
    dedupeWindowHours: 72,
    retentionDays: 180,
  },
  cardTokens: { retentionDays: 30 },
  volunteerHistory: { completedStatuses: ['Completed'] },
  donations: { countableStatuses: ['Received', 'Received (Historical)'], historyStartISO: null, historyVisibleFromISO: null },
  eventRegistrations: {
    boardId: null,
    columns: { attendeeLink: 'connect_att', eventLink: 'connect_ev', attended: 'check_att' },
    eventDateColumnId: 'ev_date_col',
  },
  funraise: {
    manageRecurringUrl: 'https://example.funraise.org/account',
    renewMembershipUrl: 'https://example.funraise.org/give?campaign=membership',
  },
  getInvolved: { links: [] },
  pledges: {
    boardId: null,
    columns: {
      donorLink: 'REPLACE_WITH_COLUMN_ID',
      pledgedAmount: 'REPLACE_WITH_COLUMN_ID',
      fulfilledAmount: 'REPLACE_WITH_COLUMN_ID',
      status: 'REPLACE_WITH_COLUMN_ID',
      dueDate: 'REPLACE_WITH_COLUMN_ID',
    },
  },
  matchingGifts: { doubleTheDonationPublicKey: null },
  impact: { statementsByYear: {} },
  home: { newMemberDays: 60, renewalWarningDays: 30, taxLetterUntil: '04-15' },
  organizations: {
    portalAccessColumn: 'REPLACE_WITH_COLUMN_ID',
    workEmailColumn: 'REPLACE_WITH_COLUMN_ID',
    addressColumns: ['REPLACE_WITH_COLUMN_ID'],
    acknowledgmentSignedOff: false,
    volunteerFloor: 3,
  },
  letterCron: {
    boardId: null,
    columns: { autoSend: 'checkbox_1', startDate: 'date_2', bodyTemplate: 'long_text_1', bodyTemplatesByLocale: {} },
    settingsItemName: 'Letter emails',
    maxTriggersPerRun: 200,
  },
};

function makeMessage(requestId: number, attempts = 1) {
  return { body: { requestId }, attempts, ack: vi.fn(), retry: vi.fn() };
}

function fakeStore(getResult: ChangeRequestRow | null): ChangeRequestStore {
  return {
    createRequest: vi.fn(),
    hasRecentDuplicate: vi.fn(),
    findRecentByDedupeHash: vi.fn(),
    getRequest: vi.fn().mockResolvedValue(getResult),
    markWritten: vi.fn().mockResolvedValue(undefined),
    hasNewerRequest: vi.fn().mockResolvedValue(false),
    purgeWrittenBefore: vi.fn().mockResolvedValue(0),
  };
}

function fakeMonday(): MondayClient {
  return {
    findChangeRequestItem: vi.fn().mockResolvedValue(null),
    createChangeRequestItem: vi.fn().mockResolvedValue(undefined),
  } as unknown as MondayClient;
}

describe('processChangeQueueBatch', () => {
  it('creates the Monday item, marks written, and acks', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const message = makeMessage(42);

    await processChangeQueueBatch([message], { store, monday, config });

    expect(monday.createChangeRequestItem).toHaveBeenCalledWith(
      expect.objectContaining({
        boardId: config.changeRequests.boardId,
        itemName: 'Address change — Jane Example (#42)',
        donorItemId: '1001',
        fieldLabel: 'Address',
        oldValue: '1 Old St',
        newValue: '2 New Ave',
        // Finding 2: the consumer must stamp the row's original submission time, not the
        // time the consumer happens to process it — otherwise a retry or DLQ replay hours
        // later would report the wrong submittedAt.
        submittedAtISO: row.createdAt,
      })
    );
    expect(store.markWritten).toHaveBeenCalledWith(42, expect.any(String));
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('acks an already-written row without a second Monday write (redelivery idempotency)', async () => {
    const store = fakeStore({ ...row, status: 'written' });
    const monday = fakeMonday();
    const message = makeMessage(42);

    await processChangeQueueBatch([message], { store, monday, config });

    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
  });

  it('looks the item up by its request-id-stamped name before creating it', async () => {
    const monday = fakeMonday();

    await processChangeQueueBatch([makeMessage(42)], { store: fakeStore(row), monday, config });

    expect(monday.findChangeRequestItem).toHaveBeenCalledWith({
      boardId: config.changeRequests.boardId,
      itemName: 'Address change — Jane Example (#42)',
    });
    expect(monday.createChangeRequestItem).toHaveBeenCalledTimes(1);
  });

  // GL#35 follow-up: a create that failed ambiguously (5xx/timeout after Monday committed it) left
  // the row unwritten, and the queue retry created a second item. The retry must adopt the first.
  it('adopts an item an earlier ambiguous create already committed, without creating a duplicate', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    (monday.findChangeRequestItem as ReturnType<typeof vi.fn>).mockResolvedValue('item-777');
    const message = makeMessage(42, 2);

    await processChangeQueueBatch([message], { store, monday, config });

    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).toHaveBeenCalledWith(42, expect.any(String));
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('end to end: an AmbiguousWriteError then a retry leaves exactly one item', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const board: string[] = [];
    (monday.findChangeRequestItem as ReturnType<typeof vi.fn>).mockImplementation(
      async ({ itemName }: { itemName: string }) => (board.includes(itemName) ? 'item-1' : null)
    );
    (monday.createChangeRequestItem as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async ({ itemName }: { itemName: string }) => {
        board.push(itemName); // Monday committed the create...
        throw new AmbiguousWriteError('monday API: HTTP 502: bad gateway'); // ...but the response was lost
      }
    );

    const first = makeMessage(42, 1);
    await processChangeQueueBatch([first], { store, monday, config });
    expect(first.retry).toHaveBeenCalled();
    expect(store.markWritten).not.toHaveBeenCalled();

    const retry = makeMessage(42, 2);
    await processChangeQueueBatch([retry], { store, monday, config });

    expect(monday.createChangeRequestItem).toHaveBeenCalledTimes(1);
    expect(board).toHaveLength(1);
    expect(store.markWritten).toHaveBeenCalledWith(42, expect.any(String));
    expect(retry.ack).toHaveBeenCalled();
  });

  it('retries without creating when the lookup itself fails', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    (monday.findChangeRequestItem as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const message = makeMessage(42);

    await processChangeQueueBatch([message], { store, monday, config });

    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalled();
  });

  it('retries on a Monday failure without marking written', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    (monday.createChangeRequestItem as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const message = makeMessage(42);

    await processChangeQueueBatch([message], { store, monday, config });

    expect(store.markWritten).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
  });

  // Issue GL#31: an immediate retry during a Monday rate-limit window (60s) burns every attempt
  // inside the same window and lands a January backlog in the DLQ. Back off exponentially.
  // The shared write-switch backoff (src/flags.ts): 1, 2, 4 … minutes, capped at an hour, so 100
  // retries cover a multi-day outage.
  it.each([
    [1, 60],
    [2, 120],
    [3, 240],
    [8, 3600],
  ])('backs off exponentially on attempt %i (delaySeconds %i)', async (attempts, delaySeconds) => {
    const monday = fakeMonday();
    (monday.createChangeRequestItem as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 429'));
    const message = makeMessage(42, attempts);

    await processChangeQueueBatch([message], { store: fakeStore(row), monday, config });

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds });
  });

  it('retries when the row is missing (DLQ makes it visible)', async () => {
    const message = makeMessage(999);
    await processChangeQueueBatch([message], { store: fakeStore(null), monday: fakeMonday(), config });
    expect(message.retry).toHaveBeenCalled();
  });

  // A compromised reader could write any D1 row; the writer re-checks what the reader checked.
  it.each([
    ['an unknown field', { field: 'website' as never }],
    ['a donor id that is not a Monday item id', { donorItemId: '1001 OR 1=1' }],
    ['an empty new value', { newValue: '' }],
    ['an untrimmed new value', { newValue: ' 2 New Ave' }],
    ['a new value over the reader limit', { newValue: 'x'.repeat(501) }],
    ['a preference value the form never offers', { field: 'emailOptOut' as const, newValue: 'Subscribed to everything' }],
    ['an oversized donor name', { donorName: 'x'.repeat(256) }],
  ])('writes nothing for a row with %s, and retries it into the DLQ', async (_label, patch) => {
    const monday = fakeMonday();
    const store = fakeStore({ ...row, ...patch });
    const message = makeMessage(42);
    await processChangeQueueBatch([message], { store, monday, config });
    expect(monday.findChangeRequestItem).not.toHaveBeenCalled();
    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).not.toHaveBeenCalled();
    expect(message.ack).not.toHaveBeenCalled();
    expect(message.retry).toHaveBeenCalled();
  });

  it('accepts a canonical preference value', async () => {
    expect(invalidRowReason({ ...row, field: 'doNotMail', newValue: 'Do not mail' })).toBeNull();
  });
});

describe('consumeChangeQueueBatch (write switch)', () => {
  const gate = (mode: WriteMode): BatchSkipContext => ({ worker: 'member-portal', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });

  function stamped(requestId: number, stamp: WriteStamp, attempts = 1) {
    return { body: { requestId, ...stamp }, attempts, ack: vi.fn(), retry: vi.fn() };
  }

  it('under off records the Monday create as a skip line, writes nothing and acks', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const message = makeMessage(42);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await consumeChangeQueueBatch([message], { store, monday, config }, gate('off'));

    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
    expect(message.retry).not.toHaveBeenCalled();
    const skips = log.mock.calls.map((c) => JSON.parse(String(c[0]))).filter((line) => line.writeSwitch === 'skipped');
    expect(skips).toEqual([expect.objectContaining({ sink: 'Monday', operation: 'createChangeRequestItem', deliveryId: 'change-request:42' })]);
    log.mockRestore();
  });

  it('under off with debug logging masks the donor PII in the skip payload', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await consumeChangeQueueBatch([makeMessage(42)], { store: fakeStore(row), monday: fakeMonday(), config }, { ...gate('off'), logLevel: 'debug', piiKeys: MEMBER_PORTAL_PII_KEYS });

    const text = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('createChangeRequestItem');
    expect(text).not.toContain('Jane Example');
    expect(text).not.toContain('1 Old St');
    expect(text).not.toContain('2 New Ave');
    log.mockRestore();
  });

  it.each<WriteMode>(['hold', 'unknown'])('under %s retries at 60 s without reading the row', async (mode) => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const message = makeMessage(42);

    await consumeChangeQueueBatch([message], { store, monday, config }, gate(mode));

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 60 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(store.getRequest).not.toHaveBeenCalled();
    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
  });

  it('writes an unstamped (pre-deploy) message under on', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const message = makeMessage(42);

    await consumeChangeQueueBatch([message], { store, monday, config }, gate('on'));

    expect(monday.createChangeRequestItem).toHaveBeenCalledOnce();
    expect(store.markWritten).toHaveBeenCalledWith(42, expect.any(String));
    expect(message.ack).toHaveBeenCalled();
  });

  it('dry-runs a message stamped dropped even under on', async () => {
    const store = fakeStore(row);
    const monday = fakeMonday();
    const message = stamped(42, { writeStamp: 'dropped' });
    vi.spyOn(console, 'log').mockImplementation(() => {});

    await consumeChangeQueueBatch([message], { store, monday, config }, gate('on'));

    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('employer rows', () => {
  const employer = {
    affiliationsBoardId: 555,
    affiliationColumns: { personLink: 'p', organizationLink: 'o', status: 's', primary: 'x' },
    currentStatusLabel: 'Current',
    personAffiliationsLink: 'pa',
  };
  const employerConfig: Config = { ...config, changeRequests: { ...config.changeRequests, employer } };
  const employerRow: ChangeRequestRow = { ...row, field: 'employer', oldValue: 'Acme', newValue: 'Google' };

  function employerMonday(existingItem: string | null = null): MondayClient {
    return {
      findChangeRequestItem: vi.fn().mockResolvedValue(existingItem),
      createChangeRequestItem: vi.fn().mockResolvedValue(undefined),
      findOrganizationsByNames: vi.fn().mockResolvedValue([{ id: '501', name: 'Google' }]),
      getPersonAffiliations: vi.fn().mockResolvedValue([]),
      createAffiliation: vi.fn().mockResolvedValue(undefined),
      updateAffiliation: vi.fn().mockResolvedValue(undefined),
    } as unknown as MondayClient;
  }

  it('applies the answer, then logs it under the fixed Employer item name', async () => {
    const store = fakeStore(employerRow);
    const monday = employerMonday();
    const message = makeMessage(42);

    await processChangeQueueBatch([message], { store, monday, config: employerConfig });

    expect(monday.createAffiliation).toHaveBeenCalledOnce();
    expect(monday.createChangeRequestItem).toHaveBeenCalledWith(
      expect.objectContaining({ itemName: 'Employer change — Jane Example (#42)', fieldLabel: 'Employer (applied)', oldValue: 'Acme', newValue: 'Google' })
    );
    expect(store.markWritten).toHaveBeenCalledWith(42, expect.any(String));
    expect(message.ack).toHaveBeenCalled();
  });

  it('adopts an existing log item without applying again', async () => {
    const store = fakeStore(employerRow);
    const monday = employerMonday('77');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await processChangeQueueBatch([makeMessage(42)], { store, monday, config: employerConfig });
    log.mockRestore();

    expect(monday.findOrganizationsByNames).not.toHaveBeenCalled();
    expect(monday.createAffiliation).not.toHaveBeenCalled();
    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    expect(store.markWritten).toHaveBeenCalled();
  });

  it('under off records the affiliation and log writes as skips and makes none', async () => {
    const store = fakeStore(employerRow);
    const monday = employerMonday();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const gate: BatchSkipContext = { worker: 'member-portal', environment: 'production', mode: 'off', logLevel: 'normal', piiKeys: [] };

    await consumeChangeQueueBatch([makeMessage(42)], { store, monday, config: employerConfig }, gate);

    expect(monday.findOrganizationsByNames).toHaveBeenCalled();
    expect(monday.createAffiliation).not.toHaveBeenCalled();
    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    const ops = log.mock.calls.map((c) => JSON.parse(String(c[0]))).filter((line) => line.writeSwitch === 'skipped').map((line) => line.operation);
    expect(ops).toEqual(['createAffiliation', 'createChangeRequestItem']);
    log.mockRestore();
  });
});

describe('processChangeQueueBatch — communication preferences (applied, not left for staff)', () => {
  const gate = (mode: WriteMode): BatchSkipContext => ({ worker: 'member-portal', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });
  const prefConfig: Config = {
    ...config,
    monday: { ...config.monday, columns: { donorSmsOptOut: 'sms_col', donorDoNotMail: 'mail_col', donorEmailConsent: 'consent_col' } as never },
  };
  const prefRow = (field: ChangeRequestRow['field'], newValue: string): ChangeRequestRow => ({ ...row, field, oldValue: '', newValue });
  function prefMonday(personal = 'jane@example.org') {
    return {
      findChangeRequestItem: vi.fn().mockResolvedValue(null),
      createChangeRequestItem: vi.fn().mockResolvedValue(undefined),
      setDonorCheckbox: vi.fn().mockResolvedValue(undefined),
      getDonorEmails: vi.fn().mockResolvedValue({ personal, household: 'family@example.org', personalConsent: '', householdConsent: '' }),
    } as unknown as MondayClient & Record<string, ReturnType<typeof vi.fn>>;
  }
  const loggedLabel = (monday: MondayClient) => (monday.createChangeRequestItem as ReturnType<typeof vi.fn>).mock.calls[0]![0].fieldLabel;

  it.each([
    ['smsOptOut', 'Opted out of SMS', 'sms_col', true, 'SMS Opt-Out (applied)'],
    ['smsOptOut', 'Subscribed to SMS', 'sms_col', false, 'SMS Opt-Out (applied)'],
    ['doNotMail', 'Do not mail', 'mail_col', true, 'Do Not Mail (applied)'],
  ] as const)('sets the People checkbox for %s = %s, then logs it as applied', async (field, value, columnId, checked, label) => {
    const monday = prefMonday();
    const store = fakeStore(prefRow(field, value));
    const message = makeMessage(42);
    await processChangeQueueBatch([message], { store, monday, config: prefConfig });
    expect(monday.setDonorCheckbox).toHaveBeenCalledWith({ itemId: '1001', columnId, checked });
    expect(loggedLabel(monday)).toBe(label);
    expect(store.markWritten).toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
  });

  it("sends an email preference to mailchimp-sync for the Personal Email only, logging Mailchimp's result", async () => {
    const monday = prefMonday();
    const emailPreferences = { setEmailPreference: vi.fn().mockResolvedValue('unsubscribed') };
    await processChangeQueueBatch([makeMessage(42)], { store: fakeStore(prefRow('emailOptOut', 'Opted out of email')), monday, config: prefConfig, emailPreferences });
    expect(emailPreferences.setEmailPreference).toHaveBeenCalledWith('jane@example.org', true, '42');
    expect(loggedLabel(monday)).toBe('Email Opt-Out (Mailchimp: unsubscribed)');
    expect(monday.setDonorCheckbox).not.toHaveBeenCalled();
  });

  it('logs an email preference with no Personal Email without calling Mailchimp', async () => {
    const monday = prefMonday('');
    const emailPreferences = { setEmailPreference: vi.fn() };
    await processChangeQueueBatch([makeMessage(42)], { store: fakeStore(prefRow('emailOptOut', 'Subscribed to email')), monday, config: prefConfig, emailPreferences });
    expect(emailPreferences.setEmailPreference).not.toHaveBeenCalled();
    expect(loggedLabel(monday)).toBe('Email Opt-Out (no Personal Email)');
  });

  it('logs a request a newer one supersedes without applying it', async () => {
    const monday = prefMonday();
    const store = fakeStore(prefRow('smsOptOut', 'Opted out of SMS'));
    (store.hasNewerRequest as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    await processChangeQueueBatch([makeMessage(42)], { store, monday, config: prefConfig });
    expect(monday.setDonorCheckbox).not.toHaveBeenCalled();
    expect(loggedLabel(monday)).toBe('SMS Opt-Out (superseded)');
  });

  it('retries (not acks) when mailchimp-sync throws, e.g. its writes are on hold', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const monday = prefMonday();
    const message = makeMessage(42);
    const emailPreferences = { setEmailPreference: vi.fn().mockRejectedValue(new Error('mailchimp-sync writes are hold; retry later')) };
    await processChangeQueueBatch([message], { store: fakeStore(prefRow('emailOptOut', 'Opted out of email')), monday, config: prefConfig, emailPreferences });
    expect(message.retry).toHaveBeenCalled();
    expect(monday.createChangeRequestItem).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it('writes nothing under the write switch off: no checkbox, no Mailchimp call', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const monday = prefMonday();
    const emailPreferences = { setEmailPreference: vi.fn() };
    await consumeChangeQueueBatch([makeMessage(42)], { store: fakeStore(prefRow('emailOptOut', 'Opted out of email')), monday, config: prefConfig, emailPreferences }, gate('off'));
    await consumeChangeQueueBatch([makeMessage(42)], { store: fakeStore(prefRow('smsOptOut', 'Opted out of SMS')), monday, config: prefConfig }, gate('off'));
    expect(emailPreferences.setEmailPreference).not.toHaveBeenCalled();
    expect(monday.setDonorCheckbox).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
