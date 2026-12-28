import { describe, it, expect, vi } from 'vitest';
import type { OrgGrant } from './orgs/grants';
import { createApp } from './routes';
import type { AppDeps } from './routes';
import type { MondayClient } from './monday/client';
import type { MagicLinkTokenStore } from './db/tokens';
import type { SessionScope, SessionStore } from './db/sessions';
import type { LoginAttemptStore } from './db/loginAttempts';
import type { EmailSender } from './email/types';
import type { Config } from './types';
import type { ChangeRequestStore } from './db/changeRequests';
import type { LetterSendStore } from './db/letterSends';
import type { CardTokenStore } from './db/cardTokens';
import type { CodeFailureStore } from './db/codeFailures';
import { SUPPORTED_LOCALES } from './i18n/locales';
import { t } from './i18n/t';
import type { WriteMode } from './flags';
import type { BatchSkipContext } from './writeSwitch';
import { CONFIRM_LOGIN_SCRIPT, escapeHtml } from './views';
import { DEFAULT_CSP, scriptHashCsp } from './securityHeaders';
import { IMMUTABLE_CACHE_CONTROL, PORTAL_CSS_ASSET } from './assets/static';
import { sha256Base64, sha256Hex } from './crypto/hash';
import type { MemberEmailsBinding } from './emailSettings/memberEmails';
import { EMAIL_LINK_SCRIPT } from './emailSettings/views';
import { withTestAccounts } from './testAccounts/testAccountClient';

function inMemoryCardTokenStore(): CardTokenStore {
  const byDonor = new Map<string, string>();
  const byToken = new Map<string, string>();
  return {
    async createToken(donorItemId, token) {
      byDonor.set(donorItemId, token);
      byToken.set(token, donorItemId);
    },
    async findActiveDonorId(token) {
      return byToken.get(token) ?? null;
    },
    async getActiveToken(donorItemId) {
      return byDonor.get(donorItemId) ?? null;
    },
    async revokeAllForDonor(donorItemId) {
      const token = byDonor.get(donorItemId);
      if (token !== undefined) {
        byToken.delete(token);
        byDonor.delete(donorItemId);
      }
    },
    async purgeRevokedBefore() {
      return 0;
    },
  };
}

// The code_failures table both fakes below share: takeCodeAttempt reserves, releaseFailure frees.
type FailureLedger = { id: number; emailHash: string; client: string; at: string }[];
let nextFailureId = 1;

// Same semantics as D1MagicLinkTokenStore: one row per request, link and code share used_at,
// attempts are capped, everything stops at expiry, and a counted try reserves a failure slot
// while the address's budget lasts.
function inMemoryTokenStore(failures: FailureLedger = []): MagicLinkTokenStore {
  interface Row {
    donorItemIds: string[];
    expiresAt: string;
    usedAt: string | null;
    requestHash: string | null;
    codeHash: string | null;
    emailHash: string | null;
    attempts: number;
  }
  const rows = new Map<string, Row>();
  const byRequest = (requestHash: string) => [...rows.values()].find((row) => row.requestHash === requestHash);
  return {
    async createToken(params) {
      rows.set(params.tokenHash, {
        donorItemIds: params.donorItemIds,
        expiresAt: params.expiresAt,
        usedAt: null,
        requestHash: params.requestHash ?? null,
        codeHash: params.codeHash ?? null,
        emailHash: params.emailHash ?? null,
        attempts: 0,
      });
    },
    async consumeToken(tokenHash, nowISO) {
      const row = rows.get(tokenHash);
      if (!row || row.usedAt !== null || row.expiresAt <= nowISO) return null;
      row.usedAt = nowISO;
      return { donorItemIds: row.donorItemIds, emailHash: row.emailHash, orgGrants: [] };
    },
    async takeCodeAttempt(requestHash, nowISO, maxAttempts, budget) {
      const row = byRequest(requestHash);
      if (!row || row.usedAt !== null || row.expiresAt <= nowISO || row.attempts >= maxAttempts || row.codeHash === null || row.emailHash === null) {
        return null;
      }
      row.attempts += 1;
      const emailHash = row.emailHash;
      let failureSlot: number | null = null;
      const recent = failures.filter((f) => f.emailHash === emailHash && f.at >= budget.sinceISO);
      if (recent.filter((f) => f.client === budget.clientHash).length < budget.perClient && recent.length < budget.perAddress) {
        failureSlot = nextFailureId++;
        failures.push({ id: failureSlot, emailHash, client: budget.clientHash, at: nowISO });
      }
      return { codeHash: row.codeHash, emailHash, failureSlot };
    },
    async claimByRequest(requestHash, nowISO) {
      const row = byRequest(requestHash);
      if (!row || row.usedAt !== null || row.expiresAt <= nowISO) return null;
      row.usedAt = nowISO;
      return { donorItemIds: row.donorItemIds, emailHash: row.emailHash, orgGrants: [] };
    },
  };
}

function inMemoryCodeFailureStore(failures: FailureLedger): CodeFailureStore {
  return {
    async releaseFailure(id) {
      const index = failures.findIndex((row) => row.id === id);
      if (index >= 0) failures.splice(index, 1);
    },
    async countSince(sinceISO) {
      return failures.filter((row) => row.at >= sinceISO).length;
    },
  };
}

function inMemorySessionStore(): SessionStore {
  const rows = new Map<string, { donorItemIds: string[]; expiresAt: string; emailHash: string | null; orgGrants: OrgGrant[]; scope: SessionScope; linkStage: string | null }>();
  return {
    async createSession(params) {
      rows.set(params.sessionHash, { donorItemIds: params.donorItemIds, expiresAt: params.expiresAt, emailHash: params.emailHash, orgGrants: params.orgGrants, scope: params.scope ?? 'full', linkStage: params.linkStage ?? null });
    },
    async getSession(sessionHash, nowISO) {
      const row = rows.get(sessionHash);
      return !row || row.expiresAt <= nowISO ? null : { donorItemIds: row.donorItemIds, emailHash: row.emailHash, orgGrants: row.orgGrants, scope: row.scope, linkStage: row.linkStage };
    },
    async deleteSession(sessionHash) {
      rows.delete(sessionHash);
    },
  };
}

function inMemoryAttemptStore(): LoginAttemptStore {
  return { tryReserve: vi.fn().mockResolvedValue(true) };
}

// Mirrors Task 7's fakeStore in submitChangeRequest.test.ts: mock-based, not a real in-memory
// Map, since none of these route tests need duplicate detection across calls.
function fakeChangeStore(overrides: Partial<ChangeRequestStore> = {}): ChangeRequestStore {
  return {
    createRequest: vi.fn().mockResolvedValue(42),
    hasRecentDuplicate: vi.fn().mockResolvedValue(false),
    findRecentByDedupeHash: vi.fn().mockResolvedValue(null),
    getRequest: vi.fn().mockResolvedValue(null),
    markWritten: vi.fn().mockResolvedValue(undefined),
    hasNewerRequest: vi.fn().mockResolvedValue(false),
    purgeWrittenBefore: vi.fn().mockResolvedValue(0),
    ...overrides,
  };
}

function fakeLetterSendStore(overrides: Partial<LetterSendStore> = {}): LetterSendStore {
  return {
    findByDonorYear: vi.fn().mockResolvedValue(null),
    createQueued: vi.fn().mockResolvedValue(42),
    getById: vi.fn().mockResolvedValue(null),
    markSent: vi.fn().mockResolvedValue(undefined),
    markSkipped: vi.fn().mockResolvedValue(undefined),
    requeue: vi.fn().mockResolvedValue(undefined),
    listDonorItemIdsForYear: vi.fn().mockResolvedValue(new Set()),
    claimForSending: vi.fn().mockResolvedValue(true),
    releaseClaim: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function fakeMonday(matchesByEmail: Record<string, { id: string; name: string }[]>): MondayClient {
  return {
    findDonorsByEmail: vi.fn().mockImplementation((email: string) =>
      Promise.resolve((matchesByEmail[email] ?? []).map((match) => ({ ...match, preferredLanguage: '' })))
    ),
    getMemberPortalData: vi.fn().mockImplementation((id: string) =>
      Promise.resolve({
        id,
        name: `Donor ${id}`,
        membershipStatus: 'Active',
        membershipTier: 'Member',
        totalDonated: '0',
        donations: [],
        membershipExpiry: '',
        memberSince: '',
        memberType: '',
      })
    ),
    getDiscountOrganizations: vi.fn().mockResolvedValue([]),
    getVolunteerShiftsForDonor: vi.fn().mockResolvedValue([]),
    getDonorContactInfo: vi.fn().mockImplementation((id: string) =>
      Promise.resolve({
        id,
        name: `Donor ${id}`,
        email: 'donor@example.org',
        address: '1 Old St',
        phone: '555-0100',
        preferredLanguage: '',
        employer: 'Acme',
      })
    ),
    getDonorEmails: vi.fn().mockResolvedValue({ personal: 'donor@example.org', household: '', personalConsent: 'Subscribed', householdConsent: '' }),
    findChangeRequestItem: vi.fn().mockResolvedValue(null),
    findOrganizationsByNames: vi.fn().mockResolvedValue([]),
    getPersonAffiliations: vi.fn().mockResolvedValue([]),
    createAffiliation: vi.fn(),
    updateAffiliation: vi.fn(),
    setDonorCheckbox: vi.fn().mockResolvedValue(undefined),
    createChangeRequestItem: vi.fn().mockResolvedValue(undefined),
    getDonorNames: vi.fn().mockResolvedValue([]),
    getEventRegistrationsForDonor: vi.fn().mockResolvedValue([]),
    getPledgesForDonor: vi.fn().mockResolvedValue([]),
    getLetterSettings: vi.fn().mockResolvedValue(null),
    listYearActivity: vi.fn(),
    findAffiliationsByWorkEmail: vi.fn().mockResolvedValue([]),
    getAffiliation: vi.fn().mockResolvedValue(null),
    getOrganizationAffiliations: vi.fn().mockResolvedValue([]),
    getOrganization: vi.fn().mockResolvedValue(null),
    getOrganizationGifts: vi.fn().mockResolvedValue([]),
    getOrganizationMatches: vi.fn().mockResolvedValue([]),
    getCompletedVolunteerHoursInYear: vi.fn().mockResolvedValue(new Map()),
  };
}

// Like fakeMonday, but the single donor it knows about ("donor-1", matched to
// donor@example.org) has a 2025 gift on record, so completed-year letters exist for the
// tests that exercise GET /portal/letters and GET /portal/letters/:donorItemId/:year.
function fakeMondayWithDonations(): MondayClient {
  const matchesByEmail = { 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] };
  return {
    findDonorsByEmail: vi.fn().mockImplementation((email: string) =>
      Promise.resolve(
        (matchesByEmail[email as keyof typeof matchesByEmail] ?? []).map((match) => ({ ...match, preferredLanguage: '' }))
      )
    ),
    getMemberPortalData: vi.fn().mockImplementation((id: string) =>
      Promise.resolve({
        id,
        name: `Donor ${id}`,
        membershipStatus: 'Active',
        membershipTier: 'Member',
        totalDonated: '$40.00',
        donations: [{ date: '2025-03-14', amount: '$40.00', description: 'Donation' }],
        membershipExpiry: '',
        memberSince: '',
        memberType: '',
      })
    ),
    getDiscountOrganizations: vi.fn().mockResolvedValue([]),
    getVolunteerShiftsForDonor: vi.fn().mockResolvedValue([]),
    getDonorContactInfo: vi.fn().mockImplementation((id: string) =>
      Promise.resolve({
        id,
        name: `Donor ${id}`,
        email: 'donor@example.org',
        address: '1 Old St',
        phone: '555-0100',
        preferredLanguage: '',
        employer: 'Acme',
      })
    ),
    getDonorEmails: vi.fn().mockResolvedValue({ personal: 'donor@example.org', household: '', personalConsent: 'Subscribed', householdConsent: '' }),
    findChangeRequestItem: vi.fn().mockResolvedValue(null),
    findOrganizationsByNames: vi.fn().mockResolvedValue([]),
    getPersonAffiliations: vi.fn().mockResolvedValue([]),
    createAffiliation: vi.fn(),
    updateAffiliation: vi.fn(),
    setDonorCheckbox: vi.fn().mockResolvedValue(undefined),
    createChangeRequestItem: vi.fn().mockResolvedValue(undefined),
    getDonorNames: vi.fn().mockResolvedValue([]),
    getEventRegistrationsForDonor: vi.fn().mockResolvedValue([]),
    getPledgesForDonor: vi.fn().mockResolvedValue([]),
    getLetterSettings: vi.fn().mockResolvedValue(null),
    listYearActivity: vi.fn(),
    findAffiliationsByWorkEmail: vi.fn().mockResolvedValue([]),
    getAffiliation: vi.fn().mockResolvedValue(null),
    getOrganizationAffiliations: vi.fn().mockResolvedValue([]),
    getOrganization: vi.fn().mockResolvedValue(null),
    getOrganizationGifts: vi.fn().mockResolvedValue([]),
    getOrganizationMatches: vi.fn().mockResolvedValue([]),
    getCompletedVolunteerHoursInYear: vi.fn().mockResolvedValue(new Map()),
  };
}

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
    boardId: 777,
    columns: {
      donorLink: 'pl1',
      pledgedAmount: 'pl2',
      fulfilledAmount: 'pl3',
      status: 'pl4',
      dueDate: 'pl5',
    },
  },
  matchingGifts: { doubleTheDonationPublicKey: 'dtd-public-key' },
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

// What a browser attaches to a form POST from the portal's own pages (config.auth.portalBaseUrl);
// every state-changing route sits behind the CSRF check (see the 'CSRF' describe block).
const SAME_ORIGIN = { Origin: 'https://portal.example.org' } as const;

function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  const failures: FailureLedger = [];
  return {
    monday: fakeMonday({}),
    tokenStore: inMemoryTokenStore(failures),
    sessionStore: inMemorySessionStore(),
    verifiedEmailStore: { recordVerified: vi.fn().mockResolvedValue(undefined), verifiedFor: vi.fn().mockResolvedValue(new Set()) },
    codeFailureStore: inMemoryCodeFailureStore(failures),
    attemptStore: inMemoryAttemptStore(),
    emailSender: {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    },
    ipLimiter: { limit: vi.fn().mockResolvedValue({ success: true }) },
    config,
    now: () => new Date('2026-08-22T00:00:00.000Z'),
    changeStore: fakeChangeStore(),
    changeQueue: { send: vi.fn().mockResolvedValue(undefined) },
    letterSendStore: fakeLetterSendStore(),
    letterQueue: { send: vi.fn().mockResolvedValue(undefined) },
    letterWebhookSecret: 'shh',
    cardTokenStore: inMemoryCardTokenStore(),
    writeGate: gateFor('on'),
    ...overrides,
  };
}

// The write switch's per-request gate (src/writeSwitch.ts). Every existing test runs live (`on`);
// the 'write switch' block below covers the other modes.
function gateFor(mode: WriteMode): () => Promise<BatchSkipContext> {
  return async () => ({ worker: 'member-portal', environment: 'production', mode, logLevel: 'normal', piiKeys: [] });
}

// Issue GL#61: the emailed link carries the token in its fragment.
function extractToken(loginUrl: string): string {
  return new URLSearchParams(new URL(loginUrl).hash.slice(1)).get('token') as string;
}

// The second half of the magic-link flow: what the "Continue to your portal" button on GET
// /auth/callback's confirmation page submits (issue GL#31 — the GET itself never consumes).
function completeLogin(
  app: ReturnType<typeof createApp>,
  fields: Record<string, string>,
  headers: Record<string, string> = SAME_ORIGIN
): Promise<Response> | Response {
  return app.request('/auth/callback', {
    method: 'POST',
    body: new URLSearchParams(fields),
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
    redirect: 'manual',
  });
}

describe('POST /', () => {
  it('returns the identical response for a matching and a non-matching email', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const appMatching = createApp(makeDeps({ monday }));
    const appNonMatching = createApp(makeDeps({ monday }));

    const matchingRes = await appMatching.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const nonMatchingRes = await appNonMatching.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'nobody@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    // The page echoes the typed address into its Send again form; apart from that, identical.
    const matchingHtml = (await matchingRes.text()).replaceAll('donor@example.org', 'ADDRESS');
    const nonMatchingHtml = (await nonMatchingRes.text()).replaceAll('nobody@example.org', 'ADDRESS');
    expect(matchingHtml).toBe(nonMatchingHtml);
    expect(matchingRes.status).toBe(nonMatchingRes.status);
    expect(matchingRes.headers.get('Cache-Control')).toBe(nonMatchingRes.headers.get('Cache-Control'));
  });

  it('offers Send again with the typed address, after the cooldown, and is never cached', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'Someone@Example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const html = await res.text();
    expect(html).toContain('name="email" value="someone@example.org"');
    expect(html).toContain('animation-duration: 60s');
    expect(res.headers.get('Cache-Control')).toContain('no-store');
  });

  it('offers no Send again for a malformed address', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'not-an-address' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    expect(await res.text()).not.toContain('resend-reveal');
  });
});

describe('full login flow', () => {
  it('logs a donor in via the emailed link and renders their own name on the portal', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const deps = makeDeps({ monday, emailSender });
    const app = createApp(deps);

    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);

    const callbackRes = await completeLogin(app, { token });
    expect(callbackRes.status).toBe(303);
    const setCookie = callbackRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toMatch(/^__Host-session=/);
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Path=/;');
    expect(setCookie).not.toMatch(/Domain=/i);

    const sessionCookie = setCookie.split(';')[0] ?? '';
    const portalRes = await app.request('/en/portal', { headers: { cookie: sessionCookie } });
    const portalHtml = await portalRes.text();
    expect(portalHtml).toContain('Donor donor-1');
    expect(portalHtml).toContain('<title>Your Member Portal — SVBC Member Portal</title>');
    // Donor PII must never be servable from browser cache/bfcache after logout — POST /logout
    // only clears the server-side session, it can't evict an already-cached rendering of this page.
    expect(portalRes.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  it('rejects a second use of the same magic-link token', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const deps = makeDeps({ monday, emailSender });
    const app = createApp(deps);

    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);

    const first = await completeLogin(app, { token });
    expect(first.status).toBe(303);

    const second = await completeLogin(app, { token });
    const secondBody = await second.text();
    expect(secondBody).toContain('expired or was already used');
  });
});

describe('POST /auth/callback error handling', () => {
  it('shows the recovery error page, not a raw 500, when session creation throws', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const tokenStore = inMemoryTokenStore();
    const sessionStore: SessionStore = {
      createSession: vi.fn().mockRejectedValue(new Error('D1 write failed')),
      getSession: vi.fn(),
      deleteSession: vi.fn(),
    };
    const app = createApp(makeDeps({ monday, emailSender, tokenStore, sessionStore }));

    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);

    const res = await completeLogin(app, { token });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('expired or was already used');
  });
});

describe('POST /auth/callback locale handling', () => {
  it('redirects to the locale carried on the callback URL', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));

    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);

    const res = await completeLogin(app, { token, lang: 'es' });
    expect(res.headers.get('location')).toBe('/es/portal');
  });

  it('falls back to /en/portal when lang is missing or invalid', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));

    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);

    const res = await completeLogin(app, { token });
    expect(res.headers.get('location')).toBe('/en/portal');
  });
});

// Issue GL#31: corporate mail scanners (Outlook Safe Links, Mimecast, Proofpoint) prefetch — and
// often execute the JS of — every link in an inbound email. A GET that consumed the single-use
// token burned it before the donor ever clicked. The GET is now inert: it renders a button that
// POSTs the token, and only the POST consumes it.
// The legacy ?token= links (sent before issue GL#61) all expired by 2026-11-04, so the GET no longer
// reads a token from the query string at all: it renders the fragment page below either way.
describe('GET /auth/callback ignores a token in the query string', () => {
  async function requestToken() {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const tokenStore = inMemoryTokenStore();
    const consumeSpy = vi.spyOn(tokenStore, 'consumeToken');
    const app = createApp(makeDeps({ monday, emailSender, tokenStore }));
    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl as string;
    return { app, token: extractToken(loginUrl), consumeSpy };
  }

  it('does not put a query-string token into the form, and consumes nothing', async () => {
    const { app, token, consumeSpy } = await requestToken();
    const res = await app.request(`/auth/callback?token=${token}&lang=en`, { redirect: 'manual' });
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(consumeSpy).not.toHaveBeenCalled();
    const html = await res.text();
    expect(html).not.toContain(token);
    expect(html).toContain('<input type="hidden" name="token" value="" id="confirm-token" />');
    expect(html).toContain(`<script>${CONFIRM_LOGIN_SCRIPT}</script>`);
  });

  it('renders in the language carried on the link', async () => {
    const html = await (await createApp(makeDeps()).request('/auth/callback?lang=es')).text();
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('<input type="hidden" name="lang" value="es" />');
    expect(html).toContain(t('es', 'confirmLogin.submit'));
  });

  it('drops an unsupported lang instead of reflecting it into the form', async () => {
    const html = await (await createApp(makeDeps()).request('/auth/callback?lang="><b>x')).text();
    expect(html).not.toContain('<b>x');
    expect(html).not.toContain('name="lang"');
  });
});

// Issue GL#61: the token in a ?token= query string reached Workers Logs (full request URLs). New
// links put it in the fragment, which the browser never sends; the page's script copies it into
// the form.
describe('GET /auth/callback with the token in the fragment', () => {
  async function fragmentPage(path = '/auth/callback?lang=en') {
    const res = await createApp(makeDeps()).request(path, { redirect: 'manual' });
    return { res, html: await res.text() };
  }

  it('emails links whose query string holds no token', async () => {
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const app = createApp(makeDeps({ monday, emailSender }));
    await app.request('/', { method: 'POST', body: new URLSearchParams({ email: 'donor@example.org' }), headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' } });

    const url = new URL(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl as string);
    expect(url.search).toBe('?lang=en');
    expect(url.hash).toMatch(/^#token=[0-9a-f]{64}$/);
  });

  it('renders the confirm form with an empty token for the script to fill, plus the hidden invalid-link copy', async () => {
    const { res, html } = await fragmentPage();
    expect(res.status).toBe(200);
    expect(html).toContain('<input type="hidden" name="token" value="" id="confirm-token" />');
    expect(html).toContain('<input type="hidden" name="lang" value="en" />');
    expect(html).toContain('<div id="confirm-invalid" hidden>');
    expect(html).toContain(t('en', 'error.invalidLink'));
    expect(html).toContain(`<script>${CONFIRM_LOGIN_SCRIPT}</script>`);
  });

  // Scanners that execute JS must not be able to log in for the donor (issue GL#31).
  it('fills the form but never submits it', () => {
    expect(CONFIRM_LOGIN_SCRIPT).not.toMatch(/submit|click|requestSubmit|fetch|XMLHttpRequest/);
    expect(CONFIRM_LOGIN_SCRIPT).toContain('history.replaceState');
  });

  it('allows only its own script, pinned by hash, on top of the default CSP', async () => {
    const { res } = await fragmentPage();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(CONFIRM_LOGIN_SCRIPT));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    expect(res.headers.get('content-security-policy')).toBe(scriptHashCsp(`sha256-${hash}`));
  });

  it('sends no-store, noindex and a same-origin Referrer-Policy', async () => {
    const { res, html } = await fragmentPage();
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(html).not.toContain('action="/lang"');
  });

  it('logs the donor in with the token the script copied into the form', async () => {
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const app = createApp(makeDeps({ monday, emailSender }));
    await app.request('/', { method: 'POST', body: new URLSearchParams({ email: 'donor@example.org' }), headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' } });
    const loginUrl = new URL(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl as string);

    // What the browser requests: the path and query only.
    expect((await app.request(loginUrl.pathname + loginUrl.search)).status).toBe(200);
    const res = await completeLogin(app, { token: extractToken(loginUrl.href) });

    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toContain('session=');
  });

  it('answers a form posted with no token (JS off, or no fragment) with the invalid-link page', async () => {
    const res = await completeLogin(createApp(makeDeps()), { token: '' });
    expect(await res.text()).toContain('This link is invalid');
  });
});

describe('POST /auth/callback', () => {
  it('rejects a cross-origin submission without consuming the token (CSRF)', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const token = extractToken(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl);

    const crossSite = await completeLogin(app, { token }, { Origin: 'https://evil.example' });
    expect(crossSite.status).toBe(403);
    expect(crossSite.headers.get('set-cookie')).toBeNull();

    // Still unconsumed, so the real donor's same-origin submit works.
    const real = await completeLogin(app, { token });
    expect(real.status).toBe(303);
  });

  it('accepts a same-origin submission identified by Sec-Fetch-Site alone', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const token = extractToken(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl);

    const res = await completeLogin(app, { token }, { 'Sec-Fetch-Site': 'same-origin' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/portal');
  });

  it('shows the invalid-link page when the form carries no token', async () => {
    const res = await completeLogin(createApp(makeDeps()), {});
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('This link is invalid');
  });

  it('shows the expired page for an unknown token', async () => {
    const res = await completeLogin(createApp(makeDeps()), { token: 'not-a-real-token' });
    expect(await res.text()).toContain('expired or was already used');
  });
});

describe('GET /:locale/portal without a session', () => {
  it('redirects to /', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/en/portal');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });
});

describe('GET /portal (bare, no locale)', () => {
  it('redirects to the default-locale equivalent instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal');
  });
});

describe('GET /:locale/portal locale handling', () => {
  it('renders the portal in that locale and sets <html lang>', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/es/portal', { headers: { cookie } });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<html lang="es">');
  });

  // Issue GL#32 review: a silent fallback let any first segment — including "webhooks" — reach
  // the authenticated routes, which is how /webhooks/portal/... slipped past the CSRF exemption.
  it('404s an unrecognized :locale instead of falling back to en', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/xx/portal', { headers: { cookie } });

    expect(res.status).toBe(404);
  });

  it('shows a logout button once signed in', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });

    expect(await res.text()).toContain('action="/logout"');
  });
});

describe('GET /login (back-compat)', () => {
  it('redirects to the new root login path', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/login', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });
});

describe('GET /', () => {
  it('renders a full document with a title, charset, and viewport meta', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/');
    const html = await res.text();
    expect(html).toContain('<title>Log In — SVBC Member Portal</title>');
    expect(html).toContain('<meta charset="utf-8" />');
    expect(html).toContain('name="viewport"');
  });

  it('does not show a logout button before the donor is signed in', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/');
    expect(await res.text()).not.toContain('action="/logout"');
  });
});

// Return-to after sign-in: a donor who opens a portal page without a session (the letter email's
// "Add your employer" link, GL#127) signs in and lands back on that page, not the dashboard.
describe('return to the requested page after sign-in', () => {
  const EMPLOYER_PATH = '/en/portal/info?field=employer';
  const NEXT = encodeURIComponent(EMPLOYER_PATH);

  async function requestLink(app: ReturnType<typeof createApp>, fields: Record<string, string>) {
    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org', ...fields }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  }

  function loginDeps() {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    return { deps: makeDeps({ monday, emailSender }), emailSender };
  }

  it('sends a signed-out donor to sign-in with the page they asked for as next', async () => {
    const res = await createApp(makeDeps()).request(EMPLOYER_PATH);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/?next=${NEXT}`);
  });

  it('carries no next for the dashboard itself, which is where sign-in lands anyway', async () => {
    const res = await createApp(makeDeps()).request('/en/portal');
    expect(res.headers.get('location')).toBe('/');
  });

  it('carries next on the sign-in form', async () => {
    const html = await (await createApp(makeDeps()).request(`/?next=${NEXT}`)).text();
    expect(html).toContain(`<input type="hidden" name="next" value="${EMPLOYER_PATH}" />`);
  });

  // The footer language picker submits pathname + search as `to`, so switching language on the
  // sign-in page keeps next.
  it('keeps next when the donor switches language on the sign-in page', async () => {
    const app = createApp(makeDeps());
    const res = await app.request(`/lang?code=es&to=${encodeURIComponent(`/?next=${NEXT}`)}`);
    expect(res.headers.get('location')).toBe(`/?next=${NEXT}`);
    const html = await (await app.request(res.headers.get('location')!)).text();
    expect(html).toContain(`<input type="hidden" name="next" value="${EMPLOYER_PATH}" />`);
  });

  it.each(['https://evil.example/', '//evil.example', '/%09/evil.example', '/auth/callback', '/lang/es', '/verify/abc', 'javascript:alert(1)'])(
    'drops next=%s from the sign-in form',
    async (next) => {
      const html = await (await createApp(makeDeps()).request(`/?next=${encodeURIComponent(next)}`)).text();
      expect(html).not.toContain('name="next"');
    }
  );

  it('puts next in the emailed link, through the confirm page, and lands there after sign-in', async () => {
    const { deps, emailSender } = loginDeps();
    const app = createApp(deps);
    await requestLink(app, { next: EMPLOYER_PATH });

    const loginUrl = new URL(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl);
    expect(loginUrl.searchParams.get('next')).toBe(EMPLOYER_PATH);

    const confirmHtml = await (await app.request(`${loginUrl.pathname}${loginUrl.search}`)).text();
    expect(confirmHtml).toContain('<input type="hidden" name="next" value="/en/portal/info?field=employer" />');

    const res = await completeLogin(app, { token: extractToken(loginUrl.href), lang: 'en', next: EMPLOYER_PATH });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(EMPLOYER_PATH);
  });

  it('rewrites next to the emailed link’s language, like the dashboard redirect', async () => {
    const { deps, emailSender } = loginDeps();
    const app = createApp(deps);
    await requestLink(app, {});
    const token = extractToken(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl);

    const res = await completeLogin(app, { token, lang: 'es', next: EMPLOYER_PATH });
    expect(res.headers.get('location')).toBe('/es/portal/info?field=employer');
  });

  it('leaves next out of the emailed link when the form had none or a hostile one', async () => {
    const { deps, emailSender } = loginDeps();
    const app = createApp(deps);
    await requestLink(app, {});
    await requestLink(app, { next: 'https://evil.example/' });
    for (const call of emailSender.sendLoginEmail.mock.calls) {
      expect(new URL(call[0].loginUrl).searchParams.has('next')).toBe(false);
    }
  });

  it.each(['https://evil.example/', '//evil.example', '/\tevil.example', '/.//evil.example', '/auth/callback', '/en/portalx', ''])(
    'ignores next=%j on the callback and lands on the dashboard',
    async (next) => {
      const { deps, emailSender } = loginDeps();
      const app = createApp(deps);
      await requestLink(app, {});
      const token = extractToken(emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl);

      const res = await completeLogin(app, { token, lang: 'en', next });
      expect(res.headers.get('location')).toBe('/en/portal');
    }
  );
});

// GL#99: the stylesheet and logo are linked from every page at content-hashed paths and cached as
// immutable, instead of being inlined into each no-store page.
describe('GET /assets/:file', () => {
  it('serves the stylesheet and logo every page links to, as immutable', async () => {
    const app = createApp(makeDeps());
    const html = await (await app.request('/')).text();
    const cssPath = /<link rel="stylesheet" href="(\/assets\/portal\.[0-9a-f]{16}\.css)"/.exec(html)?.[1];
    const logoPath = /<img class="site-logo" src="(\/assets\/logo\.[0-9a-f]{16}\.svg)"/.exec(html)?.[1];
    expect(cssPath).toBeDefined();
    expect(logoPath).toBeDefined();
    expect(html).not.toContain('<style>');
    expect(html).not.toContain('<svg');

    const css = await app.request(cssPath!);
    expect(css.status).toBe(200);
    expect(css.headers.get('Content-Type')).toBe('text/css; charset=utf-8');
    expect(css.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(await css.text()).toContain('--svbc-gold');
    // Baseline CSP and nosniff still apply to the asset responses themselves.
    expect(css.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(css.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const logo = await app.request(logoPath!);
    expect(logo.status).toBe(200);
    expect(logo.headers.get('Content-Type')).toBe('image/svg+xml');
    expect(logo.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(await logo.text()).toMatch(/^<svg/);

    // The stylesheet's @font-face rules point at self-hosted woff2 files (GL#123).
    const cssText = await (await app.request(cssPath!)).text();
    expect(cssText).not.toMatch(/fonts\.(googleapis|gstatic)\.com/);
    const fontPath = /url\((\/assets\/nunito-sans-latin-wght-normal\.[0-9a-f]{16}\.woff2)\)/.exec(cssText)?.[1];
    expect(fontPath).toBeDefined();
    const font = await app.request(fontPath!);
    expect(font.status).toBe(200);
    expect(font.headers.get('Content-Type')).toBe('font/woff2');
    expect(font.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect(new TextDecoder().decode(new Uint8Array(await font.arrayBuffer(), 0, 4))).toBe('wOF2');
    expect(font.headers.get('Content-Security-Policy')).toContain("font-src 'self'");
  });

  it('404s an unknown or stale hash rather than serving other bytes as immutable', async () => {
    const app = createApp(makeDeps());
    expect((await app.request('/assets/portal.0000000000000000.css')).status).toBe(404);
    expect((await app.request('/assets/portal.css')).status).toBe(404);
  });
});

describe('GET /favicon.png', () => {
  it('serves a cacheable PNG', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/favicon.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toContain('immutable');
    const bytes = new Uint8Array(await res.arrayBuffer());
    // PNG magic bytes
    expect(bytes.slice(0, 8)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });
});

describe('GET /email/logo.png', () => {
  it('serves a cacheable PNG', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/email/logo.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('image/png');
    expect(res.headers.get('Cache-Control')).toContain('immutable');
    const bytes = new Uint8Array(await res.arrayBuffer());
    // PNG magic bytes
    expect(bytes.slice(0, 8)).toEqual(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  });
});

describe('sign in with the emailed code', () => {
  const FORM_HEADERS = { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' };
  const REQUEST_COOKIE = '__Host-login-request';

  function sender() {
    return { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
  }

  function setup(matches: Record<string, { id: string; name: string }[]> = { 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] }) {
    const emailSender = sender();
    const verifiedEmailStore = { recordVerified: vi.fn().mockResolvedValue(undefined), verifiedFor: vi.fn().mockResolvedValue(new Set<string>()) };
    const deps = makeDeps({ monday: fakeMonday(matches), emailSender, verifiedEmailStore });
    return { deps, app: createApp(deps), emailSender, verifiedEmailStore };
  }

  function requestSignIn(app: ReturnType<typeof createApp>, email: string, extra: Record<string, string> = {}) {
    return app.request('/', { method: 'POST', body: new URLSearchParams({ email, ...extra }), headers: FORM_HEADERS });
  }

  // The name=value pair of the request cookie a response set, or '' when it set none.
  function requestCookieOf(res: Response): string {
    const header = res.headers.get('set-cookie') ?? '';
    const match = new RegExp(`${REQUEST_COOKIE}=[^;]+`).exec(header);
    return match === null ? '' : match[0];
  }

  function submitCode(app: ReturnType<typeof createApp>, code: string, cookie: string, extra: Record<string, string> = {}, headers: Record<string, string> = FORM_HEADERS) {
    return app.request('/auth/code', {
      method: 'POST',
      body: new URLSearchParams({ code, ...extra }),
      headers: { ...headers, ...(cookie === '' ? {} : { Cookie: cookie }) },
      redirect: 'manual',
    });
  }

  function lastEmail(emailSender: ReturnType<typeof sender>): { loginUrl: string; code: string } {
    const calls = emailSender.sendLoginEmail.mock.calls;
    return calls[calls.length - 1]![0];
  }

  it('sets the request cookie for matching and non-matching addresses alike, with the same body', async () => {
    const { app } = setup();
    const matching = await requestSignIn(app, 'donor@example.org');
    const other = await requestSignIn(app, 'nobody@example.org');

    // Identical apart from the typed address echoed into the Send again form.
    expect((await matching.text()).replaceAll('donor@example.org', 'ADDRESS')).toBe(
      (await other.text()).replaceAll('nobody@example.org', 'ADDRESS')
    );
    for (const res of [matching, other]) {
      const header = res.headers.get('set-cookie') ?? '';
      expect(header).toMatch(/__Host-login-request=[^;]+/);
      expect(header).toContain('HttpOnly');
      expect(header).toContain('Secure');
      expect(header).toContain('SameSite=Lax');
      expect(header).toContain('Path=/');
      expect(header).toContain('Max-Age=900');
      expect(header).not.toMatch(/Domain=/i);
    }
  });

  it('sets the request cookie for a malformed address', async () => {
    const { app } = setup();
    const res = await requestSignIn(app, 'not an email');
    expect(requestCookieOf(res)).not.toBe('');
  });

  it('sets no request cookie when the per-address limiter denies', async () => {
    const attemptStore = { tryReserve: vi.fn().mockResolvedValue(false) };
    const deps = makeDeps({ monday: fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] }), attemptStore });
    const res = await requestSignIn(createApp(deps), 'donor@example.org');
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie') ?? '').not.toContain(REQUEST_COOKIE);
  });

  it('shows a code form on the check-email page, carrying next', async () => {
    const { app } = setup();
    const html = await (await requestSignIn(app, 'donor@example.org', { next: '/en/portal/letters' })).text();
    expect(html).toContain('action="/auth/code"');
    expect(html).toContain('inputmode="numeric"');
    expect(html).toContain('autocomplete="one-time-code"');
    // Room for a pasted "123 456"; the server strips the space.
    expect(html).toContain('maxlength="9"');
    expect(html).toContain('<input type="hidden" name="next" value="/en/portal/letters" />');
    expect(html).not.toContain(escapeHtml(t('en', 'checkEmail.codeError')));
  });

  it('omits the hidden next when the sign-in form carried none', async () => {
    const { app } = setup();
    const html = await (await requestSignIn(app, 'donor@example.org')).text();
    expect(html).toContain('action="/auth/code"');
    expect(html).not.toContain('name="next"');
  });

  it('signs in with the emailed code, clears the request cookie and records the address as verified', async () => {
    const { app, emailSender, verifiedEmailStore } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { code } = lastEmail(emailSender);

    const res = await submitCode(app, code, cookie);

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/portal');
    const header = res.headers.get('set-cookie') ?? '';
    expect(header).toMatch(/__Host-session=[^;]+/);
    expect(header).toMatch(/__Host-login-request=;/);
    expect(verifiedEmailStore.recordVerified).toHaveBeenCalledTimes(1);

    const sessionCookie = /__Host-session=[^;]+/.exec(header)![0];
    const portal = await app.request('/en/portal', { headers: { cookie: sessionCookie } });
    expect(await portal.text()).toContain('Donor donor-1');
  });

  it('goes to next after a code sign-in', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const res = await submitCode(app, lastEmail(emailSender).code, cookie, { next: '/en/portal/letters' });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/portal/letters');
  });

  it('accepts a code typed with a space in the middle', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { code } = lastEmail(emailSender);
    const res = await submitCode(app, `${code.slice(0, 3)} ${code.slice(3)}`, cookie);
    expect(res.status).toBe(303);
  });

  it('shows the code-error page and the form for a wrong code', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { code } = lastEmail(emailSender);
    const wrong = code === '00000000' ? '11111111' : '00000000';

    const res = await submitCode(app, wrong, cookie);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    expect(html).toContain('action="/auth/code"');
    expect(res.headers.get('set-cookie') ?? '').not.toContain('__Host-session');
  });

  it('keeps next on the code-error page', async () => {
    const { app } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const html = await (await submitCode(app, '00000000', cookie, { next: '/en/portal/letters' })).text();
    expect(html).toContain('<input type="hidden" name="next" value="/en/portal/letters" />');
  });

  it('refuses a code that is not six digits without touching the stores', async () => {
    const { deps, app } = setup();
    const takeCodeAttempt = vi.spyOn(deps.tokenStore, 'takeCodeAttempt');
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));

    for (const bad of ['12345', '1234567', 'abcdef', '']) {
      const res = await submitCode(app, bad, cookie);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    }
    expect(takeCodeAttempt).not.toHaveBeenCalled();
  });

  it('refuses the right code without the request cookie', async () => {
    const { app, emailSender } = setup();
    await requestSignIn(app, 'donor@example.org');
    const res = await submitCode(app, lastEmail(emailSender).code, '');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
  });

  it("refuses a code used with another browser's request cookie", async () => {
    const { app, emailSender } = setup();
    await requestSignIn(app, 'donor@example.org');
    const { code } = lastEmail(emailSender);
    const otherCookie = requestCookieOf(await requestSignIn(app, 'nobody@example.org'));

    const res = await submitCode(app, code, otherCookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
  });

  it('refuses the code once the link has been used', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { loginUrl, code } = lastEmail(emailSender);

    expect((await completeLogin(app, { token: extractToken(loginUrl) })).status).toBe(303);
    const res = await submitCode(app, code, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
  });

  it('refuses the link once the code has been used', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { loginUrl, code } = lastEmail(emailSender);

    expect((await submitCode(app, code, cookie)).status).toBe(303);
    const res = await completeLogin(app, { token: extractToken(loginUrl) });

    expect(await res.text()).toContain(t('en', 'error.expiredLink'));
  });

  it('signs a shared Household Email in to every person on it and verifies each', async () => {
    const { app, emailSender, verifiedEmailStore } = setup({
      'home@example.org': [
        { id: 'donor-1', name: 'Jane' },
        { id: 'donor-2', name: 'Joe' },
      ],
    });
    const cookie = requestCookieOf(await requestSignIn(app, 'home@example.org'));

    const res = await submitCode(app, lastEmail(emailSender).code, cookie);

    expect(res.status).toBe(303);
    expect(verifiedEmailStore.recordVerified).toHaveBeenCalledTimes(1);
    expect(verifiedEmailStore.recordVerified.mock.calls[0]![1]).toEqual(['donor-1', 'donor-2']);
    const sessionCookie = /__Host-session=[^;]+/.exec(res.headers.get('set-cookie') ?? '')![0];
    const html = await (await app.request('/en/portal', { headers: { cookie: sessionCookie } })).text();
    expect(html).toContain('Donor donor-1');
    expect(html).toContain('Donor donor-2');
  });

  // 2026-11-30 audit: wrong guesses on a code someone else asked for (from their own browser) no
  // longer use up the donor's tries; each code has its own 5.
  it("accepts the donor's code after someone else spent their own code's tries on the same address", async () => {
    const { app, emailSender } = setup();
    const attacker = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const attackerCode = lastEmail(emailSender).code;
    const wrong = attackerCode === '00000000' ? '11111111' : '00000000';
    for (let i = 0; i < 5; i++) await submitCode(app, wrong, attacker);

    const donor = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const res = await submitCode(app, lastEmail(emailSender).code, donor);

    expect(res.status).toBe(303);
  });

  it('shows the code-error page when the IP limiter denies the attempt', async () => {
    const { deps, app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { code } = lastEmail(emailSender);
    const limit = vi.fn().mockResolvedValue({ success: false });
    const res = await submitCode(createApp({ ...deps, ipLimiter: { limit } }), code, cookie);

    expect(limit).toHaveBeenCalledWith('code:unknown');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
  });

  it('shows the code-error page when the IP limiter throws', async () => {
    const { deps, app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const limit = vi.fn().mockRejectedValue(new Error('limiter down'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await submitCode(createApp({ ...deps, ipLimiter: { limit } }), lastEmail(emailSender).code, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    expect(res.headers.get('set-cookie') ?? '').not.toContain('__Host-session');
    expect(error).toHaveBeenCalledWith('member-portal code rate limit failed: limiter down');
    error.mockRestore();
  });

  it('refuses the right code once the row has expired', async () => {
    const { deps, app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    // magicLinkTtlMinutes is 15; one minute past it.
    const later = createApp({ ...deps, now: () => new Date('2026-08-22T00:16:00.000Z') });

    const res = await submitCode(later, lastEmail(emailSender).code, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    expect(res.headers.get('set-cookie') ?? '').not.toContain('__Host-session');
  });

  it('refuses the right code after five wrong tries on the request', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const { code } = lastEmail(emailSender);
    const wrong = code === '00000000' ? '11111111' : '00000000';

    for (let i = 0; i < 5; i++) {
      expect(await (await submitCode(app, wrong, cookie)).text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    }
    const res = await submitCode(app, code, cookie);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(escapeHtml(t('en', 'checkEmail.codeError')));
    expect(res.headers.get('set-cookie') ?? '').not.toContain('__Host-session');
  });

  it('clears the request cookie after a link sign-in', async () => {
    const { app, emailSender } = setup();
    await requestSignIn(app, 'donor@example.org');

    const res = await completeLogin(app, { token: extractToken(lastEmail(emailSender).loginUrl) });

    expect(res.status).toBe(303);
    const header = res.headers.get('set-cookie') ?? '';
    expect(header).toMatch(/__Host-session=[^;]+/);
    expect(header).toMatch(/__Host-login-request=;/);
  });

  it('rejects a cross-origin POST /auth/code', async () => {
    const { app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const res = await submitCode(app, lastEmail(emailSender).code, cookie, {}, {
      Origin: 'https://evil.example',
      'Sec-Fetch-Site': 'cross-site',
      'Content-Type': 'application/x-www-form-urlencoded',
    });
    expect(res.status).toBe(403);
  });

  it('stays live under hold', async () => {
    const { deps, app, emailSender } = setup();
    const cookie = requestCookieOf(await requestSignIn(app, 'donor@example.org'));
    const res = await submitCode(createApp({ ...deps, writeGate: gateFor('hold') }), lastEmail(emailSender).code, cookie);
    expect(res.status).toBe(303);
  });
});

describe('POST / rate limiting', () => {
  it('still returns the generic response when the IP limiter denies the request', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const app = createApp(makeDeps({ monday, emailSender, ipLimiter }));

    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(res.status).toBe(200);
    expect(emailSender.sendLoginEmail).not.toHaveBeenCalled();
  });

  // Issue GL#62: the per-address limiter (cooldown, window, daily cap) denies without sending or
  // looking the donor up, and the page is the same generic one.
  it('returns the generic response, sends nothing and skips Monday when the address has no room left', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const attemptStore = { tryReserve: vi.fn().mockResolvedValue(false) };
    const app = createApp(makeDeps({ monday, emailSender, attemptStore }));

    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain(t('en', 'checkEmail.heading'));
    expect(attemptStore.tryReserve).toHaveBeenCalledTimes(1);
    expect(emailSender.sendLoginEmail).not.toHaveBeenCalled();
    expect(monday.findDonorsByEmail).not.toHaveBeenCalled();
  });
});

describe('POST / email validation', () => {
  it('rejects a malformed email the same way as a well-formed non-matching one, without calling Monday', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const appMalformed = createApp(makeDeps({ monday }));
    const appNonMatching = createApp(makeDeps({ monday: fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] }) }));

    const malformedRes = await appMalformed.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'weird"email@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const nonMatchingRes = await appNonMatching.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'nobody@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(malformedRes.status).toBe(nonMatchingRes.status);
    // The only difference: a malformed address gets no Send again (there's nothing to resend).
    // That varies with the input's format, never with whether an address is on file.
    const withoutResend = (html: string) => html.replace(/\n    <p>[^<]*<\/p>\n    <form action="\/" method="post">[\s\S]*?<\/form>/, '').replace(/\n      <input type="hidden" name="email" value="[^"]*" \/>/, '');
    expect(await malformedRes.text()).toBe(withoutResend(await nonMatchingRes.text()));
    expect(monday.findDonorsByEmail).not.toHaveBeenCalled();
  });

  it('rejects an email longer than the RFC 5321 max the same way, without calling Monday', async () => {
    const monday = fakeMonday({});
    const app = createApp(makeDeps({ monday }));
    const tooLong = `${'a'.repeat(250)}@x.co`; // > 254 chars

    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: tooLong }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('check your email');
    expect(monday.findDonorsByEmail).not.toHaveBeenCalled();
  });
});

describe('GET /:locale/portal error handling', () => {
  it('shows a friendly error page, not a raw 500, when getSession throws', async () => {
    const sessionStore: SessionStore = {
      createSession: vi.fn().mockResolvedValue(undefined),
      getSession: vi.fn().mockRejectedValue(new Error('D1 read failed')),
      deleteSession: vi.fn(),
    };
    const app = createApp(makeDeps({ sessionStore }));

    const res = await app.request('/en/portal', { headers: { cookie: '__Host-session=some-token' } });

    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Something went wrong');
  });

  it('shows a friendly error page, not a raw 500, when the Monday lookup throws', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));

    // Log in for real so we get a valid session cookie.
    await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    const loginUrl = (emailSender.sendLoginEmail as ReturnType<typeof vi.fn>).mock.calls[0]![0].loginUrl;
    const token = extractToken(loginUrl);
    const callbackRes = await completeLogin(app, { token });
    const sessionCookie = (callbackRes.headers.get('set-cookie') ?? '').split(';')[0] ?? '';

    // Now make the portal data lookup fail on the otherwise-valid session.
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));

    const res = await app.request('/en/portal', { headers: { cookie: sessionCookie } });

    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Something went wrong');
  });
});

describe('POST / error handling', () => {
  it('still returns the identical generic response when requestLogin throws', async () => {
    const monday: MondayClient = {
      findDonorsByEmail: vi.fn().mockRejectedValue(new Error('monday: HTTP 500')),
      getMemberPortalData: vi.fn(),
      getDiscountOrganizations: vi.fn(),
      getVolunteerShiftsForDonor: vi.fn(),
      getDonorContactInfo: vi.fn(),
      getDonorEmails: vi.fn(),
      findChangeRequestItem: vi.fn().mockResolvedValue(null),
      findOrganizationsByNames: vi.fn().mockResolvedValue([]),
      getPersonAffiliations: vi.fn().mockResolvedValue([]),
      createAffiliation: vi.fn(),
      updateAffiliation: vi.fn(),
    setDonorCheckbox: vi.fn().mockResolvedValue(undefined),
      createChangeRequestItem: vi.fn(),
      getDonorNames: vi.fn().mockResolvedValue([]),
      getEventRegistrationsForDonor: vi.fn().mockResolvedValue([]),
      getPledgesForDonor: vi.fn().mockResolvedValue([]),
      getLetterSettings: vi.fn().mockResolvedValue(null),
      listYearActivity: vi.fn(),
      findAffiliationsByWorkEmail: vi.fn().mockResolvedValue([]),
      getAffiliation: vi.fn().mockResolvedValue(null),
      getOrganizationAffiliations: vi.fn().mockResolvedValue([]),
      getOrganization: vi.fn().mockResolvedValue(null),
      getOrganizationGifts: vi.fn().mockResolvedValue([]),
      getOrganizationMatches: vi.fn().mockResolvedValue([]),
      getCompletedVolunteerHoursInYear: vi.fn().mockResolvedValue(new Map()),
    };
    const app = createApp(makeDeps({ monday }));

    const res = await app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('check your email');
  });
});

async function loginAndGetCookie(
  app: ReturnType<typeof createApp>,
  emailSender: { sendLoginEmail: ReturnType<typeof vi.fn> },
  email: string
): Promise<string> {
  await app.request('/', {
    method: 'POST',
    body: new URLSearchParams({ email }),
    headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const loginUrl = emailSender.sendLoginEmail.mock.calls[0]![0].loginUrl;
  const callbackRes = await completeLogin(app, { token: extractToken(loginUrl) });
  return (callbackRes.headers.get('set-cookie') as string).split(';')[0]!;
}

describe('GET /:locale/portal/letters', () => {
  it('redirects to the tax letters section of the giving tab', async () => {
    const res = await createApp(makeDeps()).request('/vi/portal/letters');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/vi/portal/giving#tax-letters');
  });
});

describe('GET /:locale/portal/giving — tax letters', () => {
  async function signedIn(cfg = config) {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender, config: cfg }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    return { app, cookie, monday };
  }

  it('lists a completed year for the logged-in donor with no-store caching', async () => {
    const { app, cookie } = await signedIn();
    const res = await app.request('/en/portal/giving', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<section id="tax-letters">');
    expect(html).toContain('/en/portal/letters/donor-1/2025');
    expect(html).toContain('<title>Your giving — SVBC Member Portal</title>');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  it('leaves the section out while letter language is placeholder', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.taxLetter.plainStatement = 'REPLACE_AFTER_SIGNOFF';
    const { app, cookie } = await signedIn(gatedConfig);
    const html = await (await app.request('/en/portal/giving', { headers: { Cookie: cookie } })).text();
    expect(html).not.toContain('id="tax-letters"');
  });

  // The header's read (includeDonations given) still works; only the letters list's fails.
  it('shows a letters-specific note, not an error page, when only the letters read throws', async () => {
    const { app, cookie, monday } = await signedIn();
    const original = (monday.getMemberPortalData as ReturnType<typeof vi.fn>).getMockImplementation() as (
      id: string,
      options?: { includeDonations?: boolean }
    ) => Promise<unknown>;
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockImplementation(async (id: string, options?: { includeDonations?: boolean }) => {
      if (options === undefined) throw new Error('monday: HTTP 500');
      return original(id, options);
    });
    const res = await app.request('/en/portal/giving', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('We could not load your letters right now');
  });
});

describe('GET /portal/letters (bare, no locale)', () => {
  it('redirects to the default-locale giving tab instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal/letters', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/giving#tax-letters');
  });
});

describe('GET /:locale/portal/letters/:donorItemId/:year', () => {
  it('renders the letter for the session donor and a completed year', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/letters/donor-1/2025', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Total contributions for 2025');
    // The letter is meant to be printed/saved as a PDF, and browsers print the document <title>
    // (and URL) in default print headers/footers — so the title must identify the letter itself,
    // not just say "SVBC Member Portal".
    expect(html).toContain('<title>SVBC 2025 Tax Letter — Donor donor-1</title>');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  it("404s for a donor item id that is not the session's own", async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/letters/other-donor/2025', { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });

  it('404s for the current (incomplete) year', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/letters/donor-1/2026', { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });

  it('404s for a non-numeric year', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/letters/donor-1/not-a-year', { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });

  it('shows a friendly, letter-specific error page when the Monday lookup throws', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));

    const res = await app.request('/en/portal/letters/donor-1/2025', { headers: { Cookie: cookie } });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('We could not load your letter right now');
  });
});

describe('GET /portal/letters/:donorItemId/:year (bare, no locale)', () => {
  it('redirects to the default-locale equivalent instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal/letters/donor-1/2025', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/letters/donor-1/2025');
  });
});

describe('GET /:locale/portal/info', () => {
  it('redirects to / without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/info');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?next=%2Fen%2Fportal%2Finfo');
  });

  it('renders the form with current values for the logged-in donor', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('1 Old St');
    expect(html).toContain('<title>Profile — SVBC Member Portal</title>');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  // Issue GL#31: this route had no error handling at all — one donor's failed contact read
  // (Promise.all) took the page down through the generic onError.
  it('renders the form for the donors that loaded when one household record fails', async () => {
    const monday = fakeMonday({ 'family@example.org': [{ id: 'donor-1', name: 'Jane' }, { id: 'donor-2', name: 'Jim' }] });
    (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === 'donor-2'
        ? Promise.reject(new Error('monday: HTTP 500'))
        : Promise.resolve({ id, name: 'Jane', email: 'family@example.org', address: '1 Old St', phone: '555-0100', preferredLanguage: '' })
    );
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'family@example.org');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('1 Old St');
    expect(html).toContain('value="donor-1"');
    expect(html).not.toContain('value="donor-2"');
    expect(html).toContain(t('en', 'portal.someRecordsUnavailable'));
    vi.restoreAllMocks();
  });

  it('shows a load-failed page, not the login-flavored generic error, when no record loads', async () => {
    const monday = fakeMondayWithDonations();
    (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });

    expect(res.status).toBe(500);
    expect(await res.text()).toContain(t('en', 'error.changeRequestLoadFailed'));
    vi.restoreAllMocks();
  });

  it('shows the unavailable state when the board is not configured', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.changeRequests.boardId = null;
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender, config: gatedConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
    expect(await res.text()).toContain('not available yet');
  });
});

describe('/:locale/portal/info — employer', () => {
  function employerConfig(): Config {
    const cfg = structuredClone(config);
    cfg.monday.columns = { donorEmployer: 'emp_col' } as never;
    cfg.changeRequests.employer = {
      affiliationsBoardId: 555,
      affiliationColumns: { personLink: 'p', organizationLink: 'o', status: 's', primary: 'x' },
      currentStatusLabel: 'Current',
      personAffiliationsLink: 'pa',
    };
    return cfg;
  }
  const emailSender = () => ({ sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) });

  it('preselects Employer from ?field=employer', async () => {
    const sender = emailSender();
    const app = createApp(makeDeps({ monday: fakeMondayWithDonations(), emailSender: sender, config: employerConfig() }));
    const cookie = await loginAndGetCookie(app, sender, 'donor@example.org');
    const html = await (await app.request('/en/portal/info?field=employer', { headers: { Cookie: cookie } })).text();
    // The first person's dialog opens with Employer focused.
    expect(html).toContain('open data-open-on-load>');
    expect(html).toMatch(/<input name="employer"[^>]* autofocus \/>/);
  });

  it('ignores any other ?field value', async () => {
    const sender = emailSender();
    const app = createApp(makeDeps({ monday: fakeMondayWithDonations(), emailSender: sender, config: employerConfig() }));
    const cookie = await loginAndGetCookie(app, sender, 'donor@example.org');
    const html = await (await app.request('/en/portal/info?field=%22%3E%3Cscript%3E', { headers: { Cookie: cookie } })).text();
    expect(html).toContain('<input name="employer"');
    expect(html).not.toContain('autofocus');
    expect(html).not.toContain('data-open-on-load');
    expect(html).not.toContain('"><script>');
  });

  it('accepts an employer POST only when the answer is on', async () => {
    for (const [cfg, expectSent] of [[employerConfig(), true], [config, false]] as const) {
      const sender = emailSender();
      const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
      const app = createApp(makeDeps({ monday: fakeMondayWithDonations(), emailSender: sender, changeQueue, config: cfg }));
      const cookie = await loginAndGetCookie(app, sender, 'donor@example.org');
      await app.request('/en/portal/change-request', {
        method: 'POST',
        body: new URLSearchParams({ donorItemId: 'donor-1', employer: 'Google' }),
        headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
      });
      expect(changeQueue.send.mock.calls.length > 0).toBe(expectSent);
    }
  });

  it('links the matching-gifts page to the employer form only when on', async () => {
    for (const [cfg, expectLink] of [[employerConfig(), true], [config, false]] as const) {
      const sender = emailSender();
      const app = createApp(makeDeps({ monday: fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] }), emailSender: sender, config: cfg }));
      const cookie = await loginAndGetCookie(app, sender, 'donor@example.org');
      const html = await (await app.request('/en/portal/matching-gifts', { headers: { Cookie: cookie } })).text();
      expect(html.includes('href="/en/portal/info?field=employer"')).toBe(expectLink);
    }
  });
});

describe('GET /portal/change-request (bare, no locale)', () => {
  it('redirects to the default-locale equivalent instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal/change-request', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/info');
  });
});

describe('POST /:locale/portal/change-request', () => {
  function postForm(app: ReturnType<typeof createApp>, cookie: string, fields: Record<string, string>) {
    return app.request('/en/portal/change-request', {
      method: 'POST',
      body: new URLSearchParams(fields),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    });
  }

  it('submits a valid request and confirms', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, changeQueue }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await postForm(app, cookie, { donorItemId: 'donor-1', address: '2 New Ave' });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('review');
    // Back to the door the form lives on.
    expect(html).toContain('href="/en/portal/info"');
    expect(changeQueue.send).toHaveBeenCalledOnce();
  });

  it('denies when the IP rate limiter says no', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const app = createApp(makeDeps({ monday, emailSender, ipLimiter }));
    // login also consults ipLimiter — mock success:false AFTER login, or build the cookie first
    // with a permissive limiter and swap deps. Simplest: two apps sharing sessionStore:
    const permissive = makeDeps({ monday, emailSender });
    const loginApp = createApp(permissive);
    const cookie = await loginAndGetCookie(loginApp, emailSender, 'donor@example.org');
    const limitedApp = createApp({ ...permissive, ipLimiter });

    const res = await postForm(limitedApp, cookie, { donorItemId: 'donor-1', address: '2 New Ave' });
    expect(res.status).toBe(429);
  });

  // Finding 3: the spec mandates rate-limiting per session as well as per IP (e.g. many donors
  // behind one office/NAT IP shouldn't all get throttled together, but a single compromised or
  // scripted session should still be capped). Deny only the session-keyed limiter call to prove
  // it's actually consulted, not just the per-IP one.
  it('denies when the per-session rate limiter says no, even though the IP limiter allows it', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const permissive = makeDeps({ monday, emailSender });
    const loginApp = createApp(permissive);
    const cookie = await loginAndGetCookie(loginApp, emailSender, 'donor@example.org');

    const ipLimiter = {
      limit: vi.fn().mockImplementation((key: string) => Promise.resolve({ success: !key.startsWith('change:s:') })),
    };
    const limitedApp = createApp({ ...permissive, ipLimiter });

    const res = await postForm(limitedApp, cookie, { donorItemId: 'donor-1', address: '2 New Ave' });
    expect(res.status).toBe(429);
  });
});

describe('POST /webhooks/monday/letters', () => {
  function post(app: ReturnType<typeof createApp>, body: unknown, query = '') {
    return app.request(`/webhooks/monday/letters${query}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('rejects a request missing the configured secret with 401, before touching the body', async () => {
    const letterQueue = { send: vi.fn() };
    const app = createApp(makeDeps({ letterQueue }));
    const res = await post(app, { event: { pulseId: 1 } });
    expect(res.status).toBe(401);
    expect(letterQueue.send).not.toHaveBeenCalled();
  });

  it('rejects the wrong secret too', async () => {
    const app = createApp(makeDeps());
    const res = await post(app, { challenge: 'abc' }, '?secret=wrong');
    expect(res.status).toBe(401);
  });

  it('rejects a secret that only shares a prefix with the real one', async () => {
    const app = createApp(makeDeps());
    expect((await post(app, { challenge: 'abc' }, '?secret=sh')).status).toBe(401);
    expect((await post(app, { challenge: 'abc' }, '?secret=shhh')).status).toBe(401);
  });

  // Issue GL#32: a header keeps the secret out of the request URL (and so out of Workers
  // observability's logged URL) for any caller that can set one. Monday's automation webhook
  // can't, so ?secret= stays supported.
  it('accepts the secret in the X-Webhook-Secret header instead of the query string', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/webhooks/monday/letters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'shh' },
      body: JSON.stringify({ challenge: 'hdr' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'hdr' });
  });

  it('rejects a wrong header secret even alongside a correct query secret (header wins)', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/webhooks/monday/letters?secret=shh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': 'wrong' },
      body: JSON.stringify({ challenge: 'abc' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects every request, even with no secret query param, when no webhook secret is configured (fail closed)', async () => {
    const letterQueue = { send: vi.fn() };
    const app = createApp(makeDeps({ letterWebhookSecret: '', letterQueue }));
    const res = await post(app, { event: { pulseId: 1 } });
    expect(res.status).toBe(401);
    expect(letterQueue.send).not.toHaveBeenCalled();
  });

  it('echoes the challenge verbatim during webhook-subscription verification', async () => {
    const app = createApp(makeDeps());
    const res = await post(app, { challenge: 'abc123' }, '?secret=shh');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ challenge: 'abc123' });
  });

  it('triggers a send for a valid event and returns its result kind', async () => {
    const letterSendStore = fakeLetterSendStore();
    const letterQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const monday = fakeMonday({});
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: '555', name: 'Jane', membershipStatus: 'Active', membershipTier: 'Champion', totalDonated: '$50.00',
      donations: [{ date: '2025-03-01', amount: '$50.00', description: 'Donation' }],
    });
    const app = createApp(makeDeps({ letterSendStore, letterQueue, monday }));

    const res = await post(app, { event: { type: 'update_column_value', pulseId: 555, boardId: 1 } }, '?secret=shh');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: 'queued' });
    expect(letterSendStore.createQueued).toHaveBeenCalledWith(expect.objectContaining({ donorItemId: '555', year: 2025 }));
    expect(letterQueue.send).toHaveBeenCalledWith({ sendId: 42 });
  });

  it('rejects a malformed event body with 200 (no useful retry) and does not enqueue', async () => {
    const letterQueue = { send: vi.fn() };
    const app = createApp(makeDeps({ letterQueue }));
    const res = await post(app, { event: { type: 'update_column_value' } }, '?secret=shh'); // no pulseId
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: false });
    expect(letterQueue.send).not.toHaveBeenCalled();
  });

  it('returns 500 with { ok: false } when triggerLetterSend throws, instead of falling through to the generic HTML error page', async () => {
    const monday = fakeMonday({});
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('Monday API unavailable'));
    const app = createApp(makeDeps({ monday }));

    const res = await post(app, { event: { type: 'update_column_value', pulseId: 555, boardId: 1 } }, '?secret=shh');

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ ok: false });
  });
});

// The card widget's QR encodes the verify URL as a scannable pattern, not as visible/extractable
// text (that's the whole point — see the "shouldn't be visible in plain text" requirement in
// views.ts's memberCardWidget) — so these tests read the actual active token straight out of the
// injected cardTokenStore instead of screen-scraping the dashboard HTML for a URL that, by design,
// is no longer there.
describe('GET /:locale/portal — dashboard membership card widget', () => {
  it('redirects to / without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });

  it('renders the card widget inline with a QR and issues a verify token, with no-store caching', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('class="member-card"');
    expect(html).toContain('Member #donor-1');
    expect(html).toContain('<svg'); // the QR code stays inline (per-donor, not cacheable)
    expect(html).toMatch(/<div class="member-card-logo"><img src="\/assets\/logo\.[0-9a-f]{16}\.svg"/);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');

    expect(await cardTokenStore.getActiveToken('donor-1')).toEqual(expect.any(String));
  });

  it('never renders the verify URL as visible text on the dashboard', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const html = await (await app.request('/en/portal', { headers: { Cookie: cookie } })).text();
    expect(html).not.toContain('/verify/');
  });

  it('reuses the same active token across repeat dashboard visits', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const firstToken = await cardTokenStore.getActiveToken('donor-1');
    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const secondToken = await cardTokenStore.getActiveToken('donor-1');

    expect(firstToken).toEqual(expect.any(String));
    expect(secondToken).toBe(firstToken);
  });

  // Donation history and impact live on the giving tab; Benefits shows only the total on the card,
  // once the history date gate has opened.
  it('shows the total given on the card but never the history or impact on Benefits', async () => {
    const monday = fakeMondayWithDonations(); // one gift, dated 2025-03-14
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const openConfig = structuredClone(config);
    openConfig.donations.historyVisibleFromISO = '2020-01-01';
    openConfig.impact.statementsByYear = { '2025': { en: ['Taught bike safety to 4,200 students'] } };
    const app = createApp(makeDeps({ monday, emailSender, config: openConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const html = await (await app.request('/en/portal', { headers: { Cookie: cookie } })).text();

    expect(html).toContain('Donor donor-1');
    expect(html).toContain('<dt>Total given</dt><dd>$40.00</dd>');
    expect(html).not.toContain('<tfoot>');
    expect(html).not.toContain('Taught bike safety to 4,200 students');
    expect(monday.getMemberPortalData).toHaveBeenLastCalledWith('donor-1', { includeDonations: true });
  });

  it('omits the card widget, but still renders the rest of the dashboard, while the membership expiry column is unset', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.monday.columns.membershipExpiry = 'REPLACE_WITH_COLUMN_ID';
    gatedConfig.donations.historyVisibleFromISO = '2020-01-01'; // history gate open: this test is about the card
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, config: gatedConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { Cookie: cookie } });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain('class="member-card"');
    expect(html).toContain('class="portal-tabs"'); // the rest of the home page still renders
  });

  it('logs and omits just the card widget (not the whole dashboard) when getActiveToken throws', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore: CardTokenStore = {
      async createToken() {},
      async findActiveDonorId() {
        return null;
      },
      async getActiveToken() {
        throw new Error('D1_ERROR: network connection lost');
      },
      async revokeAllForDonor() {},
      async purgeRevokedBefore() {
        return 0;
      },
    };
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { Cookie: cookie } });
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).not.toContain('class="member-card"');
    expect(html).toContain('class="portal-tabs"'); // the rest of the home page still renders
  });

  it('falls back to the concurrently-minted token when createToken loses the one-active-token race', async () => {
    // Simulates the migrations/0003 one-active-token-per-donor DB constraint tripping because a
    // concurrent request for the same donor won the race and inserted first: this request's
    // getActiveToken sees null, but its own createToken then throws, and the route must
    // re-read and use the winner's token rather than failing the request.
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    let active: string | null = null;
    let createCalls = 0;
    const cardTokenStore: CardTokenStore = {
      async createToken(_donorItemId, token) {
        createCalls++;
        if (createCalls === 1) {
          active = 'concurrent-winner-token';
          throw new Error('UNIQUE constraint failed: card_tokens.donor_item_id');
        }
        active = token;
      },
      async findActiveDonorId(token) {
        return token === active ? 'donor-1' : null;
      },
      async getActiveToken() {
        return active;
      },
      async revokeAllForDonor() {
        active = null;
      },
      async purgeRevokedBefore() {
        return 0;
      },
    };
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { Cookie: cookie } });

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('class="member-card"');
    expect(active).toBe('concurrent-winner-token');
  });
});

describe('GET /portal/card/:donorItemId (old standalone card page)', () => {
  it('redirects the bare form to the default-locale card door instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal/card/donor-1', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal');
  });

  it('redirects the locale-prefixed form to that locale\'s card door instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/es/portal/card/donor-1', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/es/portal');
  });
});

describe('POST /:locale/portal/card/:donorItemId/regenerate', () => {
  it('redirects to / without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: SAME_ORIGIN });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });

  it("404s for a donor item id that is not the session's own", async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/card/other-donor/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });
    expect(res.status).toBe(404);
  });

  it('redirects to the card door when cardEnabled is false, and does not touch the existing token', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const enabledDeps = makeDeps({ monday, emailSender, cardTokenStore });
    const app = createApp(enabledDeps);
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    // Mint an active token via the enabled app first, so there's something a regenerate could
    // wrongly revoke/replace.
    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const existingToken = await cardTokenStore.getActiveToken('donor-1');

    // Same deps (including the session, so the existing cookie still authenticates) but the
    // card feature is now gated off — as if an operator reverted config after tokens were
    // already issued.
    const gatedConfig = structuredClone(config);
    gatedConfig.monday.columns.membershipExpiry = 'REPLACE_WITH_COLUMN_ID';
    const gatedApp = createApp({ ...enabledDeps, config: gatedConfig });

    const regenRes = await gatedApp.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });
    expect(regenRes.status).toBe(302);
    expect(regenRes.headers.get('location')).toBe('/en/portal');

    // The pre-existing token must still work — regenerate did not revoke or mint anything.
    const stillWorksRes = await app.request(`/verify/${existingToken}`);
    expect(await stillWorksRes.text()).not.toContain('not valid');
  });

  it('invalidates the previous verify link and issues a new one', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const oldToken = await cardTokenStore.getActiveToken('donor-1');

    const regenRes = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });
    expect(regenRes.status).toBe(302);
    expect(regenRes.headers.get('location')).toBe('/en/portal/info');

    const oldVerifyRes = await app.request(`/verify/${oldToken}`, { headers: { Cookie: cookie } });
    expect(await oldVerifyRes.text()).toContain('not valid');

    const newToken = await cardTokenStore.getActiveToken('donor-1');
    expect(newToken).not.toBe(oldToken);
  });

  it('redirects successfully when createToken loses the concurrent-regenerate race', async () => {
    // Simulates two concurrent regenerate requests for the same donor: both revoke (this
    // request's revoke is a no-op since the concurrent request already revoked), the concurrent
    // request's createToken wins the migrations/0003 one-active-token-per-donor race and inserts
    // first, and this request's own createToken then throws. The route must re-read the winner's
    // now-active token and still redirect, rather than falling through to a 500.
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    let active: string | null = null;
    let createCalls = 0;
    const cardTokenStore: CardTokenStore = {
      async createToken(_donorItemId, token) {
        createCalls++;
        if (createCalls === 1) {
          active = 'concurrent-winner-token';
          throw new Error('UNIQUE constraint failed: card_tokens.donor_item_id');
        }
        active = token;
      },
      async findActiveDonorId(token) {
        return token === active ? 'donor-1' : null;
      },
      async getActiveToken() {
        return active;
      },
      async revokeAllForDonor() {
        active = null;
      },
      async purgeRevokedBefore() {
        return 0;
      },
    };
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/info');
  });

  it('shows a friendly error page when revokeAllForDonor throws (D1 failure, not the insert race)', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore: CardTokenStore = {
      async createToken() {},
      async findActiveDonorId() {
        return null;
      },
      async getActiveToken() {
        return null;
      },
      async revokeAllForDonor() {
        throw new Error('D1_ERROR: network connection lost');
      },
      async purgeRevokedBefore() {
        return 0;
      },
    };
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('We could not regenerate your card right now');
  });
});

describe('GET /lang/:code', () => {
  it('sets the lang cookie and redirects to an allowlisted path', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2F', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toContain('lang=es');
  });

  it('falls back to en for an unsupported code', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/xx?to=%2F', { redirect: 'manual' });
    expect(res.headers.get('set-cookie')).toContain('lang=en');
  });

  it('ignores a non-allowlisted "to" and redirects to /', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=https%3A%2F%2Fevil.example', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/');
  });

  // The portal tree reads its locale from the :locale path segment (see resolvePathLocale), not
  // the lang cookie, so redirecting back to the literal `to` path would silently re-render the
  // *old* locale — the segment must be rewritten to the newly-selected code.
  it('rewrites the :locale segment of a portal "to" path to the newly-selected locale', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2Fen%2Fportal', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/es/portal');
  });

  it('rewrites the :locale segment of a deeper portal sub-path (e.g. letters) too', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2Fen%2Fportal%2Fletters', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/es/portal/letters');
  });

  // The site footer's language switcher (see views.ts's siteFooter) submits the browser's actual
  // location.pathname as `to`, which can be any real route in the app — so the allowlist accepts
  // any same-origin relative path rather than hand-maintaining an exact list of route shapes. An
  // unrecognized (pre-rewrite) locale segment is harmless either way, since it's about to be
  // overwritten with the newly-selected, already-validated locale.
  it('overwrites even an unrecognized locale segment with the newly-selected locale', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2Fxx%2Fportal', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/es/portal');
  });

  it('ignores a protocol-relative "to" and redirects to /', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2F%2Fevil.example', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/');
  });

  it('ignores a backslash-prefixed "to" (a protocol-relative URL in some browsers) and redirects to /', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang/es?to=%2F%5Cevil.example', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/');
  });
});

describe('GET /lang', () => {
  // Query-string variant of /lang/:code, used by the <select>-based language pickers (a native
  // <select> can't submit into a dynamic path segment without JS) — same behavior, just `code`
  // arrives as a query param instead of a path param.
  it('sets the lang cookie and redirects to an allowlisted path', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang?code=es&to=%2F', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(res.headers.get('set-cookie')).toContain('lang=es');
  });

  it('falls back to en when no code is given', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang?to=%2F', { redirect: 'manual' });
    expect(res.headers.get('set-cookie')).toContain('lang=en');
  });

  it('ignores a non-allowlisted "to" and redirects to /', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang?code=es&to=https%3A%2F%2Fevil.example', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/');
  });

  it('rewrites the :locale segment of a portal "to" path to the newly-selected locale', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/lang?code=es&to=%2Fen%2Fportal', { redirect: 'manual' });
    expect(res.headers.get('location')).toBe('/es/portal');
  });
});

// Issue GL#32: a prefix blocklist ("starts with / but not // or /\") let "/<TAB>/evil.example"
// through — the tab went into Location verbatim, browsers strip ASCII tab/newline while parsing
// a URL, and "//evil.example" is protocol-relative. Every shape below must end up same-origin
// no matter how a browser normalizes it.
describe('language-switch redirect: open-redirect shapes', () => {
  const PORTAL_ORIGIN = new URL(config.auth.portalBaseUrl).origin;

  // Resolve a Location value the way a browser would: the WHATWG URL parser strips leading/
  // trailing C0 controls and spaces, removes every ASCII tab/newline, and treats "\" as "/" for
  // http(s).
  function browserResolvedOrigin(location: string): string {
    return new URL(location, PORTAL_ORIGIN).origin;
  }

  // Raw query-string values (already percent-encoded as a browser would send them).
  const HOSTILE_TO = [
    '/%09/evil.example', // the issue's confirmed repro: tab between the slashes
    '/%0A/evil.example', // LF
    '/%0D/evil.example', // CR
    '/%0D%0A/evil.example', // CRLF (header-splitting shape too)
    '%09//evil.example', // leading tab, stripped by the URL parser
    '%20//evil.example', // leading space, likewise stripped
    '%00//evil.example', // leading NUL (C0 control)
    '//evil.example',
    '///evil.example',
    '/%5Cevil.example', // "/\evil.example"
    '%5C%5Cevil.example', // "\\evil.example"
    '/%09%5Cevil.example', // tab then backslash
    '%5C/evil.example',
    '/.//evil.example', // dot-segment that normalizes to a "//" path
    '/..//evil.example',
    '%2F%2Fevil.example', // single-encoded "//" (decoded once by the query parser)
    'https://evil.example/',
    'https:%2F%2Fevil.example',
    'HTTPS://evil.example',
    'http://portal.example.org/', // same host, wrong scheme — still cross-origin
    'javascript:alert(1)',
    'data:text/html,hi',
    'mailto:x@evil.example',
  ];

  describe.each(['/lang/es?to=', '/lang?code=es&to='])('%s', (prefix) => {
    it.each(HOSTILE_TO)('redirects "to=%s" to / (never off-origin)', async (to) => {
      const app = createApp(makeDeps());
      const res = await app.request(`${prefix}${to}`, { redirect: 'manual' });
      expect(res.status).toBe(302);
      const location = res.headers.get('location') ?? '';
      expect(location).toBe('/');
    });

    // Double-encoding survives the query parser's single decode as a literal "%2F" in the path,
    // and a mid-path C0 control the browser doesn't strip (e.g. 0x1F) is percent-encoded by the
    // URL parser — both are same-origin paths, not authorities, so fine to follow, but they must
    // still resolve to the portal origin and carry no raw control characters into Location.
    it.each(['/%252F%252Fevil.example', '/%255Cevil.example', '/%2509/evil.example', '/%1F/evil.example', '/%7F/evil.example'])(
      'keeps "to=%s" same-origin with no raw control characters',
      async (to) => {
        const app = createApp(makeDeps());
        const res = await app.request(`${prefix}${to}`, { redirect: 'manual' });
        const location = res.headers.get('location') ?? '';
        // eslint-disable-next-line no-control-regex
        expect(location).not.toMatch(/[\u0000-\u001f\u007f\\]/);
        expect(location.startsWith('/')).toBe(true);
        expect(location.startsWith('//')).toBe(false);
        expect(browserResolvedOrigin(location)).toBe(PORTAL_ORIGIN);
      }
    );

    it('keeps a legitimate path and its query string', async () => {
      const app = createApp(makeDeps());
      const res = await app.request(`${prefix}${encodeURIComponent('/verify/abc?x=1')}`, { redirect: 'manual' });
      expect(res.headers.get('location')).toBe('/verify/abc?x=1');
    });

    it('drops a fragment rather than echoing it', async () => {
      const app = createApp(makeDeps());
      const res = await app.request(`${prefix}${encodeURIComponent('/en/portal#x')}`, { redirect: 'manual' });
      expect(res.headers.get('location')).toBe('/es/portal');
    });
  });
});

describe('GET /verify/:token', () => {
  // The dashboard's QR encodes the verify URL as a scannable pattern, not visible/extractable
  // text (see the "shouldn't be visible in plain text" requirement in views.ts's
  // memberCardWidget) — so this loads the dashboard (which mints a token as a side effect, same
  // as production) and reads the actual active token straight out of the injected
  // cardTokenStore, rather than screen-scraping HTML for a URL that's deliberately not there.
  async function getVerifyPath(app: ReturnType<typeof createApp>, cookie: string, cardTokenStore: CardTokenStore): Promise<string> {
    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const token = await cardTokenStore.getActiveToken('donor-1');
    return `/verify/${token}`;
  }

  it('renders live membership info for a valid token', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(app, cookie, cardTokenStore);

    const res = await app.request(verifyPath);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Donor donor-1');
    expect(html).toContain('Tier: Member');
    expect(html).toContain('Status: Active');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    // The card shows name, tier, status and expiry only; a public scan must not load the
    // donor's donation history.
    expect(monday.getMemberPortalData).toHaveBeenLastCalledWith('donor-1', { includeDonations: false });
  });

  it('shows the not-valid state for an unknown token', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/verify/no-such-token');
    expect(await res.text()).toContain('not valid');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
  });

  // The distinguishing design decision for this route: unlike every other authenticated page,
  // /verify is public and its viewer (a shop clerk) is never the donor, so it detects locale the
  // same way the pre-identity login page (/) does — via the lang cookie/Accept-Language, never a
  // :locale path segment and never the donor's own Monday-stored language preference.
  it("detects locale from the viewer's own lang cookie, not a path segment or the donor's preference", async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(app, cookie, cardTokenStore);
    expect(verifyPath).not.toMatch(/^\/[a-z-]+\/verify\//);

    const res = await app.request(verifyPath, { headers: { Cookie: 'lang=es' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<html lang="es">');
  });

  it('shows the not-valid state when cardEnabled is false, even for an otherwise-valid token', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(app, cookie, cardTokenStore);

    const gatedConfig = structuredClone(config);
    gatedConfig.monday.columns.membershipExpiry = 'REPLACE_WITH_COLUMN_ID';
    const gatedApp = createApp(makeDeps({ monday, emailSender, cardTokenStore, config: gatedConfig }));

    const res = await gatedApp.request(verifyPath);
    expect(await res.text()).toContain('not valid');
  });

  it('reflects a Monday update made after the card was first viewed', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(app, cookie, cardTokenStore);

    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: 'donor-1',
      name: 'Donor donor-1',
      membershipStatus: 'Lapsed',
      membershipTier: 'Member',
      totalDonated: '$40.00',
      donations: [],
      membershipExpiry: '',
    });

    const res = await app.request(verifyPath);
    expect(await res.text()).toContain('Lapsed');
  });

  it('rate-limits by IP', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const permissive = makeDeps({ monday, emailSender, cardTokenStore });
    const loginApp = createApp(permissive);
    const cookie = await loginAndGetCookie(loginApp, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(loginApp, cookie, cardTokenStore);

    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const limitedApp = createApp({ ...permissive, ipLimiter });

    const res = await limitedApp.request(verifyPath);
    expect(res.status).toBe(429);
  });

  it('still rate-limits by IP when cardEnabled is false', async () => {
    // The kill switch must not double as a rate-limit bypass: flipping the feature off during
    // incident response is exactly when this endpoint most needs its limiter still enforced.
    const monday = fakeMondayWithDonations();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const cardTokenStore = inMemoryCardTokenStore();
    const permissive = makeDeps({ monday, emailSender, cardTokenStore });
    const loginApp = createApp(permissive);
    const cookie = await loginAndGetCookie(loginApp, emailSender, 'donor@example.org');
    const verifyPath = await getVerifyPath(loginApp, cookie, cardTokenStore);

    const gatedConfig = structuredClone(config);
    gatedConfig.monday.columns.membershipExpiry = 'REPLACE_WITH_COLUMN_ID';
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const gatedLimitedApp = createApp({ ...permissive, ipLimiter, config: gatedConfig });

    const res = await gatedLimitedApp.request(verifyPath);
    expect(res.status).toBe(429);
  });
});

describe('GET /:locale/portal/pledges', () => {
  it('redirects to sign-in, returning here after, without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/pledges');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?next=%2Fen%2Fportal%2Fpledges');
  });

  it('renders the logged-in donor pledges with progress and no-store caching', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'donor-1', name: 'Jane' }]);
    (monday.getPledgesForDonor as ReturnType<typeof vi.fn>).mockResolvedValue([
      { name: '2026 Annual Pledge', pledged: '$1,000.00', fulfilled: '$400.00', status: 'Active', dueDate: '2026-12-31' },
    ]);
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/pledges', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('2026 Annual Pledge');
    expect(html).toContain('40%');
    expect(html).toContain('<title>Your Pledges — SVBC Member Portal</title>');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    // Scoped to the session's donor ids only:
    expect(monday.getPledgesForDonor).toHaveBeenCalledTimes(1);
    expect(monday.getPledgesForDonor).toHaveBeenCalledWith('donor-1');
  });

  it('shows the unavailable state while the pledges board is unconfigured, without calling Monday', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.pledges.boardId = null;
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, config: gatedConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/pledges', { headers: { Cookie: cookie } });
    expect(await res.text()).toContain('Pledge tracking is not available yet');
    expect(monday.getPledgesForDonor).not.toHaveBeenCalled();
  });

  it('shows a pledges-specific error page when the Monday lookup throws', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/pledges', { headers: { Cookie: cookie } });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('We could not load your pledges right now');
  });
});

describe('GET /portal/pledges (bare, no locale)', () => {
  it('redirects to the default-locale equivalent instead of 404ing', async () => {
    const res = await createApp(makeDeps()).request('/portal/pledges', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/pledges');
  });
});

describe('GET /:locale/portal/matching-gifts', () => {
  it('redirects to / without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/matching-gifts');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/?next=%2Fen%2Fportal%2Fmatching-gifts');
  });

  it('frames the sandboxed search when a public key is configured, with the signed-off EIN', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/matching-gifts', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('src="/en/portal/matching-gifts/search"');
    expect(html).toContain('00-0000000');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    // Issue GL#102: the portal page itself runs no third-party JS, so it keeps the baseline CSP.
    expect(html).not.toContain('ddplugin.js');
    expect(res.headers.get('content-security-policy')).toBe(DEFAULT_CSP);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('still renders the guidance page, without the widget or EIN, when neither is configured', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.matchingGifts.doubleTheDonationPublicKey = null;
    gatedConfig.taxLetter.ein = 'REPLACE_AFTER_SIGNOFF';
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, config: gatedConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/matching-gifts', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Employer matching gifts');
    expect(html).not.toContain('doublethedonation.com');
    expect(html).not.toContain('REPLACE_AFTER_SIGNOFF');
    expect(html).not.toContain('tax ID (EIN)');
  });
});

describe('GET /:locale/portal/matching-gifts/search', () => {
  async function loggedIn(overrides: Partial<AppDeps> = {}) {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, ...overrides }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    return { app, cookie };
  }

  it('serves the DTD widget in an opaque-origin sandbox that only the portal may frame', async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request('/en/portal/matching-gifts/search', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('ddplugin.js');
    expect(html).toContain('"dtd-public-key", { isolated: true }');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toMatch(/^sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox;/);
    expect(csp).not.toContain('allow-same-origin');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("form-action 'none'");
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  it('is 404 without a session', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/matching-gifts/search');
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('ddplugin.js');
  });

  it('is 404 when no DTD key is configured', async () => {
    const gatedConfig = structuredClone(config);
    gatedConfig.matchingGifts.doubleTheDonationPublicKey = null;
    const { app, cookie } = await loggedIn({ config: gatedConfig });
    const res = await app.request('/en/portal/matching-gifts/search', { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });

  it('is 404 for an unsupported locale', async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request('/xx/portal/matching-gifts/search', { headers: { Cookie: cookie } });
    expect(res.status).toBe(404);
  });
});

describe('GET /portal/matching-gifts (bare, no locale)', () => {
  it('redirects to the default-locale equivalent instead of 404ing', async () => {
    const res = await createApp(makeDeps()).request('/portal/matching-gifts', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/matching-gifts');
  });
});

describe('locale sweep', () => {
  it.each(SUPPORTED_LOCALES)('serves /%s/portal with a matching <html lang> and real translated copy', async (locale) => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request(`/${locale}/portal`, { headers: { cookie } });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toContain(`<html lang="${locale}">`);
    // The <html lang> attribute alone would still pass if the route hardcoded English body copy —
    // assert the actual translated heading text renders too (final review finding).
    expect(body).toContain(escapeHtml(t(locale, 'tabs.benefits')));
  });
});

describe('GET /:locale/portal volunteer history gate', () => {
  function mondayWithShifts(): MondayClient {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    (monday.getVolunteerShiftsForDonor as ReturnType<typeof vi.fn>).mockResolvedValue([
      { date: '2026-03-05', hours: '3.5', job: 'Bike Valet', status: 'Completed' },
      { date: '2026-02-01', hours: '4', job: 'Ride Marshal', status: 'No-Show' },
    ]);
    return monday;
  }

  it('never queries the Volunteers board while volunteersBoardId is unset', async () => {
    const monday = mondayWithShifts();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    // The shared config fixture ships volunteersBoardId: null — the feature's disabled state.
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).not.toContain(t('en', 'stats.hoursVolunteered'));
    expect(body).not.toContain('href="/en/portal/volunteering"');
    expect(monday.getVolunteerShiftsForDonor).not.toHaveBeenCalled();
  });

  // Once configured, the header reads it for the card's hours and links the Volunteering tab; the
  // shifts themselves show only on that tab.
  it('puts completed hours on the card and links the Volunteering tab once configured', async () => {
    const monday = mondayWithShifts();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const volunteerColumns = {
      volunteerDonorLink: 'vol_link_col',
      volunteerHours: 'vol_hours_col',
      volunteerDate: 'vol_date_col',
      volunteerJob: 'vol_job_col',
      volunteerStatus: 'vol_status_col',
    } as never;
    const enabledConfig = { ...config, monday: { ...config.monday, volunteersBoardId: 4, columns: volunteerColumns } };
    const app = createApp(makeDeps({ monday, emailSender, config: enabledConfig }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).not.toContain('Bike Valet');
    expect(body).toContain('<dt>Hours volunteered</dt><dd>3.5</dd>');
    expect(body).toContain('href="/en/portal/volunteering#tabs"');

    const tab = await (await app.request('/en/portal/volunteering', { headers: { cookie } })).text();
    expect(tab).toContain('Bike Valet');
    expect(tab).not.toContain('Ride Marshal');
    expect(tab).toContain('aria-current="page">Volunteering</a>');
  });

  it('sends the Volunteering tab to Benefits while the feature and its links are off', async () => {
    const monday = mondayWithShifts();
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const res = await app.request('/en/portal/volunteering', { headers: { cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal');
  });
});

describe('GET /:locale/portal — events tab', () => {
  function enabledEventsConfig(): Config {
    const cfg = structuredClone(config);
    cfg.eventRegistrations.boardId = 555;
    return cfg;
  }

  it('never queries the events board while eventRegistrations.boardId is unset, and omits the Events tab', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).not.toContain('>' + t('en', 'events.tabLabel') + '<');
    expect(monday.getEventRegistrationsForDonor).not.toHaveBeenCalled();
  });

  // Event registrations show only on the Events tab.
  it('reads registrations once in the header (for Events attended), and links the Events tab once configured', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, config: enabledEventsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });
    const body = await res.text();

    expect(res.status).toBe(200);
    expect(body).toContain('href="/en/portal/events#tabs"');
    expect(monday.getEventRegistrationsForDonor).toHaveBeenCalledTimes(1);
  });

  it('logs and omits just the registrations (not the whole page) when the Monday lookup throws', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    (monday.getEventRegistrationsForDonor as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, config: enabledEventsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await app.request('/en/portal/events', { headers: { cookie } });
    const body = await res.text();
    vi.restoreAllMocks();

    expect(res.status).toBe(200);
    expect(body).not.toContain(t('en', 'events.upcomingHeading'));
    expect(body).toContain('Donor donor-1'); // the header still renders
  });
});

describe('GET /:locale/portal/activity (retired)', () => {
  it('redirects to the Events tab, signed in or not', async () => {
    const res = await createApp(makeDeps()).request('/es/portal/activity', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/es/portal/events');
  });
});

describe('GET /portal/events (bare, no locale)', () => {
  it('redirects to the default-locale Events tab instead of 404ing', async () => {
    const app = createApp(makeDeps());
    const res = await app.request('/portal/events', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/events');
  });
});

describe('portal tabs', () => {
  it('leaves Events and Volunteering out while events, volunteering and Get involved are all off', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = {
      sendLoginEmail: vi.fn().mockResolvedValue(undefined),
      sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
    };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const html = await (await app.request('/en/portal', { headers: { Cookie: cookie } })).text();
    expect(html).not.toContain('/en/portal/events');
    expect(html).not.toContain('/en/portal/volunteering');
    expect(html).toContain('href="/en/portal/giving#tabs"');
    expect(html).toContain('href="/en/portal/info#tabs"');
    const events = await app.request('/en/portal/events', { headers: { Cookie: cookie } });
    expect(events.status).toBe(302);
    expect(events.headers.get('location')).toBe('/en/portal');
  });
});

// Communication preferences: a fakeMonday whose single donor has known preference states
// (email: subscribed, SMS: subscribed, postal mail: do-not-mail) and a config with the three
// Donors-board checkbox columns configured.
function fakeMondayWithPrefs(): MondayClient {
  const monday = fakeMondayWithDonations();
  (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
    Promise.resolve({
      id,
      name: `Donor ${id}`,
      email: 'donor@example.org',
      address: '1 Old St',
      phone: '555-0100',
      preferredLanguage: '',
      emailOptOut: false,
      smsOptOut: false,
      doNotMail: true,
    })
  );
  return monday;
}

function prefsConfig(): Config {
  const cfg = structuredClone(config);
  cfg.monday.columns = {
    donorEmailConsent: 'email_consent_col',
    donorSmsOptOut: 'check_sms_opt',
    donorDoNotMail: 'check_no_mail',
  } as never;
  return cfg;
}

function prefsEmailSender() {
  return {
    sendLoginEmail: vi.fn().mockResolvedValue(undefined),
    sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined),
  };
}

describe('GET /:locale/portal/info — communication preferences section', () => {
  it('renders the preferences forms with current state when the columns are configured', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const app = createApp(makeDeps({ monday, emailSender, config: prefsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
    const html = await res.text();
    expect(html).toContain('action="/en/portal/change-request/preferences"');
    expect(html).toMatch(/name="emailOptOut" value="no"[^>]* checked/);
    expect(html).toMatch(/name="doNotMail" value="yes"[^>]* checked/);
  });

  it("shows a member's pending choice, not Monday's yet-to-catch-up value", async () => {
    const monday = fakeMondayWithPrefs(); // Monday: email subscribed, SMS subscribed, do not mail
    const emailSender = prefsEmailSender();
    const pendingSms = await sha256Hex('donor-1|smsOptOut|Opted out of SMS');
    const changeStore = fakeChangeStore({
      findRecentByDedupeHash: vi.fn(async (hash: string) => (hash === pendingSms ? { id: 5, status: 'written' as const } : null)),
    });
    const app = createApp(makeDeps({ monday, emailSender, changeStore, config: prefsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
    expect(html).toMatch(/name="smsOptOut" value="yes"[^>]* checked/);
    expect(html).toMatch(/name="emailOptOut" value="no"[^>]* checked/);
  });

  it('omits the preferences section while the columns are unconfigured', async () => {
    const monday = fakeMondayWithDonations();
    const emailSender = prefsEmailSender();
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
    expect(await res.text()).not.toContain('change-request/preferences');
  });
});

describe('POST /:locale/portal/change-request/preferences', () => {
  function postPrefs(app: ReturnType<typeof createApp>, cookie: string, fields: Record<string, string>) {
    return app.request('/en/portal/change-request/preferences', {
      method: 'POST',
      body: new URLSearchParams(fields),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    });
  }

  it('submits only the changed preferences and confirms', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const changeStore = fakeChangeStore();
    const app = createApp(makeDeps({ monday, emailSender, changeQueue, changeStore, config: prefsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await postPrefs(app, cookie, {
      donorItemId: 'donor-1',
      emailOptOut: 'yes',
      smsOptOut: 'no',
      doNotMail: 'yes',
    });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t('en', 'changeRequest.prefsReceivedHeading'));
    expect(html).not.toContain('review');
    expect(changeQueue.send).toHaveBeenCalledOnce();
    expect(changeStore.createRequest).toHaveBeenCalledWith(
      expect.objectContaining({ field: 'emailOptOut', newValue: 'Opted out of email' })
    );
  });

  it('answers the live-save script in JSON, and a stale session still as a page', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, changeQueue, config: prefsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const post = (cookieHeader: string, fields: Record<string, string>) =>
      app.request('/en/portal/change-request/preferences', {
        method: 'POST',
        body: new URLSearchParams(fields),
        headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', Cookie: cookieHeader },
      });

    const saved = await post(cookie, { donorItemId: 'donor-1', emailOptOut: 'yes', smsOptOut: 'no', doNotMail: 'yes' });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ kind: 'submitted' });
    const invalid = await post(cookie, { donorItemId: 'someone-else', emailOptOut: 'yes' });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ kind: 'invalid' });
    // No session: the sign-in redirect, which the script answers by submitting the form for real.
    const stale = await post('', { donorItemId: 'donor-1', emailOptOut: 'yes' });
    expect(stale.headers.get('Content-Type') ?? '').not.toContain('application/json');
  });

  it('reports no changes when the submitted state matches Monday', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender, changeQueue, config: prefsConfig() }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await postPrefs(app, cookie, {
      donorItemId: 'donor-1',
      emailOptOut: 'no',
      smsOptOut: 'no',
      doNotMail: 'yes',
    });

    expect(await res.text()).toContain('already match');
    expect(changeQueue.send).not.toHaveBeenCalled();
  });

  it('ignores fields whose columns are unconfigured, even if present in the body', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const cfg = prefsConfig();
    (cfg.monday.columns as unknown as Record<string, string>).donorSmsOptOut = 'REPLACE_WITH_COLUMN_ID';
    const app = createApp(makeDeps({ monday, emailSender, changeQueue, config: cfg }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await postPrefs(app, cookie, { donorItemId: 'donor-1', emailOptOut: 'no', smsOptOut: 'yes', doNotMail: 'yes' });

    expect(await res.text()).toContain('already match');
    expect(changeQueue.send).not.toHaveBeenCalled();
  });

  it('redirects to / without a session', async () => {
    const app = createApp(makeDeps({ config: prefsConfig() }));
    const res = await app.request('/en/portal/change-request/preferences', { method: 'POST', headers: SAME_ORIGIN });
    expect(res.status).toBe(302);
  });

  it('shows the unavailable state when the Change Requests board is not configured', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const cfg = prefsConfig();
    cfg.changeRequests.boardId = null;
    const app = createApp(makeDeps({ monday, emailSender, config: cfg }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await postPrefs(app, cookie, { donorItemId: 'donor-1', emailOptOut: 'yes' });
    expect(await res.text()).toContain('not available yet');
  });

  it('denies when the IP rate limiter says no', async () => {
    const monday = fakeMondayWithPrefs();
    const emailSender = prefsEmailSender();
    const permissive = makeDeps({ monday, emailSender, config: prefsConfig() });
    const loginApp = createApp(permissive);
    const cookie = await loginAndGetCookie(loginApp, emailSender, 'donor@example.org');
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const limitedApp = createApp({ ...permissive, ipLimiter });

    const res = await postPrefs(limitedApp, cookie, { donorItemId: 'donor-1', emailOptOut: 'yes' });
    expect(res.status).toBe(429);
  });
});

// Issue GL#32: the session cookie is SameSite=Lax, which rides along on form POSTs from any
// *.bikesiliconvalley.org sibling (same-site, cross-origin). Every state-changing form route must
// accept only the portal's own origin; the Monday webhook (server-to-server, no Origin) must not.
describe('CSRF', () => {
  async function loggedIn() {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const changeStore = fakeChangeStore();
    const cardTokenStore = inMemoryCardTokenStore();
    const app = createApp(makeDeps({ monday, emailSender, changeStore, cardTokenStore }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    emailSender.sendLoginEmail.mockClear();
    return { app, cookie, emailSender, changeStore, cardTokenStore };
  }

  const FORM = 'application/x-www-form-urlencoded';

  // [path, body] for every state-changing form route.
  const ROUTES: [string, Record<string, string>][] = [
    ['/', { email: 'donor@example.org' }],
    ['/logout', {}],
    ['/en/portal/change-request', { donorItemId: 'donor-1', address: '2 New Ave' }],
    ['/en/portal/change-request/preferences', { donorItemId: 'donor-1' }],
    ['/en/portal/card/donor-1/regenerate', {}],
  ];

  const HOSTILE: [string, Record<string, string>][] = [
    ['a cross-site Origin', { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }],
    ['a sibling-subdomain Origin (same-site, cross-origin)', { Origin: 'https://www.example.org', 'Sec-Fetch-Site': 'same-site' }],
    ['the portal host over plain http', { Origin: 'http://portal.example.org' }],
    ['an opaque "null" Origin', { Origin: 'null' }],
    ['neither Origin nor Sec-Fetch-Site', {}],
  ];

  describe.each(ROUTES)('POST %s', (path, body) => {
    it.each(HOSTILE)('rejects %s with 403 and no side effects', async (_label, headers) => {
      const { app, cookie, emailSender, changeStore, cardTokenStore } = await loggedIn();
      const before = await cardTokenStore.getActiveToken('donor-1');
      const res = await app.request(path, {
        method: 'POST',
        body: new URLSearchParams(body),
        headers: { ...headers, 'Content-Type': FORM, Cookie: cookie },
        redirect: 'manual',
      });
      expect(res.status).toBe(403);
      expect(emailSender.sendLoginEmail).not.toHaveBeenCalled();
      expect(changeStore.createRequest).not.toHaveBeenCalled();
      expect(await cardTokenStore.getActiveToken('donor-1')).toBe(before);
      // Session survives a forged logout.
      const stillIn = await app.request('/en/portal', { headers: { Cookie: cookie }, redirect: 'manual' });
      expect(stillIn.status).toBe(200);
    });

    it('rejects a text/plain body (the other CORS-simple form encoding) cross-site', async () => {
      const { app, cookie } = await loggedIn();
      const res = await app.request(path, {
        method: 'POST',
        body: 'email=donor@example.org',
        headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain', Cookie: cookie },
      });
      expect(res.status).toBe(403);
    });

    it('accepts the portal origin', async () => {
      const { app, cookie } = await loggedIn();
      const res = await app.request(path, {
        method: 'POST',
        body: new URLSearchParams(body),
        headers: { Origin: 'https://portal.example.org', 'Content-Type': FORM, Cookie: cookie },
        redirect: 'manual',
      });
      expect(res.status).not.toBe(403);
      expect(res.status).toBeLessThan(400);
    });

    it('accepts Sec-Fetch-Site: same-origin without an Origin header', async () => {
      const { app, cookie } = await loggedIn();
      const res = await app.request(path, {
        method: 'POST',
        body: new URLSearchParams(body),
        headers: { 'Sec-Fetch-Site': 'same-origin', 'Content-Type': FORM, Cookie: cookie },
        redirect: 'manual',
      });
      expect(res.status).toBeLessThan(400);
    });
  });

  it('renders the generic error page (not a bare 500) for a rejected POST', async () => {
    const res = await createApp(makeDeps()).request('/', {
      method: 'POST',
      body: new URLSearchParams({ email: 'donor@example.org' }),
      headers: { Origin: 'https://evil.example', 'Content-Type': FORM },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(t('en', 'error.generic'));
  });

  it('leaves the Monday webhook (server-to-server, no Origin) alone, whatever its content type', async () => {
    const app = createApp(makeDeps());
    for (const contentType of ['application/json', 'text/plain', undefined]) {
      const res = await app.request('/webhooks/monday/letters?secret=shh', {
        method: 'POST',
        headers: contentType ? { 'Content-Type': contentType } : {},
        body: JSON.stringify({ challenge: 'abc' }),
      });
      expect(res.status, String(contentType)).not.toBe(403);
    }
  });

  // Issue GL#32 review: the exemption used to be a "/webhooks/" path prefix, and the authenticated
  // routes take a wildcard :locale — so locale "webhooks" (or its percent-encoded form, which
  // Hono decodes before both the check and routing) skipped CSRF on real state-changing routes.
  describe.each([
    ['/webhooks/portal/change-request', { donorItemId: 'donor-1', address: '2 New Ave' }],
    ['/webhooks/portal/change-request/preferences', { donorItemId: 'donor-1' }],
    ['/webhooks/portal/card/donor-1/regenerate', {}],
    ['/%77ebhooks/portal/change-request', { donorItemId: 'donor-1', address: '2 New Ave' }],
    ['/%77ebhooks/portal/card/donor-1/regenerate', {}],
    ['/webhooks/monday/letters/extra', {}],
    ['/Webhooks/monday/letters', {}],
  ] as [string, Record<string, string>][])('POST %s (webhook-exemption lookalike)', (path, body) => {
    it('is rejected cross-site with no side effects', async () => {
      const { app, cookie, changeStore, cardTokenStore } = await loggedIn();
      const before = await cardTokenStore.getActiveToken('donor-1');
      const res = await app.request(path, {
        method: 'POST',
        body: new URLSearchParams(body),
        headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': FORM, Cookie: cookie },
        redirect: 'manual',
      });
      expect([403, 404]).toContain(res.status);
      expect(changeStore.createRequest).not.toHaveBeenCalled();
      expect(await cardTokenStore.getActiveToken('donor-1')).toBe(before);
    });

    it('is not served even same-origin (no such route)', async () => {
      const { app, cookie, changeStore } = await loggedIn();
      const res = await app.request(path, {
        method: 'POST',
        body: new URLSearchParams(body),
        headers: { ...SAME_ORIGIN, 'Content-Type': FORM, Cookie: cookie },
        redirect: 'manual',
      });
      expect(res.status).toBe(404);
      expect(changeStore.createRequest).not.toHaveBeenCalled();
    });
  });

  it('still runs the real Monday webhook with no Origin', async () => {
    const letterQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const monday = fakeMonday({});
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: '555', name: 'Jane', membershipStatus: 'Active', membershipTier: 'Member', totalDonated: '$50.00',
      donations: [{ date: '2025-03-01', amount: '$50.00', description: 'Donation' }],
    });
    const app = createApp(makeDeps({ letterQueue, monday }));
    const res = await app.request('/webhooks/monday/letters?secret=shh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: { type: 'update_column_value', pulseId: 555, boardId: 1 } }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: 'queued' });
    expect(letterQueue.send).toHaveBeenCalled();
  });

  it('leaves safe methods alone (the language switcher is a cross-origin-linkable GET)', async () => {
    const res = await createApp(makeDeps()).request('/lang/es?to=%2F', { headers: { Origin: 'https://evil.example' }, redirect: 'manual' });
    expect(res.status).toBe(302);
  });
});

// Issue GL#32: frame-ancestors used to be set only on the matching-gifts page, leaving the
// dashboard and its state-changing forms frameable, and there was no HSTS.
describe('unsupported :locale segments', () => {
  const GETS = [
    '/webhooks/portal',
    '/xx/portal',
    '/xx/portal/letters',
    '/xx/portal/letters/donor-1/2025',
    '/xx/portal/events',
    '/xx/portal/change-request',
    '/xx/portal/pledges',
    '/xx/portal/matching-gifts',
    '/xx/portal/card/donor-1',
    '/EN/portal',
  ];
  it.each(GETS)('GET %s is 404 even with a valid session', async (path) => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const res = await app.request(path, { headers: { Cookie: cookie }, redirect: 'manual' });
    expect(res.status).toBe(404);
  });

  // The un-prefixed back-compat redirects and every supported locale keep working.
  it.each(['/portal', '/portal/letters', '/portal/events', '/portal/change-request', '/portal/pledges', '/portal/matching-gifts', '/portal/card/donor-1'])(
    'GET %s still redirects to the default-locale page',
    async (path) => {
      const res = await createApp(makeDeps()).request(path, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toMatch(/^\/en\/portal/);
    }
  );

  it.each(SUPPORTED_LOCALES)('GET /%s/portal/matching-gifts is served', async (locale) => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    const res = await app.request(`/${locale}/portal/matching-gifts`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
  });
});

describe('security headers', () => {
  async function loggedIn() {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');
    return { app, cookie };
  }

  function expectBaseline(res: Response) {
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  }

  it.each(['/', '/health', '/verify/nope', '/lang/es', '/no-such-page'])('sets the baseline on GET %s', async (path) => {
    const res = await createApp(makeDeps()).request(path, { redirect: 'manual' });
    expectBaseline(res);
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  });

  // Keeps Cloudflare's automatic Web Analytics injection (an inline loader the CSP would block) off
  // every HTML page, with or without a Cache-Control of its own.
  it('marks HTML no-transform, keeping any Cache-Control a route set', async () => {
    const app = createApp(makeDeps());
    const login = await app.request('/');
    expect(login.headers.get('content-type')).toMatch(/^text\/html/);
    expect(login.headers.get('cache-control') ?? '').toMatch(/(^|,)\s*no-transform\s*(,|$)/);
    const callback = await app.request('/auth/callback?lang=en');
    expect(callback.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
  });

  it('leaves non-HTML responses alone', async () => {
    const res = await createApp(makeDeps()).request(PORTAL_CSS_ASSET.path);
    expect(res.headers.get('cache-control')).toBe(IMMUTABLE_CACHE_CONTROL);
  });

  it('never sends includeSubDomains or preload (single host under a shared domain)', async () => {
    const hsts = (await createApp(makeDeps()).request('/')).headers.get('strict-transport-security') ?? '';
    expect(hsts).not.toMatch(/includeSubDomains|preload/i);
  });

  it('allows only same-origin script files, and keeps the inline <style> pages rely on working', async () => {
    const res = await createApp(makeDeps()).request('/');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toMatch(/(default|style)-src|unsafe-inline/);
    // Nothing on the page needs an inline script under it.
    const html = await res.text();
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)/);
    expect(html).not.toMatch(/\son[a-z]+=/);
  });

  it('frame-protects the authenticated dashboard (card regenerate lives here)', async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request('/en/portal', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expectBaseline(res);
  });

  it('frame-protects the info door', async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expectBaseline(res);
  });

  it("does not clobber the matching-gifts search document's sandbox CSP or SAMEORIGIN framing", async () => {
    const { app, cookie } = await loggedIn();
    const res = await app.request('/en/portal/matching-gifts/search', { headers: { Cookie: cookie } });
    expect(res.headers.get('content-security-policy')).toMatch(/^sandbox /);
    expect(res.headers.get('x-frame-options')).toBe('SAMEORIGIN');
  });

  it('lets webmail clients load the email logo cross-origin', async () => {
    const res = await createApp(makeDeps()).request('/email/logo.png');
    expect(res.status).toBe(200);
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  });

  it('sets the baseline on the error page too', async () => {
    const deps = makeDeps();
    deps.sessionStore.getSession = vi.fn().mockRejectedValue(new Error('D1 down'));
    const res = await createApp(deps).request('/en/portal', { headers: { Cookie: '__Host-session=x' } });
    expect(res.status).toBe(500);
    expectBaseline(res);
  });
});

describe('write switch', () => {
  const FORM = { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' };

  function emailSender() {
    return { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
  }

  // Logs in with the switch on, then hands back the same deps with the switch in `mode` — the
  // session stays valid, as it would across a real flip.
  async function loggedInUnder(mode: WriteMode, overrides: Partial<AppDeps> = {}) {
    const sender = emailSender();
    const deps = makeDeps({ monday: fakeMondayWithDonations(), emailSender: sender, ...overrides });
    const cookie = await loginAndGetCookie(createApp(deps), sender, 'donor@example.org');
    return { deps: { ...deps, writeGate: gateFor(mode) }, cookie, sender };
  }

  it.each<WriteMode>(['hold', 'off', 'unknown'])('POST / under %s renders the unavailable page with 503 and sends no email', async (mode) => {
    const sender = emailSender();
    const attemptStore = inMemoryAttemptStore();
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const app = createApp(makeDeps({ monday, emailSender: sender, attemptStore, writeGate: gateFor(mode) }));

    const res = await app.request('/', { method: 'POST', body: new URLSearchParams({ email: 'donor@example.org' }), headers: FORM });

    expect(res.status).toBe(503);
    expect(await res.text()).toContain(t('en', 'unavailable.heading'));
    expect(sender.sendLoginEmail).not.toHaveBeenCalled();
    expect(monday.findDonorsByEmail).not.toHaveBeenCalled();
  });

  it('renders the unavailable page in the request locale', async () => {
    const app = createApp(makeDeps({ writeGate: gateFor('off') }));
    const res = await app.request('/', { method: 'POST', body: new URLSearchParams({ email: 'donor@example.org' }), headers: { ...FORM, Cookie: 'lang=es' } });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(t('es', 'unavailable.heading'));
  });

  it('keeps every GET working under off: the dashboard still renders', async () => {
    const { deps, cookie } = await loggedInUnder('off');
    const res = await createApp(deps).request('/en/portal', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Donor donor-1');
  });

  it('keeps the login page and the info door working under hold', async () => {
    const { deps, cookie } = await loggedInUnder('hold');
    const app = createApp(deps);
    expect((await app.request('/')).status).toBe(200);
    expect((await app.request('/en/portal/info', { headers: { Cookie: cookie } })).status).toBe(200);
  });

  it.each<WriteMode>(['hold', 'off', 'unknown'])('POST change-request under %s is 503 and creates no row and no message', async (mode) => {
    const changeStore = fakeChangeStore();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const { deps, cookie } = await loggedInUnder(mode, { changeStore, changeQueue });

    const res = await createApp(deps).request('/en/portal/change-request', {
      method: 'POST',
      body: new URLSearchParams({ donorItemId: 'donor-1', address: '2 New Ave' }),
      headers: { ...FORM, Cookie: cookie },
    });

    expect(res.status).toBe(503);
    expect(await res.text()).toContain(t('en', 'unavailable.heading'));
    expect(changeStore.createRequest).not.toHaveBeenCalled();
    expect(changeStore.findRecentByDedupeHash).not.toHaveBeenCalled();
    expect(changeQueue.send).not.toHaveBeenCalled();
  });

  it('POST change-request preferences under off is 503 and creates no row', async () => {
    const changeStore = fakeChangeStore();
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const { deps, cookie } = await loggedInUnder('off', { changeStore, changeQueue, config: prefsConfig(), monday: fakeMondayWithPrefs() });

    const res = await createApp(deps).request('/en/portal/change-request/preferences', {
      method: 'POST',
      body: new URLSearchParams({ donorItemId: 'donor-1', emailOptOut: 'yes' }),
      headers: { ...FORM, Cookie: cookie },
    });

    expect(res.status).toBe(503);
    expect(changeStore.createRequest).not.toHaveBeenCalled();
    expect(changeQueue.send).not.toHaveBeenCalled();
  });

  it('POST card regenerate under off is 503 and leaves the active token alone', async () => {
    const cardTokenStore = inMemoryCardTokenStore();
    const { deps, cookie } = await loggedInUnder('off', { cardTokenStore });
    const app = createApp(deps);
    await app.request('/en/portal', { headers: { Cookie: cookie } });
    const before = await cardTokenStore.getActiveToken('donor-1');
    expect(before).not.toBeNull();

    const res = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });

    expect(res.status).toBe(503);
    expect(await cardTokenStore.getActiveToken('donor-1')).toBe(before);
  });

  it('POST /logout stays live under off', async () => {
    const sessionStore = inMemorySessionStore();
    const { deps, cookie } = await loggedInUnder('off', { sessionStore });
    const app = createApp(deps);

    const res = await app.request('/logout', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });

    expect(res.status).toBe(302);
    expect((await app.request('/en/portal', { headers: { Cookie: cookie } })).headers.get('location')).toBe('/');
  });

  it('POST /auth/callback stays live under hold', async () => {
    const sender = emailSender();
    const deps = makeDeps({ monday: fakeMondayWithDonations(), emailSender: sender });
    const live = createApp(deps);
    await live.request('/', { method: 'POST', body: new URLSearchParams({ email: 'donor@example.org' }), headers: FORM });
    const token = extractToken(sender.sendLoginEmail.mock.calls[0]![0].loginUrl);

    const res = await completeLogin(createApp({ ...deps, writeGate: gateFor('hold') }), { token });

    expect(res.status).toBe(303);
    expect(res.headers.get('set-cookie')).toContain('session=');
  });

  describe('POST /webhooks/monday/letters', () => {
    const EVENT = { event: { type: 'update_column_value', pulseId: 555, boardId: 1 } };

    function mondayWithGift() {
      const monday = fakeMonday({});
      (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: '555', name: 'Jane', membershipStatus: 'Active', membershipTier: 'Champion', totalDonated: '$50.00',
        donations: [{ date: '2025-03-01', amount: '$50.00', description: 'Donation' }],
      });
      return monday;
    }

    function post(mode: WriteMode, overrides: Partial<AppDeps>, body: unknown = EVENT) {
      const app = createApp(makeDeps({ monday: mondayWithGift(), writeGate: gateFor(mode), ...overrides }));
      return app.request('/webhooks/monday/letters?secret=shh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    }

    it('under off logs a skip, returns 200 and creates no letter_sends row', async () => {
      const letterSendStore = fakeLetterSendStore();
      const letterQueue = { send: vi.fn().mockResolvedValue(undefined) };
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      const res = await post('off', { letterSendStore, letterQueue });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, result: 'dropped' });
      expect(letterSendStore.createQueued).not.toHaveBeenCalled();
      expect(letterSendStore.findByDonorYear).not.toHaveBeenCalled();
      expect(letterSendStore.requeue).not.toHaveBeenCalled();
      expect(letterQueue.send).not.toHaveBeenCalled();
      const skip = log.mock.calls.map((c) => String(c[0])).find((line) => line.includes('"writeSwitch":"skipped"'));
      expect(skip).toBeDefined();
      expect(JSON.parse(skip!)).toMatchObject({ worker: 'member-portal', mode: 'off', operation: 'triggerLetterSend' });
      log.mockRestore();
    });

    it('under hold creates the row and enqueues as normal (the queue is paused)', async () => {
      const letterSendStore = fakeLetterSendStore();
      const letterQueue = { send: vi.fn().mockResolvedValue(undefined) };

      const res = await post('hold', { letterSendStore, letterQueue });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, result: 'queued' });
      expect(letterSendStore.createQueued).toHaveBeenCalledWith(expect.objectContaining({ donorItemId: '555', year: 2025 }));
      expect(letterQueue.send).toHaveBeenCalledWith({ sendId: 42 });
    });

    it('under unknown returns 503 and creates no row', async () => {
      const letterSendStore = fakeLetterSendStore();
      const letterQueue = { send: vi.fn().mockResolvedValue(undefined) };

      const res = await post('unknown', { letterSendStore, letterQueue });

      expect(res.status).toBe(503);
      expect(letterSendStore.createQueued).not.toHaveBeenCalled();
      expect(letterQueue.send).not.toHaveBeenCalled();
    });

    it('still checks the secret and echoes the challenge under off', async () => {
      const app = createApp(makeDeps({ writeGate: gateFor('off') }));
      const bad = await app.request('/webhooks/monday/letters', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(bad.status).toBe(401);
      const res = await post('off', {}, { challenge: 'abc' });
      expect(await res.json()).toEqual({ challenge: 'abc' });
    });
  });
});

describe('GET /:locale/portal — home page', () => {
  it('renders Benefits: card, greeting and tab bar', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'donor@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain('Hi Donor');
    expect(html).toContain('class="member-card"');
    expect(html).toContain('<a class="portal-tab" href="/en/portal#tabs" aria-current="page">Benefits</a>');
    expect(html).toContain('<a class="portal-tab" href="/en/portal/info#tabs">Profile</a>');
    expect(html).toContain('<title>Your Member Portal — SVBC Member Portal</title>');
    expect(html).not.toContain('class="tabs"');
    expect(monday.getEventRegistrationsForDonor).not.toHaveBeenCalled();
    expect(monday.getVolunteerShiftsForDonor).not.toHaveBeenCalled();
  });

  // Review Focus #3: one household member failed to load.
  it("shows the note and only the loaded person's state when one household record failed", async () => {
    const monday = fakeMonday({
      'home@example.org': [
        { id: 'donor-1', name: 'Jane' },
        { id: 'donor-2', name: 'Joe' },
      ],
    });
    (monday.getMemberPortalData as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
      id === 'donor-2'
        ? Promise.reject(new Error('monday: HTTP 500'))
        : Promise.resolve({
            id,
            name: 'Jane Rivera',
            membershipStatus: 'Lapsed',
            membershipTier: 'Member',
            totalDonated: '0',
            donations: [],
            membershipExpiry: '2026-07-31',
            memberSince: '',
            memberType: '',
          })
    );
    const emailSender = { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(makeDeps({ monday, emailSender }));
    const cookie = await loginAndGetCookie(app, emailSender, 'home@example.org');

    const res = await app.request('/en/portal', { headers: { cookie } });

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(t('en', 'portal.someRecordsUnavailable'));
    expect(html).toContain('Jane');
    expect(html).not.toContain('Joe');
    // Still a household: the viewer may be Joe, so the button can't promise to renew Jane.
    expect(html).toContain('Jane&#39;s membership ended Jul 31, 2026.');
    expect((html.match(/class="cta-button/g) ?? []).length).toBe(1);
    expect(html).toContain(`>${t('en', 'home.renewAny')}</a>`);
    expect(html).not.toContain('Renew your membership');
    expect(html).toContain(escapeHtml(t('en', 'home.renewEachNote')));
    expect(html).not.toContain('home-person-action');
  });
});

describe('doors', () => {
  function sender() {
    return { sendLoginEmail: vi.fn().mockResolvedValue(undefined), sendLetterReadyEmail: vi.fn().mockResolvedValue(undefined), sendOrgStatementReadyEmail: vi.fn().mockResolvedValue(undefined) };
  }

  // Every door-backed feature on: donation history visible, events and volunteering configured,
  // Get involved links, impact statements.
  function allOnConfig(): Config {
    const cfg = structuredClone(config);
    cfg.donations.historyVisibleFromISO = '2020-01-01';
    cfg.eventRegistrations.boardId = 555;
    cfg.monday.volunteersBoardId = 4;
    cfg.monday.columns = {
      volunteerDonorLink: 'vol_link_col',
      volunteerHours: 'vol_hours_col',
      volunteerDate: 'vol_date_col',
      volunteerJob: 'vol_job_col',
      volunteerStatus: 'vol_status_col',
    } as never;
    cfg.getInvolved.links = [{ category: 'civic', label: 'San José BPAC', url: 'https://sj.example/bpac' }];
    cfg.impact.statementsByYear = { '2025': { en: ['Taught bike safety to 4,200 students'] } };
    return cfg;
  }

  async function signedIn(overrides: Partial<AppDeps> = {}, email = 'donor@example.org') {
    const emailSender = sender();
    const app = createApp(makeDeps({ emailSender, ...overrides }));
    const cookie = await loginAndGetCookie(app, emailSender, email);
    return { app, cookie };
  }

  it.each(['giving', 'events', 'volunteering', 'info'])('signed out, GET /en/portal/%s returns to it after sign-in', async (door) => {
    const res = await createApp(makeDeps()).request(`/en/portal/${door}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/?next=%2Fen%2Fportal%2F${door}`);
  });

  it.each([
    ['/en/portal/card', '/en/portal'],
    ['/en/portal/card/123', '/en/portal'],
    ['/en/portal/activity', '/en/portal/events'],
    ['/en/portal/letters', '/en/portal/giving#tax-letters'],
  ])('redirects the retired %s to %s, signed in or not', async (from, to) => {
    const res = await createApp(makeDeps()).request(from, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(to);
  });

  it('redirects an old card link to Benefits', async () => {
    const res = await createApp(makeDeps()).request('/en/portal/card/123', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal');
  });

  it('renders every tab, no-store, with the card on top and the right tab marked, every feature on', async () => {
    const monday = fakeMondayWithDonations();
    const { app, cookie } = await signedIn({ monday, config: allOnConfig() });
    const tabs = [
      ['/en/portal', 'Benefits'],
      ['/en/portal/giving', 'Your giving'],
      ['/en/portal/events', 'Events'],
      ['/en/portal/volunteering', 'Volunteering'],
      ['/en/portal/info', 'Profile'],
    ];
    for (const [path, label] of tabs) {
      const res = await app.request(path!, { headers: { Cookie: cookie } });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('cache-control'), path).toBe('private, no-store, max-age=0, no-transform');
      const html = await res.text();
      expect(html, path).toContain(`href="${path}#tabs" aria-current="page">${label}</a>`);
      expect(html.indexOf('class="member-card"'), path).toBeLessThan(html.indexOf('class="portal-tabs"'));
      expect(html, path).not.toContain('type="radio"');
    }
  });

  describe('GET /:locale/portal/info', () => {
    // Jordan and Sam share family@example.org as Household Email; each has a Personal Email.
    const ADDRESSES: Record<string, { personal: string; household: string; personalConsent: string; householdConsent: string }> = {
      jordan: { personal: 'jordan@example.org', household: 'family@example.org', personalConsent: 'Cleaned', householdConsent: 'Subscribed' },
      sam: { personal: 'sam@example.org', household: 'family@example.org', personalConsent: 'Subscribed', householdConsent: 'Unsubscribed' },
    };

    function householdMonday(email: string) {
      const monday = fakeMonday({ [email]: [{ id: 'jordan', name: 'Jordan' }, { id: 'sam', name: 'Sam' }] });
      (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
        Promise.resolve({ id, name: id === 'jordan' ? 'Jordan Lee' : 'Sam Lee', email: ADDRESSES[id]!.personal, address: '1 Shared Rd', phone: '', preferredLanguage: '', employer: '' })
      );
      (monday.getDonorEmails as ReturnType<typeof vi.fn>).mockImplementation((id: string) => Promise.resolve(ADDRESSES[id]));
      return monday;
    }

    it('shows the change form, then one person their addresses with labels as text', async () => {
      const monday = fakeMonday({ 'jordan@example.org': [{ id: 'jordan', name: 'Jordan' }] });
      (monday.getDonorEmails as ReturnType<typeof vi.fn>).mockResolvedValue(ADDRESSES.jordan);
      const verifiedEmailStore = {
        recordVerified: vi.fn().mockResolvedValue(undefined),
        verifiedFor: vi.fn().mockResolvedValue(new Set([`${await sha256Hex('family@example.org')}:jordan`])),
      };
      const { app, cookie } = await signedIn({ monday, verifiedEmailStore }, 'jordan@example.org');

      const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
      const html = await res.text();
      expect(html).toContain(`<title>${escapeHtml(t('en', 'tabs.profile'))} — ${t('en', 'site.title')}</title>`);
      expect(html).toContain('aria-current="page">Profile</a>');
      expect(html).toContain('action="/en/portal/change-request"');
      const form = html.indexOf('action="/en/portal/change-request"');
      const list = html.indexOf('class="email-list"');
      expect(form).toBeGreaterThan(-1);
      expect(list).toBeGreaterThan(form);
      expect(html).toContain('jordan@example.org');
      expect(html).toContain('family@example.org');
      expect(html).toContain(`>${t('en', 'info.labelBounced')}<`);
      expect(html).toContain(`>${t('en', 'info.labelVerified')}<`);
      expect(verifiedEmailStore.verifiedFor).toHaveBeenCalledWith(['jordan']);
    });

    it("shows a household signed in by the shared Household Email that address under each person, and no one's Personal Email", async () => {
      const { app, cookie } = await signedIn({ monday: householdMonday('family@example.org') }, 'family@example.org');

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      expect(html.match(/family@example\.org/g)?.length).toBe(2);
      expect(html).toContain('<h3>Jordan Lee</h3>');
      expect(html).toContain('<h3>Sam Lee</h3>');
      expect(html).not.toContain('jordan@example.org');
      expect(html).not.toContain('sam@example.org');
    });

    it("shows a household signed in by Jordan's Personal Email Jordan's addresses only, under Jordan", async () => {
      const monday = householdMonday('jordan@example.org');
      const { app, cookie } = await signedIn({ monday }, 'jordan@example.org');

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      const emails = html.slice(html.indexOf('class="email-list"'));
      expect(emails).toContain('jordan@example.org');
      // Jordan's own Household Email, once, under Jordan; nothing of Sam's.
      expect(emails.match(/family@example\.org/g)?.length).toBe(1);
      const emailSection = html.slice(html.indexOf('class="info-emails"'));
      expect(emailSection).toContain('<h3>Jordan Lee</h3>');
      expect(emailSection).not.toContain('<h3>Sam Lee</h3>');
      expect(html).not.toContain('sam@example.org');
    });

    it('shows one person signed in by their Household Email only that address', async () => {
      const monday = fakeMonday({ 'family@example.org': [{ id: 'jordan', name: 'Jordan' }] });
      (monday.getDonorEmails as ReturnType<typeof vi.fn>).mockResolvedValue(ADDRESSES.jordan);
      const { app, cookie } = await signedIn({ monday }, 'family@example.org');

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      expect(html.slice(html.indexOf('class="email-list"'))).toContain('family@example.org');
      expect(html).not.toContain('jordan@example.org');
    });

    it('matches a stored address in mixed case with surrounding space to the sign-in address', async () => {
      const monday = fakeMonday({ 'jordan@example.org': [{ id: 'jordan', name: 'Jordan' }] });
      (monday.getDonorEmails as ReturnType<typeof vi.fn>).mockResolvedValue({ ...ADDRESSES.jordan, personal: '  Jordan@Example.ORG ' });
      const { app, cookie } = await signedIn({ monday }, 'jordan@example.org');

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      const emails = html.slice(html.indexOf('class="email-list"'));
      expect(emails).toContain('Jordan@Example.ORG');
      expect(emails).toContain('family@example.org');
    });

    it('shows a one-person session with no sign-in address no addresses, just the note', async () => {
      const deps = makeDeps({ monday: householdMonday('family@example.org') });
      await deps.sessionStore.createSession({
        sessionHash: await sha256Hex('letter-session-one'),
        donorItemIds: ['jordan'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        emailHash: null,
        orgGrants: [],
      });
      const app = createApp(deps);

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: '__Host-session=letter-session-one' } })).text();
      expect(html).toContain(escapeHtml(t('en', 'info.emailsHiddenNoAddress')));
      expect(html).not.toContain('@example.org');
      expect(deps.monday.getDonorEmails).not.toHaveBeenCalled();
    });

    // Review Focus #1: a letter-ready link (or a pre-0008 session) doesn't know its address.
    it('shows a household session with no sign-in address no addresses, just the one-line note', async () => {
      const deps = makeDeps({ monday: householdMonday('family@example.org') });
      await deps.sessionStore.createSession({
        sessionHash: await sha256Hex('letter-session'),
        donorItemIds: ['jordan', 'sam'],
        expiresAt: '2099-01-01T00:00:00.000Z',
        emailHash: null,
        orgGrants: [],
      });
      const app = createApp(deps);

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: '__Host-session=letter-session' } })).text();
      expect(html).toContain(escapeHtml(t('en', 'info.emailsHiddenNoAddress')));
      expect(html).not.toContain('@example.org');
      expect(deps.monday.getDonorEmails).not.toHaveBeenCalled();
    });

    it('still shows the form when the address read fails, with the some-records note', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      (monday.getDonorEmails as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
      const { app, cookie } = await signedIn({ monday });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const res = await app.request('/en/portal/info', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('action="/en/portal/change-request"');
      expect(html).toContain(t('en', 'portal.someRecordsUnavailable'));
      expect(html).not.toContain('class="email-list"');
      vi.restoreAllMocks();
    });

    it('still shows the addresses when change requests are off', async () => {
      const gated = structuredClone(config);
      gated.changeRequests.boardId = null;
      const { app, cookie } = await signedIn({ monday: fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] }), config: gated });

      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      expect(html).toContain(escapeHtml(t('en', 'changeRequest.unavailableBody')));
      expect(html).not.toContain('action="/en/portal/change-request"');
      expect(html).toContain('donor@example.org');
      expect(html).toContain(`>${t('en', 'info.labelSubscribed')}<`);
    });

    it.each(['/en/portal/change-request', '/en/portal/change-request?field=employer'])('redirects the old %s to the info door, keeping the query', async (path) => {
      const res = await createApp(makeDeps()).request(path, { redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe(path.replace('/change-request', '/info'));
    });
  });

  describe('GET /:locale/portal (Benefits)', () => {
    it('shows the card with its QR in the header, then the discount list, and no regenerate form', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      (monday.getDiscountOrganizations as ReturnType<typeof vi.fn>).mockResolvedValue([{ name: 'Local Bikes', discountOffered: '10% off' }]);
      const { app, cookie } = await signedIn({ monday });

      const res = await app.request('/es/portal', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(`<title>${escapeHtml(t('es', 'title.portal'))} — ${t('es', 'site.title')}</title>`);
      expect(html).toContain('class="member-card"');
      expect(html).toContain('class="member-card-qr"');
      expect(html).not.toContain('/regenerate"');
      // A skip link leads to main, which takes focus.
      expect(html).toContain(`<a class="skip-link" href="#main">${t('es', 'a11y.skipToContent')}</a>`);
      expect(html).toContain('<main id="main" tabindex="-1">');
      expect(html).toContain('<li>Local Bikes: 10% off</li>');
      expect(html.indexOf('class="member-card"')).toBeLessThan(html.indexOf('<li>Local Bikes'));
      expect(monday.getMemberPortalData).toHaveBeenCalledWith('donor-1', { includeDonations: false });
    });

    it('still shows the cards when the discount read fails', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      (monday.getDiscountOrganizations as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
      const { app, cookie } = await signedIn({ monday });

      const res = await app.request('/en/portal', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('class="member-card"');
      expect(html).not.toContain(t('en', 'portal.discountsHeading'));
    });

    it('hides the cards and regenerate form while the card feature is off, keeping the discount list', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      (monday.getDiscountOrganizations as ReturnType<typeof vi.fn>).mockResolvedValue([{ name: 'Local Bikes', discountOffered: '10% off' }]);
      const gated = structuredClone(config);
      gated.monday.columns.membershipExpiry = 'REPLACE_WITH_COLUMN_ID';
      const { app, cookie } = await signedIn({ monday, config: gated });

      const html = await (await app.request('/en/portal', { headers: { Cookie: cookie } })).text();
      expect(html).not.toContain('class="member-card"');
      expect(html).not.toContain('/regenerate"');
      expect(html).toContain('<li>Local Bikes: 10% off</li>');
    });

    it('puts the regenerate form on Profile, after the email addresses', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      const { app, cookie } = await signedIn({ monday });
      const html = await (await app.request('/es/portal/info', { headers: { Cookie: cookie } })).text();
      expect(html).toContain('action="/es/portal/card/donor-1/regenerate"');
      expect(html).toContain(t('es', 'card.newCodeIntro'));
      expect(html.indexOf('class="portal-panel"')).toBeLessThan(html.indexOf('/regenerate"'));
    });

    it('renders the change-request dialog open for ?change=1, the no-script path', async () => {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      const { app, cookie } = await signedIn({ monday });
      expect(await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text()).not.toContain('data-open-on-load');
      expect(await (await app.request('/en/portal/info?change=1', { headers: { Cookie: cookie } })).text()).toContain('data-open-on-load');
    });

    it('lands on Profile after a regenerate, showing the new code', async () => {
      const monday = fakeMondayWithDonations();
      const cardTokenStore = inMemoryCardTokenStore();
      const { app, cookie } = await signedIn({ monday, cardTokenStore });
      await app.request('/en/portal', { headers: { Cookie: cookie } });
      const oldToken = await cardTokenStore.getActiveToken('donor-1');

      const res = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie }, redirect: 'manual' });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/en/portal/info');
      const newToken = await cardTokenStore.getActiveToken('donor-1');
      expect(newToken).not.toBe(oldToken);
      const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
      expect(html).toContain('class="member-card"');
      expect(await cardTokenStore.getActiveToken('donor-1')).toBe(newToken);
    });
  });

  describe('GET /:locale/portal/giving', () => {
    it('shows the donation table, total, impact, Funraise, pledges and matching-gifts links once history is visible', async () => {
      const monday = fakeMondayWithDonations();
      const { app, cookie } = await signedIn({ monday, config: allOnConfig() });

      const res = await app.request('/en/portal/giving', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<td>Donation</td>');
      expect(html).toContain('$40.00');
      expect(html).toContain(t('en', 'portal.totalLabel'));
      expect(html).toContain('<li>Taught bike safety to 4,200 students</li>');
      expect(html).toContain('href="https://example.funraise.org/account"');
      expect(html).toContain('href="/en/portal/pledges"');
      expect(html).toContain('href="/en/portal/matching-gifts"');
      expect(html).toContain('<section id="tax-letters">');
      // One read serves the header's total and the tab's table.
      expect(monday.getMemberPortalData).toHaveBeenCalledWith('donor-1', { includeDonations: true });
    });

    it('hides donation history and impact until donations.historyVisibleFromISO, then shows them', async () => {
      const monday = fakeMondayWithDonations();
      const gated = allOnConfig();
      gated.donations.historyVisibleFromISO = '2027-01-01'; // the deps clock is 2026-08-22
      const before = await signedIn({ monday, config: gated });
      const hidden = await (await before.app.request('/en/portal/giving', { headers: { Cookie: before.cookie } })).text();
      expect(hidden).not.toContain('$40.00');
      expect(hidden).not.toContain('<td>Donation</td>');
      expect(hidden).not.toContain('Taught bike safety to 4,200 students');
      expect(hidden).toContain('href="/en/portal/matching-gifts"');
      expect(monday.getMemberPortalData).toHaveBeenLastCalledWith('donor-1', { includeDonations: false });

      const after = await signedIn({ monday, config: gated, now: () => new Date('2027-01-01T08:00:00.000Z') /* midnight in San José */ });
      const shown = await (await after.app.request('/en/portal/giving', { headers: { Cookie: after.cookie } })).text();
      expect(shown).toContain('$40.00');
      expect(shown).toContain('<td>Donation</td>');
      expect(shown).toContain('<li>Taught bike safety to 4,200 students</li>');
    });

    it('groups a household under names and notes a record that failed to load', async () => {
      const monday = fakeMonday({
        'home@example.org': [
          { id: 'donor-1', name: 'Jane' },
          { id: 'donor-2', name: 'Joe' },
          { id: 'donor-3', name: 'Kim' },
        ],
      });
      const base = monday.getMemberPortalData.bind(monday);
      monday.getMemberPortalData = vi.fn((id: string, opts?: { includeDonations?: boolean }) =>
        id === 'donor-3' ? Promise.reject(new Error('monday: HTTP 500')) : base(id, opts)
      ) as MondayClient['getMemberPortalData'];
      const { app, cookie } = await signedIn({ monday, config: allOnConfig() }, 'home@example.org');

      const res = await app.request('/en/portal/giving', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<h2>Donor donor-1</h2>');
      expect(html).toContain('<h2>Donor donor-2</h2>');
      expect(html).toContain(t('en', 'portal.someRecordsUnavailable'));
    });
  });

  describe('GET /:locale/portal/events and /volunteering', () => {
    function mondayWithActivity(): MondayClient {
      const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
      (monday.getDonorNames as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'donor-1', name: 'Jane' }]);
      (monday.getEventRegistrationsForDonor as ReturnType<typeof vi.fn>).mockResolvedValue([
        { registrationName: 'reg-1', eventName: 'Fall Gala', eventDate: '2026-10-03', attended: false },
        { registrationName: 'reg-2', eventName: 'Spring Ride', eventDate: '2026-03-01', attended: true },
      ]);
      (monday.getVolunteerShiftsForDonor as ReturnType<typeof vi.fn>).mockResolvedValue([
        { date: '2026-03-05', hours: '3.5', job: 'Bike Valet', status: 'Completed' },
        { date: '2026-02-01', hours: '4', job: 'Ride Marshal', status: 'No-Show' },
      ]);
      return monday;
    }

    it('Events shows upcoming and past registrations and the meeting links, not volunteer shifts', async () => {
      const monday = mondayWithActivity();
      const { app, cookie } = await signedIn({ monday, config: allOnConfig() });

      const res = await app.request('/en/portal/events', { headers: { Cookie: cookie } });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain(t('en', 'events.upcomingHeading'));
      expect(html).toContain('Fall Gala');
      expect(html).toContain(t('en', 'events.pastHeading'));
      expect(html).toContain('Spring Ride');
      expect(html).not.toContain('Bike Valet');
      expect(html).toContain('href="https://sj.example/bpac"');
      // The query is scoped to the session's donor item, never a client-supplied id.
      expect(monday.getEventRegistrationsForDonor).toHaveBeenCalledWith(expect.objectContaining({ donorItemId: 'donor-1', boardId: 555 }));
    });

    it('Volunteering shows completed shifts (no total line), not registrations', async () => {
      const monday = mondayWithActivity();
      const { app, cookie } = await signedIn({ monday, config: allOnConfig() });

      const html = await (await app.request('/en/portal/volunteering', { headers: { Cookie: cookie } })).text();
      expect(html).toContain('Bike Valet');
      expect(html).not.toContain('Total volunteer hours');
      // completedStatuses: ['Completed'] in the fixture — the No-Show shift must not render.
      expect(html).not.toContain('Ride Marshal');
      expect(html).not.toContain('Fall Gala');
      // The header reads registrations once, for Events attended; the tab doesn't show them.
      expect(monday.getEventRegistrationsForDonor).toHaveBeenCalledTimes(1);
    });

    it('Events still renders Get involved when the events read fails', async () => {
      const monday = mondayWithActivity();
      (monday.getEventRegistrationsForDonor as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
      const { app, cookie } = await signedIn({ monday, config: allOnConfig() });
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const res = await app.request('/en/portal/events', { headers: { Cookie: cookie } });
      vi.restoreAllMocks();
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('Fall Gala');
      expect(html).toContain('href="https://sj.example/bpac"');
    });

    it('never queries the events or Volunteers boards while those features are off', async () => {
      const monday = mondayWithActivity();
      const { app, cookie } = await signedIn({ monday });

      await app.request('/en/portal', { headers: { Cookie: cookie } });
      expect((await app.request('/en/portal/events', { headers: { Cookie: cookie } })).status).toBe(302);
      expect(monday.getEventRegistrationsForDonor).not.toHaveBeenCalled();
      expect(monday.getVolunteerShiftsForDonor).not.toHaveBeenCalled();
    });
  });
});

describe('organizations on the home page', () => {
  function orgConfig(): Config {
    const cfg = structuredClone(config);
    cfg.monday.organizationsBoardId = 77;
    cfg.changeRequests.employer = {
      affiliationsBoardId: 555,
      affiliationColumns: { personLink: 'p', organizationLink: 'o', status: 's', primary: 'x' },
      currentStatusLabel: 'Current',
      personAffiliationsLink: 'pa',
    };
    cfg.organizations.portalAccessColumn = 'check_portal';
    return cfg;
  }
  const grant: OrgGrant = { orgItemId: 'org-1', affiliationItemId: 'aff-1', via: 'workEmail', personItemId: null };

  async function withSession(donorItemIds: string[], orgGrants: OrgGrant[], overrides: Partial<AppDeps> = {}) {
    const deps = makeDeps({ config: orgConfig(), ...overrides });
    // The home page re-checks each grant live: the Affiliation still grants access, and its Work
    // Email is still the address this session signed in with.
    Object.assign(deps.monday, {
      getAffiliation: vi.fn(async () => ({ id: 'aff-1', personItemId: null, organizationId: 'org-1', statusLabel: 'Current', portalAccess: true, workEmail: 'rep@acme.test' })),
    });
    await deps.sessionStore.createSession({
      sessionHash: await sha256Hex('org-session'),
      donorItemIds,
      expiresAt: '2099-01-01T00:00:00.000Z',
      emailHash: await sha256Hex('rep@acme.test'),
      orgGrants,
    });
    return { deps, app: createApp(deps), headers: { Cookie: '__Host-session=org-session' } };
  }

  it('lists the organization with its name and a link for a person with a grant', async () => {
    const monday = fakeMondayWithDonations();
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'org-1', name: 'Acme Bikes' }]);
    const { app, headers } = await withSession(['donor-1'], [grant], { monday });
    const html = await (await app.request('/en/portal', { headers })).text();
    expect(html).toContain('You manage');
    expect(html).toContain('Acme Bikes');
    expect(html).toContain('href="/en/portal/org/org-1"');
    expect(html).toContain('home-doors');
  });

  it('shows only the section for a session with no people', async () => {
    const monday = fakeMondayWithDonations();
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'org-1', name: 'Acme Bikes' }]);
    const { app, headers } = await withSession([], [grant], { monday });
    const res = await app.request('/en/portal', { headers });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Acme Bikes');
    expect(html).not.toContain('home-greeting');
    expect(html).not.toContain('home-person');
    expect(html).not.toContain('aria-label="Your portal"');
  });

  it('falls back to the unnamed copy when the names read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const monday = fakeMondayWithDonations();
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const { app, headers } = await withSession([], [grant], { monday });
    const html = await (await app.request('/en/portal', { headers })).text();
    expect(html).toContain(t('en', 'orgs.unnamed'));
    vi.restoreAllMocks();
  });

  it('hides the organization once Portal access is unticked, without waiting for the session to end', async () => {
    const monday = fakeMondayWithDonations();
    (monday.getDonorNames as ReturnType<typeof vi.fn>).mockResolvedValue([{ id: 'org-1', name: 'Acme Bikes' }]);
    const { app, headers, deps } = await withSession(['donor-1'], [grant], { monday });
    Object.assign(deps.monday, {
      getAffiliation: vi.fn(async () => ({ id: 'aff-1', personItemId: null, organizationId: 'org-1', statusLabel: 'Current', portalAccess: false, workEmail: 'rep@acme.test' })),
    });
    const html = await (await app.request('/en/portal', { headers })).text();
    expect(html).not.toContain('You manage');
    expect(html).not.toContain('Acme Bikes');
    expect(monday.getDonorNames).not.toHaveBeenCalled();
  });

  it('renders home as before for a person with no grants, reading no names', async () => {
    const monday = fakeMondayWithDonations();
    const { app, headers } = await withSession(['donor-1'], [], { monday });
    const html = await (await app.request('/en/portal', { headers })).text();
    expect(html).not.toContain('You manage');
    expect(monday.getDonorNames).not.toHaveBeenCalled();
  });

  it('ignores grants while the gate is off', async () => {
    const monday = fakeMondayWithDonations();
    const { app, headers } = await withSession(['donor-1'], [grant], { monday, config: structuredClone(config) });
    const html = await (await app.request('/en/portal', { headers })).text();
    expect(html).not.toContain('You manage');
    expect(monday.getDonorNames).not.toHaveBeenCalled();
  });

  it.each(['giving', 'events', 'volunteering', 'letters/donor-1/2026', 'info', 'pledges', 'matching-gifts'])(
    'sends a session with no people from /en/portal/%s to home',
    async (path) => {
      const { app, headers } = await withSession([], [grant]);
      const res = await app.request(`/en/portal/${path}`, { headers });
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/en/portal');
    }
  );

  it('sends a session with no people posting a card regenerate to home', async () => {
    const { app, headers } = await withSession([], [grant]);
    const res = await app.request('/en/portal/card/donor-1/regenerate', { method: 'POST', headers: { ...headers, ...SAME_ORIGIN } });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal');
  });
});

describe('organization page and year-end statement', () => {
  const WORK_EMAIL = 'rep@acme.example';
  const SECRET_EMPLOYEE = 'Zelda Employee-Secret';
  const grant: OrgGrant = { orgItemId: 'org-1', affiliationItemId: 'aff-1', via: 'workEmail', personItemId: null };
  const gifts = [
    { itemId: 'g1', date: '2025-03-01', amount: '$100.00', giftType: 'Donation', description: 'Spring gift' },
    { itemId: 'g2', date: '2025-05-01', amount: '$500.00', giftType: 'Sponsorship', description: 'XX' },
    { itemId: 'g3', date: '2026-02-01', amount: '$40.00', giftType: 'Donation', description: 'This year' },
  ];
  const matches = [{ itemId: 'm1', date: '2025-04-01', amount: '$25.00', giftType: 'Matching', description: SECRET_EMPLOYEE }];

  function orgConfig(opts: { ack?: boolean; history?: boolean } = {}): Config {
    const cfg = structuredClone(config);
    cfg.monday.organizationsBoardId = 77;
    cfg.changeRequests.employer = {
      affiliationsBoardId: 555,
      affiliationColumns: { personLink: 'p', organizationLink: 'o', status: 's', primary: 'x' },
      currentStatusLabel: 'Current',
      personAffiliationsLink: 'pa',
    };
    cfg.organizations.portalAccessColumn = 'check_portal';
    cfg.organizations.acknowledgmentSignedOff = opts.ack ?? false;
    cfg.taxLetter.excludedGiftTypes = ['Sponsorship'];
    cfg.donations.historyVisibleFromISO = opts.history === false ? null : '2020-01-01';
    return cfg;
  }

  function orgMonday(overrides: Record<string, unknown> = {}): MondayClient {
    const monday = fakeMonday({});
    Object.assign(monday, {
      getAffiliation: vi.fn().mockResolvedValue({
        id: 'aff-1', personItemId: null, organizationId: 'org-1', statusLabel: 'Current', portalAccess: true, workEmail: WORK_EMAIL,
      }),
      getOrganization: vi.fn().mockResolvedValue({ id: 'org-1', name: 'Acme Bikes', address: '1 Main St' }),
      getOrganizationGifts: vi.fn().mockResolvedValue(gifts),
      getOrganizationMatches: vi.fn().mockResolvedValue(matches),
      ...overrides,
    });
    return monday;
  }

  async function withSession(opts: { grants?: OrgGrant[]; donorItemIds?: string[]; monday?: MondayClient; cfg?: Config } = {}) {
    const deps = makeDeps({ config: opts.cfg ?? orgConfig(), monday: opts.monday ?? orgMonday() });
    await deps.sessionStore.createSession({
      sessionHash: await sha256Hex('org-page-session'),
      donorItemIds: opts.donorItemIds ?? [],
      expiresAt: '2099-01-01T00:00:00.000Z',
      emailHash: await sha256Hex(WORK_EMAIL),
      orgGrants: opts.grants ?? [grant],
    });
    return { deps, app: createApp(deps), headers: { Cookie: '__Host-session=org-page-session' } };
  }

  it('shows a granted rep the name, gifts with Gift Type, employee match and statement links', async () => {
    const { app, headers } = await withSession();
    const res = await app.request('/en/portal/org/org-1', { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0, no-transform');
    const html = await res.text();
    expect(html).toContain('Acme Bikes');
    expect(html).toContain('Sponsorship');
        expect(html).toContain('Employee match');
    expect(html).toContain('href="/en/portal/org/org-1/statement/2025"');
    expect(html).not.toContain('statement/2026');
    expect(html).not.toContain(SECRET_EMPLOYEE);
  });

  it('sends a signed-out visitor to sign-in with next=', async () => {
    const { app } = await withSession();
    const res = await app.request('/en/portal/org/org-1', { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/?next=${encodeURIComponent('/en/portal/org/org-1')}`);
    const res2 = await app.request('/en/portal/org/org-1/statement/2025', { redirect: 'manual' });
    expect(res2.headers.get('location')).toBe(`/?next=${encodeURIComponent('/en/portal/org/org-1/statement/2025')}`);
  });

  it('answers every refusal with the same 404 and reads no donations', async () => {
    const refusals: Array<[string, Parameters<typeof withSession>[0]]> = [
      ['no grant for that org', { grants: [{ ...grant, orgItemId: 'org-2' }] }],
      ['no grants at all', { grants: [] }],
      ['affiliation unticked', { monday: orgMonday({ getAffiliation: vi.fn().mockResolvedValue({ id: 'aff-1', personItemId: null, organizationId: 'org-1', statusLabel: 'Current', portalAccess: false, workEmail: WORK_EMAIL }) }) }],
      ['affiliation read fails', { monday: orgMonday({ getAffiliation: vi.fn().mockRejectedValue(new Error('down')) }) }],
      ['not an organization', { monday: orgMonday({ getOrganization: vi.fn().mockResolvedValue(null) }) }],
      ['gate off', { cfg: structuredClone(config) }],
    ];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen: Array<{ status: number; body: string; headers: string }> = [];
    for (const [, opts] of refusals) {
      const { app, headers, deps } = await withSession(opts);
      const res = await app.request('/en/portal/org/org-1', { headers });
      seen.push({ status: res.status, body: await res.text(), headers: JSON.stringify([...res.headers.entries()].sort()) });
      expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0, no-transform');
      expect(deps.monday.getOrganizationGifts).not.toHaveBeenCalled();
      expect(deps.monday.getOrganizationMatches).not.toHaveBeenCalled();
    }
    vi.restoreAllMocks();
    expect(new Set(seen.map((s) => s.status))).toEqual(new Set([404]));
    expect(new Set(seen.map((s) => s.body)).size).toBe(1);
    expect(new Set(seen.map((s) => s.headers)).size).toBe(1);
    expect(seen[0]!.body).not.toContain('Acme');
  });

  it('refuses a People-board id under /org/ and an org id under /letters/', async () => {
    const monday = orgMonday({ getOrganization: vi.fn().mockResolvedValue(null) });
    const { app, headers } = await withSession({ monday, grants: [{ ...grant, orgItemId: 'donor-1' }], donorItemIds: ['donor-1'] });
    expect((await app.request('/en/portal/org/donor-1', { headers })).status).toBe(404);

    const other = await withSession({ donorItemIds: ['donor-1'] });
    const res = await other.app.request('/en/portal/letters/org-1/2025', { headers: other.headers });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(t('en', 'error.letterNotFound'));
  });

  it('hides giving while the history gate is closed but keeps the statement links', async () => {
    const { app, headers } = await withSession({ cfg: orgConfig({ history: false }) });
    const html = await (await app.request('/en/portal/org/org-1', { headers })).text();
    expect(html).not.toContain('XX');
    expect(html).toContain('statement/2025');
  });

  it('renders the statement with Sponsorship listed but not acknowledged, and no employee name', async () => {
    const { app, headers } = await withSession({ cfg: orgConfig({ ack: true }) });
    const res = await app.request('/en/portal/org/org-1/statement/2025', { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store, max-age=0, no-transform');
    const html = await res.text();
    expect(html).toContain('Acme Bikes');
    expect(html).toContain('Sponsorship');
        expect(html).toContain('Employee matching');
    expect(html).toContain('00-0000000');
    expect(html).toContain('plain');
    expect(html).toContain('are not acknowledged as tax-deductible gifts');
    // Acknowledged total is the Donation alone, not the $500 Sponsorship.
    expect(html).toContain('Total deductible gifts for 2025: $100.00');
    expect(html).not.toContain(SECRET_EMPLOYEE);
  });

  it('keeps item names off the page and statement, and skips the will-follow line for sponsor-only years', async () => {
    const named = [{ itemId: 'g9', date: '2025-05-01', amount: '$500.00', giftType: 'Sponsorship', description: 'Gift from Pat Employee-Name' }];
    const { app, headers } = await withSession({ monday: orgMonday({ getOrganizationGifts: vi.fn().mockResolvedValue(named), getOrganizationMatches: vi.fn().mockResolvedValue([]) }) });
    const page = await (await app.request('/en/portal/org/org-1', { headers })).text();
    const stmt = await (await app.request('/en/portal/org/org-1/statement/2025', { headers })).text();
    expect(page).not.toContain('Pat Employee-Name');
    expect(stmt).not.toContain('Pat Employee-Name');
    expect(stmt).not.toContain('will follow');
  });

  it('says an acknowledgment will follow while the switch is off', async () => {
    const { app, headers } = await withSession();
    const html = await (await app.request('/en/portal/org/org-1/statement/2025', { headers })).text();
    expect(html).toContain('A tax acknowledgment for these gifts will follow.');
    expect(html).not.toContain('00-0000000');
  });

  it.each(['abc', '25', '20255', '2026', '2027', '2024'])('answers 404 for statement year %s', async (year) => {
    const { app, headers } = await withSession();
    const res = await app.request(`/en/portal/org/org-1/statement/${year}`, { headers });
    expect(res.status).toBe(404);
  });

  it('refuses a statement for an org outside the grants before any donation read', async () => {
    const { app, headers, deps } = await withSession({ grants: [{ ...grant, orgItemId: 'org-2' }] });
    const res = await app.request('/en/portal/org/org-1/statement/2025', { headers });
    expect(res.status).toBe(404);
    expect(deps.monday.getOrganizationGifts).not.toHaveBeenCalled();
  });

  it('shows the unavailable page when Monday fails after access passed', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const monday = orgMonday({ getOrganizationGifts: vi.fn().mockRejectedValue(new Error('monday: HTTP 500')) });
    const { app, headers } = await withSession({ monday });
    const res = await app.request('/en/portal/org/org-1', { headers });
    expect(res.status).toBe(500);
    expect(await res.text()).toContain(t('en', 'error.orgLoadFailed'));
    vi.restoreAllMocks();
  });
});

describe('sandbox test accounts', () => {
  function postLogin(app: ReturnType<typeof createApp>, email: string, extra: Record<string, string> = {}) {
    return app.request('/', {
      method: 'POST',
      body: new URLSearchParams({ email, ...extra }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded' },
    });
  }

  function testDeps(overrides: Partial<AppDeps> = {}): AppDeps {
    const deps = makeDeps(overrides);
    return { ...deps, monday: withTestAccounts(deps.monday, deps.now), testAccounts: true, ...overrides };
  }

  it('signs a test address straight in, with no email, and shows its persona', async () => {
    const deps = testDeps();
    const app = createApp(deps);
    const res = await postLogin(app, 'Test-Lapsed@Example.org');
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/en/portal');
    expect(deps.emailSender.sendLoginEmail).not.toHaveBeenCalled();

    const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const portal = await app.request('/en/portal', { headers: { Cookie: cookie } });
    expect(portal.status).toBe(200);
    expect(await portal.text()).toContain('Logan Lapsed (test)');
  });

  it('skips the rate limits and the write switch', async () => {
    const ipLimiter = { limit: vi.fn().mockResolvedValue({ success: false }) };
    const app = createApp(testDeps({ ipLimiter, writeGate: gateFor('hold') }));
    const res = await postLogin(app, 'test-active@example.org');
    expect(res.status).toBe(303);
    expect(ipLimiter.limit).not.toHaveBeenCalled();
  });

  it('opens a shared household address on both people', async () => {
    const app = createApp(testDeps());
    const res = await postLogin(app, 'test-household@example.org');
    const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0]!;
    const html = await (await app.request('/en/portal', { headers: { Cookie: cookie } })).text();
    expect(html).toContain('Harper Household (test)');
    expect(html).toContain('Hayden Household (test)');
  });

  it('opens in the persona’s preferred language and keeps a valid next', async () => {
    const app = createApp(testDeps());
    expect((await postLogin(app, 'test-spanish@example.org')).headers.get('Location')).toBe('/es/portal');
    expect((await postLogin(app, 'test-spanish@example.org', { next: '/en/portal/letters' })).headers.get('Location')).toBe('/es/portal/letters');
  });

  it('sends any other address down the normal magic-link path', async () => {
    const monday = fakeMonday({ 'donor@example.org': [{ id: 'donor-1', name: 'Jane' }] });
    const deps = testDeps({ monday: withTestAccounts(monday, () => new Date('2026-08-22T00:00:00.000Z')) });
    const res = await postLogin(createApp(deps), 'donor@example.org');
    expect(res.status).toBe(200);
    expect(deps.emailSender.sendLoginEmail).toHaveBeenCalledOnce();
  });

  it('is off unless the entrypoint turns it on', async () => {
    const deps = makeDeps({ monday: withTestAccounts(fakeMonday({}), () => new Date('2026-08-22T00:00:00.000Z')) });
    const res = await postLogin(createApp(deps), 'test-active@example.org');
    expect(res.status).toBe(200);
    // Only the sign-in request cookie every POST / sets; no session.
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('__Host-session=');
  });

  // The committee's link and PIN are for current members only, decided here on the server from the
  // membership read for this page.
  describe('Policy Advisory Committee details', () => {
    const DETAILS = ['meet.example.com', '408-555-0100', '123 456#'];
    function committeeDeps() {
      const committeeMeeting = vi.fn().mockResolvedValue({ startsAt: '2026-08-26T01:00:00Z', link: 'https://meet.example.com/abc', dialIn: '408-555-0100', pin: '123 456#' });
      const placeholder = 'REPLACE_WITH_COLUMN_ID';
      const policyCommittee = { boardId: 7, itemName: 'PAC', columns: { nextMeeting: placeholder, meetingLink: placeholder, dialIn: placeholder, pin: placeholder } };
      return { committeeMeeting, deps: testDeps({ committeeMeeting, config: { ...config, policyCommittee } }) };
    }

    it.each(['test-active', 'test-renewing', 'test-lifetime', 'test-household'])('shows them to a current member: %s', async (account) => {
      const { deps } = committeeDeps();
      const html = await homeOf(createApp(deps), `${account}@example.org`);
      for (const detail of DETAILS) expect(html).toContain(detail);
      expect(html).toContain('August 25, 2026');
      expect(html.indexOf('id="policy-committee"')).toBeLessThan(html.indexOf('id="discounts"'));
    });

    it.each(['test-lapsed', 'test-donor', 'test-pending'])('never reads or shows them to anyone else signed in: %s', async (account) => {
      const { deps, committeeMeeting } = committeeDeps();
      const app = createApp(deps);
      const cookie = await signInAs(app, `${account}@example.org`);
      for (const path of ['', '/giving', '/events', '/volunteering', '/info']) {
        const html = await (await app.request(`/en/portal${path}`, { headers: { Cookie: cookie } })).text();
        for (const detail of DETAILS) expect(html).not.toContain(detail);
      }
      expect(await homeOf(app, `${account}@example.org`)).toContain('open to current members');
      expect(committeeMeeting).not.toHaveBeenCalled();
    });

    it('sends a signed-out visitor to sign in, and tells the browser not to keep the page', async () => {
      const { deps, committeeMeeting } = committeeDeps();
      const app = createApp(deps);
      expect((await app.request('/en/portal')).status).toBe(302);
      expect(committeeMeeting).not.toHaveBeenCalled();
      const cookie = await signInAs(app, 'test-active@example.org');
      expect((await app.request('/en/portal', { headers: { Cookie: cookie } })).headers.get('Cache-Control')).toContain('no-store');
    });
  });

  it('accepts a test account’s change request without storing or queueing it', async () => {
    const changeStore = fakeChangeStore({ createRequest: vi.fn().mockResolvedValue(1) });
    const changeQueue = { send: vi.fn().mockResolvedValue(undefined) };
    const app = createApp(testDeps({ changeStore, changeQueue }));
    const login = await postLogin(app, 'test-active@example.org');
    const cookie = (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;

    const res = await app.request('/en/portal/change-request', {
      method: 'POST',
      body: new URLSearchParams({ donorItemId: 'test-active', address: '2 New Ave' }),
      headers: { ...SAME_ORIGIN, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('review');
    expect(changeStore.createRequest).not.toHaveBeenCalled();
    expect(changeQueue.send).not.toHaveBeenCalled();
  });

  async function signInAs(app: ReturnType<typeof createApp>, email: string): Promise<string> {
    const login = await postLogin(app, email);
    return (login.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  }

  async function homeOf(app: ReturnType<typeof createApp>, email: string, locale = 'en'): Promise<string> {
    const cookie = await signInAs(app, email);
    const res = await app.request(`/${locale}/portal`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    return res.text();
  }

  it('gives a donor with no membership on file no membership card or regenerate form', async () => {
    const app = createApp(testDeps());
    const home = await homeOf(app, 'test-donor@example.org');
    expect(home).toContain('Dana');
    expect(home).toContain(t('en', 'home.notMember'));
    expect(home).not.toContain('class="member-card"');

    expect(home).not.toContain('/regenerate"');

    expect(await homeOf(app, 'test-active@example.org')).toContain('class="member-card"');
  });

  it("shows each persona's home state", async () => {
    const app = createApp(testDeps());
    expect(await homeOf(app, 'test-renewing@example.org')).toContain('Your membership ends');
    expect(await homeOf(app, 'test-lapsed@example.org')).toContain('Your membership ended');
    const lifetime = await homeOf(app, 'test-lifetime@example.org');
    expect(lifetime).toContain('class="member-card"');
    expect(lifetime).not.toContain(t('en', 'home.renewButton'));
    expect(await homeOf(app, 'test-spanish@example.org', 'es')).toContain(escapeHtml(t('es', 'home.newMemberHeadline')));
  });

  it("shows the household's shared address under each person on the info door", async () => {
    const app = createApp(testDeps());
    const cookie = await signInAs(app, 'test-household@example.org');
    const html = await (await app.request('/en/portal/info', { headers: { Cookie: cookie } })).text();
    expect(html.match(/test-household@example\.org/g)?.length).toBe(2);
    expect(html).toContain('<h3>Harper Household (test)</h3>');
    expect(html).toContain('<h3>Hayden Household (test)</h3>');
  });
  describe('test organization rep', () => {
    function orgTestDeps(): AppDeps {
      const cfg = structuredClone(config);
      cfg.monday.organizationsBoardId = 77;
      cfg.changeRequests.employer = {
        affiliationsBoardId: 555,
        affiliationColumns: { personLink: 'p', organizationLink: 'o', status: 's', primary: 'x' },
        currentStatusLabel: 'Current',
        personAffiliationsLink: 'pa',
      };
      cfg.organizations.portalAccessColumn = 'check_portal';
      cfg.organizations.workEmailColumn = 'email_work';
      cfg.donations.historyVisibleFromISO = '2020-01-01';
      return testDeps({ config: cfg });
    }

    async function signIn(app: ReturnType<typeof createApp>, email: string) {
      const res = await postLogin(app, email);
      expect(res.status).toBe(303);
      return { Cookie: (res.headers.get('Set-Cookie') ?? '').split(';')[0]! };
    }

    it('signs the rep in to their own pages and the test organization, with a statement', async () => {
      const deps = orgTestDeps();
      const app = createApp(deps);
      const headers = await signIn(app, 'test-orgrep@example.org');

      const home = await (await app.request('/en/portal', { headers })).text();
      expect(home).toContain('Morgan Orgrep (test)');
      expect(home).toContain('Example Bikes Inc. (test)');
      expect(home).toContain('/en/portal/org/test-org');

      const org = await app.request('/en/portal/org/test-org', { headers });
      expect(org.status).toBe(200);
      const html = await org.text();
      expect(html).toContain('Sponsorship');
      expect(html).toContain('Employee match');
      expect(html).toContain('href="/en/portal/org/test-org/statement/2025"');

      expect((await app.request('/en/portal/org/test-org/statement/2025', { headers })).status).toBe(200);
    });

    it('signs the Work Email in to the organization alone', async () => {
      const app = createApp(orgTestDeps());
      const headers = await signIn(app, 'test-orgrep-work@example.org');
      expect((await app.request('/en/portal/org/test-org', { headers })).status).toBe(200);
      expect(await (await app.request('/en/portal', { headers })).text()).not.toContain('Morgan Orgrep (test)');
    });

    it('gives other test accounts no organization', async () => {
      const app = createApp(orgTestDeps());
      const headers = await signIn(app, 'test-active@example.org');
      expect((await app.request('/en/portal/org/test-org', { headers })).status).toBe(404);
    });

    it('leaves the Work Email on the normal path when test accounts are off', async () => {
      const deps = orgTestDeps();
      const res = await postLogin(createApp({ ...deps, testAccounts: false }), 'test-orgrep-work@example.org');
      expect(res.status).toBe(200);
      expect(res.headers.get('Set-Cookie') ?? '').not.toContain('__Host-session=');
    });
  });
});

describe('email-scope sessions (an email link) are signed out everywhere else', () => {
  async function emailSession() {
    const sessionStore = inMemorySessionStore();
    await sessionStore.createSession({ sessionHash: await sha256Hex('email-link-session'), donorItemIds: ['donor-1'], expiresAt: '2026-08-22T01:00:00.000Z', emailHash: null, orgGrants: [], scope: 'email', linkStage: null });
    return { app: createApp(makeDeps({ sessionStore })), sessionStore, cookie: '__Host-session=email-link-session' };
  }

  it.each([
    ['/en/portal', '/'],
    ['/en/portal/giving', '/?next=%2Fen%2Fportal%2Fgiving'],
    ['/en/portal/events', '/?next=%2Fen%2Fportal%2Fevents'],
    ['/en/portal/volunteering', '/?next=%2Fen%2Fportal%2Fvolunteering'],
    ['/en/portal/info', '/?next=%2Fen%2Fportal%2Finfo'],
    ['/en/portal/letters/donor-1/2025', '/?next=%2Fen%2Fportal%2Fletters%2Fdonor-1%2F2025'],
    ['/en/portal/pledges', '/?next=%2Fen%2Fportal%2Fpledges'],
    ['/en/portal/matching-gifts', '/?next=%2Fen%2Fportal%2Fmatching-gifts'],
    ['/en/portal/org/77', '/?next=%2Fen%2Fportal%2Forg%2F77'],
  ])('GET %s redirects to sign-in', async (path, location) => {
    const { app, cookie } = await emailSession();
    const res = await app.request(path, { headers: { Cookie: cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(location);
  });

  it.each(['/en/portal/change-request', '/en/portal/change-request/preferences', '/en/portal/card/donor-1/regenerate'])('POST %s redirects to sign-in and changes nothing', async (path) => {
    const sessionStore = inMemorySessionStore();
    await sessionStore.createSession({ sessionHash: await sha256Hex('email-link-session'), donorItemIds: ['donor-1'], expiresAt: '2026-08-22T01:00:00.000Z', emailHash: null, orgGrants: [], scope: 'email', linkStage: null });
    const deps = makeDeps({ sessionStore });
    const res = await createApp(deps).request(path, {
      method: 'POST', redirect: 'manual',
      headers: { ...SAME_ORIGIN, Cookie: '__Host-session=email-link-session', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ donorItemId: 'donor-1', smsOptOut: 'yes', field: 'phone', newValue: '555' }),
    });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
    expect(deps.changeQueue.send).not.toHaveBeenCalled();
  });

  it('POST /logout ends it', async () => {
    const { app, sessionStore, cookie } = await emailSession();
    const res = await app.request('/logout', { method: 'POST', headers: { ...SAME_ORIGIN, Cookie: cookie } });
    expect(res.status).toBe(302);
    expect(await sessionStore.getSession(await sha256Hex('email-link-session'), '2026-08-22T00:00:00.000Z')).toBeNull();
  });
});

// A token of the shape mailchimp-sync signs; the fake binding below decides which are valid.
const LINK_TOKEN = `5.${'a'.repeat(43)}`;
function fakeMemberEmails(over: Partial<MemberEmailsBinding> = {}) {
  return {
    verify: vi.fn(async (token: string) => (token === LINK_TOKEN ? '5' : null)),
    state: vi.fn(async () => ({ off: false })),
    turnOff: vi.fn(async () => 'saved' as const),
    turnOn: vi.fn(async () => 'on' as const),
    ...over,
  } satisfies MemberEmailsBinding;
}
const postLink = (app: ReturnType<typeof createApp>, fields: Record<string, string>, headers: Record<string, string> = SAME_ORIGIN) =>
  app.request('/email-settings', { method: 'POST', body: new URLSearchParams(fields), headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, redirect: 'manual' });
const sessionCookieOf = (res: Response) => /__Host-session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? null;

describe('GET /email-settings (the email link lands here)', () => {
  it('shows a form carrying the token, and neither verifies nor signs in', async () => {
    const memberEmails = fakeMemberEmails();
    const sessionStore = inMemorySessionStore();
    const createSession = vi.spyOn(sessionStore, 'createSession');
    const res = await createApp(makeDeps({ memberEmails, sessionStore })).request(`/email-settings?lang=en&t=${LINK_TOKEN}&e=welcome-day-after`);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<form id="email-link" action="/email-settings" method="post">');
    expect(html).toContain(`<input type="hidden" name="t" value="${LINK_TOKEN}" />`);
    expect(html).toContain('<input type="hidden" name="e" value="welcome-day-after" />');
    expect(html).toContain('<input type="hidden" name="lang" value="en" />');
    expect(html).toContain(`<script>${EMAIL_LINK_SCRIPT}</script>`);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    expect(res.headers.get('x-robots-tag')).toBe('noindex');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(res.headers.get('content-security-policy')).toBe(scriptHashCsp(`sha256-${await sha256Base64(EMAIL_LINK_SCRIPT)}`));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(memberEmails.verify).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });

  it.each(['', 'nope', '5.short', `5.${'a'.repeat(43)}"><script>`, `x.${'a'.repeat(43)}`])('answers the invalid-link page for a token shaped like %j, reflecting nothing', async (token) => {
    const res = await createApp(makeDeps({ memberEmails: fakeMemberEmails() })).request(`/email-settings?t=${encodeURIComponent(token)}`);
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain(escapeHtml(t('en', 'emailLink.invalid')));
    expect(html).not.toContain('<form id="email-link"');
    expect(html).not.toContain('<script>');
  });

  it('drops an e that is not a slug', async () => {
    const html = await (await createApp(makeDeps({ memberEmails: fakeMemberEmails() })).request(`/email-settings?t=${LINK_TOKEN}&e=${encodeURIComponent('"><b>')}`)).text();
    expect(html).not.toContain('name="e"');
    expect(html).not.toContain('<b>');
  });

  it('is a 404 where the MEMBER_EMAILS binding is absent', async () => {
    const app = createApp(makeDeps());
    expect((await app.request(`/email-settings?t=${LINK_TOKEN}`)).status).toBe(404);
    expect((await postLink(app, { t: LINK_TOKEN })).status).toBe(404);
  });
});

describe('POST /email-settings (token for a session)', () => {
  it('opens a one-hour email-scope session for the one person and lands on email settings', async () => {
    const sessionStore = inMemorySessionStore();
    const createSession = vi.spyOn(sessionStore, 'createSession');
    const res = await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails(), sessionStore })), { t: LINK_TOKEN, e: 'welcome-day-after', lang: 'es' });

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/es/portal/email-settings');
    expect(res.headers.get('set-cookie')).toMatch(/^__Host-session=[^;]+; Max-Age=3600; Path=\/; HttpOnly; Secure; SameSite=Lax(,|$)/);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0]![0]).toEqual({
      sessionHash: await sha256Hex(sessionCookieOf(res)!),
      donorItemIds: ['5'], emailHash: null, orgGrants: [], scope: 'email', linkStage: 'welcome-day-after',
      expiresAt: '2026-08-22T01:00:00.000Z',
    });
  });

  it('keeps a full session that already covers the person, and lands on the Profile tab', async () => {
    const sessionStore = inMemorySessionStore();
    await sessionStore.createSession({ sessionHash: await sha256Hex('full'), donorItemIds: ['5', '6'], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: 'h', orgGrants: [] });
    const createSession = vi.spyOn(sessionStore, 'createSession');
    const res = await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails(), sessionStore })), { t: LINK_TOKEN }, { ...SAME_ORIGIN, Cookie: '__Host-session=full' });

    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/en/portal/info#email-settings');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(createSession).not.toHaveBeenCalled();
  });

  it("replaces someone else's full session with the limited one for the link's person, never merging", async () => {
    const sessionStore = inMemorySessionStore();
    await sessionStore.createSession({ sessionHash: await sha256Hex('other'), donorItemIds: ['9'], expiresAt: '2026-08-23T00:00:00.000Z', emailHash: 'h', orgGrants: [] });
    const res = await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails(), sessionStore })), { t: LINK_TOKEN }, { ...SAME_ORIGIN, Cookie: '__Host-session=other' });

    expect(res.headers.get('location')).toBe('/en/portal/email-settings');
    const session = await sessionStore.getSession(await sha256Hex(sessionCookieOf(res)!), '2026-08-22T00:00:00.000Z');
    expect(session).toMatchObject({ donorItemIds: ['5'], scope: 'email', emailHash: null, orgGrants: [] });
  });

  it.each([`6.${'a'.repeat(43)}`, 'junk', ''])('answers 400 and signs nobody in for the invalid token %j', async (token) => {
    const res = await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails() })), { t: token });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain(escapeHtml(t('en', 'emailLink.invalid')));
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('is rate-limited per IP before the token is checked', async () => {
    const memberEmails = fakeMemberEmails();
    const ipLimiter = { limit: vi.fn(async (key: string) => ({ success: !key.startsWith('email-link:') })) };
    const res = await postLink(createApp(makeDeps({ memberEmails, ipLimiter })), { t: LINK_TOKEN });
    expect(res.status).toBe(429);
    expect(ipLimiter.limit).toHaveBeenCalledWith(expect.stringMatching(/^email-link:/));
    expect(memberEmails.verify).not.toHaveBeenCalled();
  });

  it('is refused cross-site by the CSRF check', async () => {
    const memberEmails = fakeMemberEmails();
    const res = await postLink(createApp(makeDeps({ memberEmails })), { t: LINK_TOKEN }, { Origin: 'https://evil.example' });
    expect(res.status).toBe(403);
    expect(memberEmails.verify).not.toHaveBeenCalled();
  });

  it('answers 503 and signs nobody in when the token cannot be checked', async () => {
    const memberEmails = fakeMemberEmails({ verify: vi.fn(async () => { throw new Error('mailchimp-sync down'); }) });
    const res = await postLink(createApp(makeDeps({ memberEmails })), { t: LINK_TOKEN });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain(escapeHtml(t('en', 'emailLink.failed')));
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it('never logs the token', async () => {
    const spies = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails() })), { t: LINK_TOKEN, e: 'welcome-day-after' });
    await postLink(createApp(makeDeps({ memberEmails: fakeMemberEmails() })), { t: `6.${'a'.repeat(43)}` });
    const lines = spies.flatMap((spy) => spy.mock.calls.map(([line]) => String(line)));
    spies.forEach((spy) => spy.mockRestore());
    expect(lines.some((line) => line.includes('"event":"email-link"'))).toBe(true);
    expect(lines.join('\n')).not.toContain('a'.repeat(43));
  });
});

describe('/:locale/portal/email-settings (the page an email link opens)', () => {
  const PATH = '/en/portal/email-settings';
  // A session of the given scope for `ids`, on an app whose every sink can be inspected.
  async function withSession(scope: SessionScope, over: Partial<AppDeps> & { ids?: string[]; linkStage?: string | null } = {}) {
    const { ids = ['5'], linkStage = null, ...rest } = over;
    const sessionStore = inMemorySessionStore();
    await sessionStore.createSession({ sessionHash: await sha256Hex('es-session'), donorItemIds: ids, expiresAt: '2026-08-22T01:00:00.000Z', emailHash: null, orgGrants: [], scope, linkStage });
    const memberEmails = fakeMemberEmails();
    // prefsConfig: the email preference's column is configured, as in production.
    const deps = makeDeps({ sessionStore, memberEmails, config: prefsConfig(), ...rest });
    return { app: createApp(deps), deps, memberEmails: (rest.memberEmails ?? memberEmails) as ReturnType<typeof fakeMemberEmails>, cookie: '__Host-session=es-session' };
  }
  const post = (app: ReturnType<typeof createApp>, cookie: string, fields: Record<string, string>, json = false) =>
    app.request(PATH, {
      method: 'POST', redirect: 'manual', body: new URLSearchParams(fields),
      headers: { ...SAME_ORIGIN, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', ...(json ? { Accept: 'application/json' } : {}) },
    });
  const checked = (html: string, name: string) => new RegExp(`name="${name}" value="(on|off)"[^>]* checked`).exec(html)?.[1] ?? null;

  it('shows the two switches to an email session, and nothing personal', async () => {
    const { app, cookie, memberEmails } = await withSession('email');
    const res = await app.request(PATH, { headers: { Cookie: cookie } });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store, max-age=0, no-transform');
    const html = await res.text();
    expect(html).toContain('<h1>Email settings</h1>');
    expect(checked(html, 'memberEmails')).toBe('on');
    expect(checked(html, 'newsletter')).toBe('on');
    expect(html).not.toMatch(/name="newsletter"[^>]* disabled/);
    expect(html).toContain('<input type="hidden" name="donorItemId" value="5" />');
    expect(html).toContain('<a href="/?next=%2Fen%2Fportal%2Finfo">Sign in to see your whole account</a>');
    expect(memberEmails.state).toHaveBeenCalledWith('5');
    // fakeMonday's contact for the person: none of it is on the page.
    for (const personal of ['Donor 5', 'donor@example.org', '1 Old St', '555-0100', 'Acme']) expect(html).not.toContain(personal);
    // No signed-in chrome: an email session can't use the portal's tabs or log-out form's menu.
    expect(html).not.toContain('portal-tabs');
  });

  it('shows member emails off when they are', async () => {
    const { app, cookie } = await withSession('email', { memberEmails: fakeMemberEmails({ state: vi.fn(async () => ({ off: true })) }) });
    expect(checked(await (await app.request(PATH, { headers: { Cookie: cookie } })).text(), 'memberEmails')).toBe('off');
  });

  it('still offers Unsubscribe when the setting cannot be read, and it saves', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const memberEmails = fakeMemberEmails({ state: vi.fn(async () => { throw new Error('monday down'); }) });
    const { app, cookie } = await withSession('email', { memberEmails, linkStage: 'welcome-day-after' });

    const page = await app.request(PATH, { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<button type="submit" name="memberEmails" value="off">Unsubscribe from member emails</button>');
    expect(html).toContain("We couldn&#39;t load your current setting.");
    expect(html).not.toContain('name="memberEmails" value="on"');

    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'off' });
    expect(res.status).toBe(200);
    expect(memberEmails.turnOff).toHaveBeenCalledWith('5', 'welcome-day-after', 'link');
    expect(await res.text()).toContain("You won&#39;t get member emails from SVBC.");
  });

  it('turns member emails off from an email session as a link opt-out, with the stage of its email', async () => {
    // The tab script posts the whole form on each change: the newsletter, unchanged, files nothing.
    const monday = fakeMonday({});
    (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => ({ id, name: 'Jane', email: 'j@example.org', address: '', phone: '', preferredLanguage: '', employer: '', emailOptOut: false, smsOptOut: false, doNotMail: false }));
    const { app, cookie, memberEmails, deps } = await withSession('email', { linkStage: 'renewal-day-of', monday });
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'off', newsletter: 'on' }, true);
    expect(deps.changeQueue.send).not.toHaveBeenCalled();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ memberEmails: 'off', newsletter: 'noChanges' });
    expect(memberEmails.turnOff).toHaveBeenCalledTimes(1);
    expect(memberEmails.turnOff).toHaveBeenCalledWith('5', 'renewal-day-of', 'link');
  });

  it('records a signed-in member turning them off as a portal opt-out', async () => {
    const { app, cookie, memberEmails } = await withSession('full');
    await post(app, cookie, { donorItemId: '5', memberEmails: 'off' });
    expect(memberEmails.turnOff).toHaveBeenCalledWith('5', null, 'portal');
  });

  it('saves an opt-out at once, without first reading the current setting from Monday', async () => {
    const memberEmails = fakeMemberEmails({ state: vi.fn(async () => { throw new Error('monday hanging'); }) });
    const { app, cookie } = await withSession('email', { memberEmails });
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'off' }, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ memberEmails: 'off' });
    expect(memberEmails.turnOff).toHaveBeenCalledTimes(1);
    expect(memberEmails.state).not.toHaveBeenCalled();
  });

  it('writes nothing when asked to turn on what is already on', async () => {
    const { app, cookie, memberEmails } = await withSession('full');
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' }, true);
    expect(await res.json()).toEqual({ memberEmails: 'on' });
    expect(memberEmails.turnOn).not.toHaveBeenCalled();
  });

  it('gives each switch its own form, so a change posts that switch alone', async () => {
    const { app, cookie } = await withSession('email');
    const html = await (await app.request(PATH, { headers: { Cookie: cookie } })).text();
    const forms = html.split('<form class="prefs-form"').slice(1).map((part) => part.slice(0, part.indexOf('</form>')));
    expect(forms).toHaveLength(2);
    expect(forms[0]).toContain('name="memberEmails"');
    expect(forms[0]).not.toContain('name="newsletter"');
    expect(forms[1]).toContain('name="newsletter"');
    expect(forms[1]).not.toContain('name="memberEmails"');
    for (const form of forms) expect(form).toContain('<input type="hidden" name="donorItemId" value="5" />');
  });

  // Monday failing after the page loaded must not turn a saved opt-out into an error about
  // something else.
  it.each(['email', 'full'] as const)('reports a saved opt-out on its own when the newsletter cannot be read (%s session)', async (scope) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const monday = fakeMonday({});
    (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const { app, cookie, memberEmails, deps } = await withSession(scope, { monday });

    const json = await post(app, cookie, { donorItemId: '5', memberEmails: 'off', newsletter: 'off' }, true);
    expect(json.status).toBe(503);
    expect(await json.json()).toEqual({ memberEmails: 'off', newsletter: 'unavailable' });
    expect(memberEmails.turnOff).toHaveBeenCalledTimes(1);
    expect(deps.changeQueue.send).not.toHaveBeenCalled();

    const page = await post(app, cookie, { donorItemId: '5', memberEmails: 'off', newsletter: 'on' });
    const html = await page.text();
    expect(html).toContain("You won&#39;t get member emails from SVBC.");
    expect(html).toContain("The newsletter setting can&#39;t be changed right now.");
    // Not refused as an attempt to turn something on (the hint under the switches may still say
    // how to turn member emails back on, now that they are off).
    expect(page.status).not.toBe(403);
    expect(/<p class="email-settings-status" role="status">([^<]*)<\/p>/.exec(html)![1]).not.toContain('sign in');
  });

  // A link in a forwarded email must not undo someone's opt-out: today's link can only unsubscribe.
  describe('an email session can only opt out', () => {
    const optedOut = (emailOptOut: boolean) => {
      const monday = fakeMonday({});
      (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => ({ id, name: 'Jane', email: 'j@example.org', address: '', phone: '', preferredLanguage: '', employer: '', emailOptOut, smsOptOut: false, doNotMail: false }));
      return monday;
    };

    it('refuses to turn member emails back on, and says to sign in', async () => {
      const memberEmails = fakeMemberEmails({ state: vi.fn(async () => ({ off: true })) });
      const { app, cookie } = await withSession('email', { memberEmails });
      const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' });
      expect(res.status).toBe(403);
      const html = await res.text();
      expect(html).toContain('To turn emails back on, sign in.');
      expect(checked(html, 'memberEmails')).toBe('off');
      const json = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' }, true);
      expect(json.status).toBe(403);
      expect(await json.json()).toEqual({ memberEmails: 'sign-in' });
      expect(memberEmails.turnOn).not.toHaveBeenCalled();
    });

    it('refuses to turn member emails on when their state cannot be read', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const memberEmails = fakeMemberEmails({ state: vi.fn(async () => { throw new Error('down'); }) });
      const { app, cookie } = await withSession('email', { memberEmails });
      expect((await post(app, cookie, { donorItemId: '5', memberEmails: 'on' })).status).toBe(403);
      expect(memberEmails.turnOn).not.toHaveBeenCalled();
    });

    it('refuses to resubscribe the newsletter, filing nothing', async () => {
      const { app, cookie, deps } = await withSession('email', { monday: optedOut(true) });
      const res = await post(app, cookie, { donorItemId: '5', newsletter: 'on' }, true);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ newsletter: 'sign-in' });
      expect(deps.changeQueue.send).not.toHaveBeenCalled();
    });

    it('shows a switch that is off with On disabled, and how to turn it back on', async () => {
      const memberEmails = fakeMemberEmails({ state: vi.fn(async () => ({ off: true })) });
      const { app, cookie } = await withSession('email', { memberEmails, monday: optedOut(true) });
      const html = await (await app.request(PATH, { headers: { Cookie: cookie } })).text();
      expect(html).toMatch(/name="memberEmails" value="on"[^>]* disabled/);
      expect(html).toMatch(/name="newsletter" value="on"[^>]* disabled/);
      expect(html).not.toMatch(/name="(memberEmails|newsletter)" value="off"[^>]* disabled/);
      expect(html).toContain('To turn emails back on, sign in.');
    });

    it('leaves On enabled while a switch is on, so a slip before leaving the page can be put right', async () => {
      const { app, cookie } = await withSession('email', { monday: optedOut(false) });
      const html = await (await app.request(PATH, { headers: { Cookie: cookie } })).text();
      expect(html).not.toMatch(/name="(memberEmails|newsletter)"[^>]* disabled/);
    });

    it('still lets a signed-in member resubscribe the newsletter', async () => {
      const { app, cookie, deps } = await withSession('full', { monday: optedOut(true) });
      const res = await post(app, cookie, { donorItemId: '5', newsletter: 'on' }, true);
      expect(await res.json()).toEqual({ newsletter: 'submitted' });
      expect(deps.changeQueue.send).toHaveBeenCalledTimes(1);
    });
  });

  it('turns member emails back on for a signed-in member', async () => {
    const memberEmails = fakeMemberEmails({ state: vi.fn(async () => ({ off: true })) });
    const { app, cookie } = await withSession('full', { memberEmails });
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' });
    expect(memberEmails.turnOn).toHaveBeenCalledWith('5');
    expect(await res.text()).toContain('Member emails are back on.');
  });

  it('says try again later when turning back on is held: 503, as JSON too', async () => {
    const memberEmails = fakeMemberEmails({ state: vi.fn(async () => ({ off: true })), turnOn: vi.fn(async () => 'held' as const) });
    const { app, cookie } = await withSession('full', { memberEmails });
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' });
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain('Please try again later.');
    expect(checked(html, 'memberEmails')).toBe('off');
    const json = await post(app, cookie, { donorItemId: '5', memberEmails: 'on' }, true);
    expect(json.status).toBe(503);
    expect(await json.json()).toEqual({ memberEmails: 'held' });
  });

  it('answers 503 when an opt-out cannot be saved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const memberEmails = fakeMemberEmails({ turnOff: vi.fn(async () => { throw new Error('d1 down'); }) });
    const { app, cookie } = await withSession('email', { memberEmails });
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'off' });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('Something went wrong. Please try again in a few minutes.');
  });

  it("refuses a person the session doesn't cover, before anything is called", async () => {
    const { app, cookie, memberEmails, deps } = await withSession('email');
    const res = await post(app, cookie, { donorItemId: '999', memberEmails: 'off', newsletter: 'off' });
    expect(res.status).toBe(400);
    expect(memberEmails.state).not.toHaveBeenCalled();
    expect(memberEmails.turnOff).not.toHaveBeenCalled();
    expect(deps.changeQueue.send).not.toHaveBeenCalled();
  });

  it('files a newsletter opt-out through the change-request queue, email preference only', async () => {
    const changeStore = fakeChangeStore();
    const { app, cookie, deps, memberEmails } = await withSession('email', { changeStore });
    const res = await post(app, cookie, { donorItemId: '5', newsletter: 'off', smsOptOut: 'yes', doNotMail: 'yes' }, true);
    expect(await res.json()).toEqual({ newsletter: 'submitted' });
    expect(deps.changeQueue.send).toHaveBeenCalledTimes(1);
    expect(memberEmails.turnOff).not.toHaveBeenCalled();
  });

  it.each(['hold', 'off'] as const)('under the portal write switch %s the newsletter is disabled and unchanged, while member emails still save', async (mode) => {
    const { app, cookie, deps, memberEmails } = await withSession('email', { writeGate: gateFor(mode) });
    const html = await (await app.request(PATH, { headers: { Cookie: cookie } })).text();
    expect(html).toMatch(/name="newsletter" value="on"[^>]* disabled/);
    expect(html).toContain("The newsletter setting can&#39;t be changed right now.");

    // Not a 200: the tab script shows "Saved" for any JSON success, and the newsletter wasn't.
    const res = await post(app, cookie, { donorItemId: '5', memberEmails: 'off', newsletter: 'off' }, true);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ memberEmails: 'off', newsletter: 'unavailable' });
    expect(deps.changeQueue.send).not.toHaveBeenCalled();
    expect(memberEmails.turnOff).toHaveBeenCalledTimes(1);
    // The member-emails switch alone, as its own form posts it, is a plain success.
    expect((await post(app, cookie, { donorItemId: '5', memberEmails: 'off' }, true)).status).toBe(200);
  });

  it('shows the newsletter as unavailable when the person cannot be read from Monday', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const monday = fakeMonday({});
    (monday.getDonorContactInfo as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('monday: HTTP 500'));
    const { app, cookie } = await withSession('email', { monday });
    const res = await app.request(PATH, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/name="newsletter" value="on"[^>]* disabled/);
    expect(checked(html, 'memberEmails')).toBe('on');
  });

  it('shows the newsletter as unavailable, and files nothing, where the email preference is not configured', async () => {
    const { app, cookie, deps } = await withSession('email', { config });
    expect(await (await app.request(PATH, { headers: { Cookie: cookie } })).text()).toMatch(/name="newsletter" value="on"[^>]* disabled/);
    const res = await post(app, cookie, { donorItemId: '5', newsletter: 'off' }, true);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ newsletter: 'unavailable' });
    expect(deps.changeQueue.send).not.toHaveBeenCalled();
  });

  it('is rate-limited on the change keys', async () => {
    const ipLimiter = { limit: vi.fn(async (key: string) => ({ success: !key.startsWith('change:s:') })) };
    const { app, cookie, memberEmails } = await withSession('email', { ipLimiter });
    expect((await post(app, cookie, { donorItemId: '5', memberEmails: 'off' })).status).toBe(429);
    expect(memberEmails.turnOff).not.toHaveBeenCalled();
  });

  it('sends a full session with several people to the Profile tab', async () => {
    const { app, cookie } = await withSession('full', { ids: ['5', '6'] });
    const res = await app.request(PATH, { headers: { Cookie: cookie }, redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/en/portal/info#email-settings');
  });

  it('shows a full single-person session the same page inside the signed-in portal', async () => {
    const { app, cookie } = await withSession('full');
    const html = await (await app.request(PATH, { headers: { Cookie: cookie } })).text();
    expect(checked(html, 'memberEmails')).toBe('on');
    expect(html).not.toContain('Sign in to see your whole account');
  });

  it('needs a session: a GET carries the page as next, a POST goes home', async () => {
    const app = createApp(makeDeps({ memberEmails: fakeMemberEmails() }));
    const get = await app.request(PATH, { redirect: 'manual' });
    expect(get.headers.get('location')).toBe('/?next=%2Fen%2Fportal%2Femail-settings');
    const res = await post(app, '__Host-session=nope', { donorItemId: '5', memberEmails: 'off' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/');
  });

  it('is a 404 without the binding, and for an unsupported locale', async () => {
    const { app, cookie } = await withSession('email', { memberEmails: undefined });
    expect((await app.request(PATH, { headers: { Cookie: cookie } })).status).toBe(404);
    const withBinding = await withSession('email');
    expect((await withBinding.app.request('/xx/portal/email-settings', { headers: { Cookie: withBinding.cookie } })).status).toBe(404);
  });
});
