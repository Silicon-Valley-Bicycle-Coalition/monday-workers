import { describe, it, expect, vi } from 'vitest';
import { runLetterCron } from './runLetterCron';
import type { LetterSendStore } from '../db/letterSends';
import type { OrgStatementSendStore } from '../db/orgStatementSends';
import type { MondayClient } from '../monday/client';
import type { Config } from '../types';
import type { WriteMode } from '../flags';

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
    boardId: 456,
    columns: { autoSend: 'checkbox_1', startDate: 'date_2', bodyTemplate: 'long_text_1', bodyTemplatesByLocale: {} },
    settingsItemName: 'Letter emails',
    maxTriggersPerRun: 200,
  },
};

// 2027-01-15 → the cron targets letters for 2026.
const now = () => new Date('2027-01-15T10:00:00.000Z');

function fakeMonday(overrides: Partial<Record<keyof MondayClient, unknown>> = {}): MondayClient {
  return {
    getLetterSettings: vi.fn().mockResolvedValue({ autoSend: true, startDate: '2027-01-10', bodyTemplate: '' }),
    listYearActivity: vi.fn().mockResolvedValue({ personIds: ['d1', 'd2'], organizationIds: ['o1'] }),
    getMemberPortalData: vi.fn().mockImplementation(async (id: string) => ({
      id,
      name: `Donor ${id}`,
      membershipStatus: 'Active',
      membershipTier: 'Champion',
      totalDonated: '$50.00',
      donations: [{ date: '2026-03-01', amount: '$50.00', description: 'Donation' }],
      membershipExpiry: '',
    })),
    ...overrides,
  } as unknown as MondayClient;
}

function fakeStore(existingForYear: Set<string> = new Set()): LetterSendStore {
  let nextId = 1;
  return {
    findByDonorYear: vi.fn().mockResolvedValue(null),
    createQueued: vi.fn().mockImplementation(async () => nextId++),
    getById: vi.fn(),
    markSent: vi.fn(),
    markSkipped: vi.fn(),
    requeue: vi.fn(),
    listDonorItemIdsForYear: vi.fn().mockResolvedValue(existingForYear),
    claimForSending: vi.fn().mockResolvedValue(true),
    releaseClaim: vi.fn().mockResolvedValue(undefined),
  };
}

function fakeOrgStore(existingKeys: Set<string> = new Set()): OrgStatementSendStore {
  let nextId = 101;
  return {
    listKeysForYear: vi.fn().mockResolvedValue(existingKeys),
    createQueued: vi.fn().mockImplementation(async () => nextId++),
    findByKey: vi.fn().mockResolvedValue(null),
    getById: vi.fn(),
    claimForSending: vi.fn(),
    releaseClaim: vi.fn(),
    markSent: vi.fn(),
    markSkipped: vi.fn(),
    requeue: vi.fn(),
  };
}

function fakeQueue() {
  return { send: vi.fn().mockResolvedValue(undefined) };
}

describe('runLetterCron', () => {
  it('skips without touching Monday while letterCron is unconfigured', async () => {
    const monday = fakeMonday();
    const unconfigured: Config = { ...config, letterCron: { ...config.letterCron, boardId: null } };

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: unconfigured, now, mode: 'on' });

    expect(result).toEqual({ kind: 'skipped', reason: 'unconfigured' });
    expect(monday.getLetterSettings).not.toHaveBeenCalled();
  });

  it('skips while the taxLetter language is not signed off', async () => {
    const monday = fakeMonday();
    const unsigned: Config = { ...config, taxLetter: { ...config.taxLetter, ein: 'REPLACE_AFTER_SIGNOFF' } };

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: unsigned, now, mode: 'on' });

    expect(result).toEqual({ kind: 'skipped', reason: 'letters-not-signed-off' });
    expect(monday.getLetterSettings).not.toHaveBeenCalled();
  });

  it('skips when the settings board has no settings item', async () => {
    const monday = fakeMonday({ getLetterSettings: vi.fn().mockResolvedValue(null) });
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'no-settings' });
    expect(monday.listYearActivity).not.toHaveBeenCalled();
  });

  it('skips while the Auto-send checkbox is unchecked', async () => {
    const monday = fakeMonday({
      getLetterSettings: vi.fn().mockResolvedValue({ autoSend: false, startDate: '2027-01-10', bodyTemplate: '' }),
    });
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'auto-send-off' });
    expect(monday.listYearActivity).not.toHaveBeenCalled();
  });

  it('skips while the start date is unset', async () => {
    const monday = fakeMonday({
      getLetterSettings: vi.fn().mockResolvedValue({ autoSend: true, startDate: '', bodyTemplate: '' }),
    });
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'before-start-date' });
  });

  it('skips while today is before the start date', async () => {
    const monday = fakeMonday({
      getLetterSettings: vi.fn().mockResolvedValue({ autoSend: true, startDate: '2027-02-01', bodyTemplate: '' }),
    });
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'before-start-date' });
  });

  it('compares the start date with the Los Angeles date, not the UTC date', async () => {
    const settings = { autoSend: true, startDate: '2027-01-15', bodyTemplate: '' };
    // 01:00 UTC on 15 January is still 14 January in San José.
    const early = await runLetterCron({ monday: fakeMonday({ getLetterSettings: vi.fn().mockResolvedValue(settings) }), letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now: () => new Date('2027-01-15T01:00:00Z'), mode: 'on' });
    expect(early).toEqual({ kind: 'skipped', reason: 'before-start-date' });

    const monday = fakeMonday({ getLetterSettings: vi.fn().mockResolvedValue(settings) });
    await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now: () => new Date('2027-01-15T09:00:00Z'), mode: 'on' });
    expect(monday.listYearActivity).toHaveBeenCalledWith(2026, config.taxLetter);
  });

  it('skips the sweep entirely when the target year ends before donations.historyStartISO', async () => {
    // January 2026 with a 2026-01-01 floor: the target year is 2025, which the floor excludes
    // wholesale, so no 2025 letters go out and Monday is never swept.
    const monday = fakeMonday();
    const floored = { ...config, donations: { ...config.donations, historyStartISO: '2026-01-01' } };
    const jan2026 = () => new Date('2026-01-15T10:00:00.000Z');

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: floored, now: jan2026, mode: 'on' });

    expect(result).toEqual({ kind: 'skipped', reason: 'year-before-history-floor' });
    expect(monday.listYearActivity).not.toHaveBeenCalled();
  });

  it('still sweeps when the target year straddles a mid-year floor (the sweep applies the floor per gift)', async () => {
    const monday = fakeMonday();
    const floored = { ...config, donations: { ...config.donations, historyStartISO: '2026-06-01' } };

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: floored, now, mode: 'on' });

    expect(monday.listYearActivity).toHaveBeenCalledWith(2026, expect.objectContaining({ acknowledgedGiftTypes: ['Donation'] }));
    expect(result).toMatchObject({ kind: 'ran', year: 2026 });
  });

  it('runs on the start date itself and queues a letter for every prior-year donor', async () => {
    const monday = fakeMonday({
      getLetterSettings: vi.fn().mockResolvedValue({ autoSend: true, startDate: '2027-01-15', bodyTemplate: '' }),
    });
    const store = fakeStore();
    const queue = fakeQueue();

    const result = await runLetterCron({ monday, letterStore: store, orgStore: fakeOrgStore(), queue, config, now, mode: 'on' });

    expect(monday.listYearActivity).toHaveBeenCalledWith(2026, expect.objectContaining({ acknowledgedGiftTypes: ['Donation'] }));
    expect(result).toEqual({ kind: 'ran', year: 2026, eligible: 2, alreadyHandled: 0, triggered: 2, failed: 0, deferred: 0 });
    expect(queue.send).toHaveBeenCalledTimes(2);
  });

  it('spends no Monday calls on donors that already have a letter_sends row for the year', async () => {
    const monday = fakeMonday();
    const store = fakeStore(new Set(['d1']));
    const queue = fakeQueue();

    const result = await runLetterCron({ monday, letterStore: store, orgStore: fakeOrgStore(), queue, config, now, mode: 'on' });

    expect(result).toEqual({ kind: 'ran', year: 2026, eligible: 2, alreadyHandled: 1, triggered: 1, failed: 0, deferred: 0 });
    expect(monday.getMemberPortalData).toHaveBeenCalledTimes(1);
    expect(monday.getMemberPortalData).toHaveBeenCalledWith('d2');
  });

  it('defers donors beyond maxTriggersPerRun to the next daily run', async () => {
    const monday = fakeMonday({
      listYearActivity: vi.fn().mockResolvedValue({ personIds: ['d1', 'd2', 'd3'], organizationIds: [] }),
    });
    const capped: Config = { ...config, letterCron: { ...config.letterCron, maxTriggersPerRun: 2 } };
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: capped, now, mode: 'on' });

    expect(result).toEqual({ kind: 'ran', year: 2026, eligible: 3, alreadyHandled: 0, triggered: 2, failed: 0, deferred: 1 });
    expect(monday.getMemberPortalData).toHaveBeenCalledTimes(2);
  });

  it('logs and continues past a donor whose trigger throws', async () => {
    const monday = fakeMonday();
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === 'd1') throw new Error('monday: HTTP 500');
      return {
        id,
        name: `Donor ${id}`,
        membershipStatus: 'Active',
        membershipTier: 'Champion',
        totalDonated: '$50.00',
        donations: [{ date: '2026-03-01', amount: '$50.00', description: 'Donation' }],
        membershipExpiry: '',
      };
    });
    const queue = fakeQueue();

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue, config, now, mode: 'on' });

    expect(result).toEqual({ kind: 'ran', year: 2026, eligible: 2, alreadyHandled: 0, triggered: 1, failed: 1, deferred: 0 });
    expect(queue.send).toHaveBeenCalledTimes(1);
  });

  it('skips while monday.donationsBoardId is unset, even with letterCron filled in', async () => {
    const monday = fakeMonday();
    const noBoard: Config = { ...config, monday: { ...config.monday, donationsBoardId: null } };

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: noBoard, now, mode: 'on' });

    expect(result).toEqual({ kind: 'skipped', reason: 'unconfigured' });
    expect(monday.getLetterSettings).not.toHaveBeenCalled();
  });

  it('returns an error result instead of throwing when the settings read fails', async () => {
    const monday = fakeMonday({ getLetterSettings: vi.fn().mockRejectedValue(new Error('monday: HTTP 500')) });

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });

    expect(result).toEqual({ kind: 'error', message: 'monday: HTTP 500' });
  });

  it('surfaces a missing settings item as an error result, never an arbitrary-item read', async () => {
    // getLetterSettings throws (rather than falling back to the board's first item) when no item
    // matches the configured name — the cron must report that loudly, not swallow it.
    const monday = fakeMonday({
      getLetterSettings: vi
        .fn()
        .mockRejectedValue(new Error('monday: Letter Settings board 456 has no item named "Letter emails"')),
    });

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });

    expect(result.kind).toBe('error');
    expect(result).toMatchObject({ message: expect.stringContaining('no item named "Letter emails"') });
    expect(monday.getLetterSettings).toHaveBeenCalledWith(
      expect.objectContaining({ settingsItemName: 'Letter emails' })
    );
  });

  it('returns an error result instead of throwing when the donations sweep fails', async () => {
    const monday = fakeMonday({
      listYearActivity: vi.fn().mockRejectedValue(new Error('monday: HTTP 429')),
    });

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config, now, mode: 'on' });

    expect(result).toEqual({ kind: 'error', message: 'monday: HTTP 429' });
  });

  it('counts a donor whose gifts vanished since the sweep as triggered work, not a failure', async () => {
    // listLetterYears sees no completed prior year → triggerLetterSend returns 'no-eligible-year'.
    const monday = fakeMonday({
      listYearActivity: vi.fn().mockResolvedValue({ personIds: ['d1'], organizationIds: [] }),
    });
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'd1',
      name: 'Donor d1',
      membershipStatus: 'Active',
      membershipTier: 'Champion',
      totalDonated: '$0.00',
      donations: [],
      membershipExpiry: '',
    });
    const queue = fakeQueue();

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue, config, now, mode: 'on' });

    expect(result).toEqual({ kind: 'ran', year: 2026, eligible: 1, alreadyHandled: 0, triggered: 0, failed: 0, deferred: 0 });
    expect(queue.send).not.toHaveBeenCalled();
  });
});

describe('runLetterCron (write switch)', () => {
  // The cron only enqueues, so a dry run would show nothing a skip line doesn't: under every mode
  // but `on` it does not run at all, and creates no letter_sends row that would later block the
  // donor (the cron excludes any donor with a row).
  it.each<WriteMode>(['off', 'hold', 'unknown'])('under %s does not run: no Monday reads, no rows, no messages', async (mode) => {
    const monday = fakeMonday();
    const letterStore = fakeStore();
    const queue = fakeQueue();

    const result = await runLetterCron({ monday, letterStore, orgStore: fakeOrgStore(), queue, config, now, mode });

    expect(result).toEqual({ kind: 'skipped', reason: 'write-switch' });
    expect(monday.getLetterSettings).not.toHaveBeenCalled();
    expect(monday.getMemberPortalData).not.toHaveBeenCalled();
    expect(letterStore.createQueued).not.toHaveBeenCalled();
    expect(queue.send).not.toHaveBeenCalled();
  });

  it('under on runs and enqueues unstamped messages', async () => {
    const queue = fakeQueue();
    const result = await runLetterCron({ monday: fakeMonday(), letterStore: fakeStore(), orgStore: fakeOrgStore(), queue, config, now, mode: 'on' });
    expect(result).toMatchObject({ kind: 'ran', triggered: 2 });
    expect(queue.send).toHaveBeenCalledWith({ sendId: 1 });
  });
});

describe('runLetterCron (organization pass)', () => {
  // orgAccessEnabled: a real Portal access column, an employer config and an Organizations board.
  const orgConfig: Config = {
    ...config,
    organizations: { ...config.organizations, portalAccessColumn: 'portal_col' },
    changeRequests: {
      ...config.changeRequests,
      employer: {
        affiliationsBoardId: 555,
        affiliationColumns: { personLink: 'aff_person', organizationLink: 'aff_org', status: 'aff_status', primary: 'aff_primary' },
        currentStatusLabel: 'Current',
        personAffiliationsLink: 'people_aff',
      },
    } as Config['changeRequests'],
  };
  const reps = [
    { id: 'a1', personItemId: 'p1', organizationId: 'o1', statusLabel: 'Current', portalAccess: true, workEmail: '' },
    { id: 'a2', personItemId: 'p2', organizationId: 'o1', statusLabel: 'Current', portalAccess: true, workEmail: 'rep@acme.org' },
  ];
  const orgMonday = (overrides: Partial<Record<keyof MondayClient, unknown>> = {}) =>
    fakeMonday({ getOrganizationAffiliations: vi.fn().mockResolvedValue(reps), ...overrides });

  it('queues one org message per rep after the person pass', async () => {
    const queue = fakeQueue();
    const orgStore = fakeOrgStore();

    const result = await runLetterCron({ monday: orgMonday(), letterStore: fakeStore(), orgStore, queue, config: orgConfig, now, mode: 'on' });

    expect(result).toEqual({
      kind: 'ran', year: 2026, eligible: 2, alreadyHandled: 0, triggered: 2, failed: 0, deferred: 0,
      orgs: { eligibleReps: 2, alreadyHandled: 0, triggered: 2, failed: 0, deferred: 0 },
    });
    expect(orgStore.createQueued).toHaveBeenCalledWith(expect.objectContaining({ orgItemId: 'o1', affiliationItemId: 'a1', year: 2026 }));
    expect(queue.send).toHaveBeenCalledWith({ sendId: 101, kind: 'org' });
    expect(queue.send).toHaveBeenCalledWith({ sendId: 102, kind: 'org' });
  });

  it('runs the org pass while the tax letter is not signed off, skipping only the person pass', async () => {
    const monday = orgMonday();
    const letterStore = fakeStore();
    const queue = fakeQueue();
    const unsigned: Config = { ...orgConfig, taxLetter: { ...orgConfig.taxLetter, ein: 'REPLACE_AFTER_SIGNOFF' } };

    const result = await runLetterCron({ monday, letterStore, orgStore: fakeOrgStore(), queue, config: unsigned, now, mode: 'on' });

    expect(result).toMatchObject({ kind: 'ran', triggered: 0, orgs: { triggered: 2 } });
    expect(letterStore.createQueued).not.toHaveBeenCalled();
    expect(monday.getMemberPortalData).not.toHaveBeenCalled();
    expect(queue.send.mock.calls.map((c) => c[0])).toEqual([{ sendId: 101, kind: 'org' }, { sendId: 102, kind: 'org' }]);
  });

  it("still applies the shared gates to the org pass (Auto-send off → no org pass)", async () => {
    const monday = orgMonday({ getLetterSettings: vi.fn().mockResolvedValue({ autoSend: false, startDate: '2027-01-10', bodyTemplate: '' }) });
    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: orgConfig, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'auto-send-off' });
    expect(monday.getOrganizationAffiliations).not.toHaveBeenCalled();
  });

  it('shares maxTriggersPerRun: a person pass using 199 of 200 leaves the org pass 1', async () => {
    const personIds = Array.from({ length: 199 }, (_, i) => `d${i}`);
    const monday = orgMonday({ listYearActivity: vi.fn().mockResolvedValue({ personIds, organizationIds: ['o1'] }) });
    const orgStore = fakeOrgStore();

    const result = await runLetterCron({ monday, letterStore: fakeStore(), orgStore, queue: fakeQueue(), config: orgConfig, now, mode: 'on' });

    expect(result).toMatchObject({ kind: 'ran', triggered: 199, orgs: { eligibleReps: 2, triggered: 1, deferred: 1 } });
    expect(orgStore.createQueued).toHaveBeenCalledOnce();
  });

  it("returns 'letters-not-signed-off' only when neither pass can run", async () => {
    const unsigned: Config = { ...config, taxLetter: { ...config.taxLetter, ein: 'REPLACE_AFTER_SIGNOFF' } };
    const result = await runLetterCron({ monday: orgMonday(), letterStore: fakeStore(), orgStore: fakeOrgStore(), queue: fakeQueue(), config: unsigned, now, mode: 'on' });
    expect(result).toEqual({ kind: 'skipped', reason: 'letters-not-signed-off' });
  });
});
