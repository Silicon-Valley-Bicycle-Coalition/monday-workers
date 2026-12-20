import { describe, it, expect, beforeEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { runMembership, ENQUEUE_PER_RUN, LAPSE_WRITES_PER_RUN, type MembershipDetail } from './membership';
import { WriteBudget } from './writeBudget';
import { MondayRateLimitError } from '../monday/client';
import type { CustodianDeps, CustodianMondayClient } from './custodian';
import { D1GiftsStore } from '../db/gifts';
import { D1PendingStore } from '../db/pending';
import { D1VolunteerActivityStore } from '../db/volunteerActivity';
import { D1OwnerRecomputesStore } from '../db/ownerRecomputes';
import { D1RollCallCreditsStore } from '../db/rollCallCredits';
import { buildRuns } from '../membership/derive';
import { custodianDepsFor } from '../writeSwitch';
import { DEFAULT_PII_KEYS } from '../flags';
import type { DonationRollupsConfig, RecomputeQueueMessage } from '../types';

const MEMBERSHIP = { status: 'ms', tier: 'mt', since: 'msince', until: 'muntil', currentTermStart: 'mcts', memberType: 'mtype', lapseCount: 'mlc', lastLapsed: 'mll' };
const OWNER_COLS = { giftLedgerJson: 'c', lifetimeGiving: 'c', giftCount: 'c', firstGift: 'c', thisYearAmount: 'c', thisYearCount: 'c',
  lastYearAmount: 'c', lastYearCount: 'c', largestGift: 'c', smallestGift: 'c', averageGift: 'c', lastGiftDate: 'c', lastGiftAmount: 'c' };
const VOL_BOARD = { boardId: 7, columns: { attendee: 'att', event: 'ev', attendance: 'atd', role: 'role', hours: null as string | null },
  eventBoard: { boardId: 8, columns: { start: 'start' } }, volunteerRoleLabels: ['Volunteer'], countedAttendanceLabels: ['Attended'] };
const HIST_BOARD = { boardId: 9, columns: { volunteer: 'vol', date: 'dt', hours: 'hrs', status: 'st' }, countedStatusLabels: ['Completed'] };

function config(): DonationRollupsConfig {
  return {
    monday: { apiUrl: 'https://x', accountUrl: 'https://acme.monday.com' },
    fiscalYear: { startMonth: 7, timeZone: 'America/Los_Angeles' },
    custodian: { activeFiscalYears: 2, workspaceId: 1, capacityAlertPct: 80, alertItemId: null, annualSummaryBoardId: null, annualSummaryColumns: null },
    affiliations: null,
    donationRollups: {
      donationBoards: [{ boardId: 100, columns: { donorLink: 'd', amount: 'a', date: 'dt', status: 's', fiscalYear: null, giftType: 'gt', termStart: 'ts', termEnd: 'te', membershipType: 'mty', actingForLink: null, classification: null } }],
      receivedStatusLabel: 'Received',
      ownerColumnsByBoard: { '20': { ...OWNER_COLS, membership: MEMBERSHIP }, '28': { ...OWNER_COLS, membership: MEMBERSHIP }, '13': OWNER_COLS },
      membership: { fromISO: '2026-10-16', eligibleGiftTypes: ['Donation'], minAmountCents: 100, termMonths: 13, lifetimeThresholdCents: 100000,
        statusLabels: { active: 'Active', lapsed: 'Lapsed' }, tierLabels: { member: 'Member', lifetime: 'Lifetime' },
        typeLabels: { new: 'New', continuing: 'Continuing', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime' } },
      donorLevel: null, volunteerBoards: [VOL_BOARD], historicalVolunteerBoards: [HIST_BOARD], recurringGifts: null, grantGifts: null, membershipTerms: null, rollCall: null, sponsorships: null,
    },
  };
}

interface Fake {
  // board id -> items with column text, as pageItemsColumnsText pages them (one page)
  pages?: Record<string, { id: string; text: Record<string, string | null> }[]>;
  registrations?: { id: string; state?: 'active' | 'archived' | 'deleted'; attendeeItemId: string | null; eventItemId: string | null; attendanceLabel: string | null; roleLabel: string | null; hours: number | null }[];
  shifts?: { id: string; volunteerItemId: string | null; dateISO: string | null; hours: number | null; statusLabel: string | null; historical?: boolean }[];
  boardOf?: Record<string, string>;
  columnText?: Record<string, Record<string, string | null>>;
  writes?: { boardId: number; itemId: string; values: Record<string, unknown> }[];
  failWrite?: (itemId: string) => Error | null;
}
function fakeClient(f: Fake): CustodianMondayClient {
  return {
    async archiveItem() {}, async listWorkspaceBoards() { return []; }, async createUpdate() {}, async createItem() { return 'x'; },
    async changeColumnValues(boardId, itemId, values) {
      const err = f.failWrite?.(itemId);
      if (err) throw err;
      f.writes?.push({ boardId, itemId, values });
    },
    async pageItemsColumnsText(boardId, columnIds) {
      const items = (f.pages?.[String(boardId)] ?? []).map((i) => ({ id: i.id, text: new Map(columnIds.map((c) => [c, i.text[c] ?? null])),
        values: new Map(columnIds.map((c) => [c, null])) }));
      return { items, cursor: null };
    },
    async getItemsColumnsText(ids, columnIds) {
      const out = new Map<string, Map<string, string | null>>();
      for (const id of ids) { const rec = f.columnText?.[id]; if (rec) out.set(id, new Map(columnIds.map((c) => [c, rec[c] ?? null]))); }
      return out;
    },
    async pageRegistrations() { return { items: (f.registrations ?? []).map((r) => ({ state: 'active' as const, ...r })), cursor: null }; },
    async pageHistoricalShifts() { return { items: (f.shifts ?? []).map((x) => ({ historical: false, ...x })), cursor: null }; },
    async getItemsBoardIds(ids) { return new Map(ids.flatMap((id) => (f.boardOf?.[id] ? [[id, f.boardOf[id]!] as [string, string]] : []))); },
    async pageRecurringGifts() { return { items: [], cursor: null }; },
    async pageGrants() { return { items: [], cursor: null }; },
    async pageDonationCredits() { return { items: [], cursor: null }; },
    async getItemsState() { return new Map(); },
    async listGroups() { return []; }, async createGroup() { return 'g'; }, async updateGroupTitle() {},
    async createItemInGroup() { return 'x'; }, async moveItemToGroup() {}, async deleteItem() {},
  };
}
function deps(f: Fake, sent: RecomputeQueueMessage[], now = new Date('2027-12-03T10:00:00Z')): CustodianDeps {
  return { gifts: new D1GiftsStore(env.DB), pending: new D1PendingStore(env.DB), volunteers: new D1VolunteerActivityStore(env.DB),
    recomputes: new D1OwnerRecomputesStore(env.DB), rollCallCredits: new D1RollCallCreditsStore(env.DB), mondayClient: fakeClient(f),
    queue: { sendBatch: async (m) => { sent.push(...m); } }, config: config(), now };
}

// An all=true pass at phase 3 with nothing done yet; tests override what they need.
const PASS: MembershipDetail = { all: true, since: null, phase: 'enqueue', cursor: '', remaining: 1, scanned: 0, enqueued: 0,
  loaded: 0, backfilled: 0, anniversariesThroughISO: '2027-12-02', loadedAtISO: null };

describe('membership duty — nightly anniversaries', () => {
  it('enqueues owner-keyed recomputes for people whose Current Term Start anniversary is today or yesterday', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [
      { id: 'today', text: { mcts: '2026-11-03' } }, { id: 'yesterday', text: { mcts: '2026-11-02' } },
      { id: 'tomorrow', text: { mcts: '2026-11-04' } }, { id: 'blank', text: { mcts: null } } ],
      '28': [{ id: 'hist-today', text: { mcts: '2026-11-03 00:00' } }] } }, sent);
    const report = await runMembership(d, d.now!, { all: false, since: null }, null);
    expect(report.ok).toBe(true);
    expect(sent.map((m) => [m.ownerItemId, m.ownerBoardId])).toEqual([['today', '20'], ['yesterday', '20'], ['hist-today', '28']]);
    expect(sent[0]).toEqual({ donationItemId: 'custodian:membership', donationBoardId: '', ownerItemId: 'today', ownerBoardId: '20' });
    expect(report.detail).toMatchObject({ all: false, phase: 'anniversaries', enqueued: 3, scanned: 5, remaining: 0, anniversariesThroughISO: '2027-12-03' });
  });
  it('catches up on missed nights: everyone whose anniversary fell after the last run’s anniversariesThroughISO', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [
      { id: 'two-days-ago', text: { mcts: '2026-11-01' } },    // anniversary 2027-12-01
      { id: 'covered', text: { mcts: '2026-10-30' } },         // anniversary 2027-11-30 — the last run had it
      { id: 'today', text: { mcts: '2026-11-03' } } ] } }, sent);
    const last: MembershipDetail = { all: false, since: null, phase: 'anniversaries', cursor: '', remaining: 0, scanned: 0, enqueued: 0,
      loaded: 0, backfilled: 0, anniversariesThroughISO: '2027-11-30', loadedAtISO: null };
    await runMembership(d, d.now!, { all: false, since: null }, last);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['two-days-ago', 'today']);
  });
  it('caps the catch-up window at ANNIVERSARY_CATCH_UP_DAYS', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [
      { id: 'in-window', text: { mcts: '2026-10-03' } },       // anniversary 2027-11-03, 30 days back
      { id: 'too-old', text: { mcts: '2026-09-01' } } ] } }, sent);   // anniversary 2027-10-01
    const last: MembershipDetail = { all: false, since: null, phase: 'anniversaries', cursor: '', remaining: 0, scanned: 0, enqueued: 0,
      loaded: 0, backfilled: 0, anniversariesThroughISO: '2027-06-01', loadedAtISO: null };
    await runMembership(d, d.now!, { all: false, since: null }, last);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['in-window']);
  });
  it('with a termChange, a term that started after the change has its anniversary 12 months on', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [
      { id: 'old-13', text: { mcts: '2026-11-03' } },          // before the change: anniversary 2027-12-03
      { id: 'new-12', text: { mcts: '2027-01-03' } } ] } }, sent);   // after it: 2028-01-03, not today
    const cfg = d.config.donationRollups.membership!;
    d.config.donationRollups.membership = { ...cfg, termChange: { fromISO: '2027-01-01', termMonths: 12 } };
    await runMembership(d, d.now!, { all: false, since: null }, null);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['old-13']);
  });
  it('a second run on the same day enqueues nobody again', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [{ id: 'today', text: { mcts: '2026-11-03' } }] } }, sent);
    const first = await runMembership(d, d.now!, { all: false, since: null }, null);
    await runMembership(d, d.now!, { all: false, since: null }, first.detail as MembershipDetail);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['today']);
  });
  it('is a no-op with a report when the membership block is null', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({}, sent);
    d.config.donationRollups.membership = null;
    const report = await runMembership(d, d.now!, { all: false, since: null }, null);
    expect(report.ok).toBe(true);
    expect(sent).toEqual([]);
  });
});

describe('membership duty — all=true (the post-cutover recompute)', () => {
  beforeEach(async () => {
    await env.DB.batch(['volunteer_activity', 'owner_recomputes', 'gifts', 'custodian_runs'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  });

  it('phase 1 loads historical shifts and registrations into volunteer_activity with resolved owner boards', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({
      pages: { '8': [{ id: 'e1', text: { start: '2027-05-02 18:00' } }] },
      registrations: [
        { id: 'r1', attendeeItemId: 'pa', eventItemId: 'e1', attendanceLabel: 'Attended', roleLabel: 'Volunteer', hours: null },
        { id: 'r2', attendeeItemId: 'pb', eventItemId: 'e1', attendanceLabel: 'Registered', roleLabel: 'Volunteer', hours: null },
        { id: 'r3', attendeeItemId: null, eventItemId: 'e1', attendanceLabel: 'Attended', roleLabel: 'Volunteer', hours: null },
        { id: 'r4', state: 'archived', attendeeItemId: 'pd', eventItemId: 'e1', attendanceLabel: 'Attended', roleLabel: 'Volunteer', hours: null } ],
      shifts: [
        { id: 'v1', volunteerItemId: 'pc', dateISO: '2019-06-01', hours: 2, statusLabel: 'Completed' },
        { id: 'v2', volunteerItemId: 'pc', dateISO: '2019-07-01', hours: 2, statusLabel: 'Canceled' } ],
      boardOf: { pa: '20', pb: '28', pc: '28', pd: '20' },
    }, sent);
    const report = await runMembership(d, d.now!, { all: true, since: null }, null);
    const store = new D1VolunteerActivityStore(env.DB);
    expect(await store.forOwner('pa')).toEqual([expect.objectContaining({ registrationItemId: 'r1', ownerBoardId: '20', activityDateISO: '2027-05-02', qualifies: true, source: 'sweep' })]);
    expect(await store.forOwner('pb')).toEqual([]);
    expect(await store.forOwner('pd')).toEqual([]);   // archived: stored, but non-qualifying
    expect(await store.forOwner('pc')).toEqual([expect.objectContaining({ registrationItemId: 'v1', hours: 2, source: 'historical' })]);
    expect((report.detail as MembershipDetail).loaded).toBe(6);
    expect(report.detail).toMatchObject({ phase: 'enqueue', remaining: 0 });   // the tiny fixture completes in one run
  });

  it('with volunteerBoards [] and the Historical column configured, the Volunteers board alone credits: Completed rows once per person-day, others nothing', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({
      shifts: [
        { id: 'n1', volunteerItemId: 'nv', dateISO: '2026-09-01', hours: null, statusLabel: 'Completed', historical: false },
        { id: 'n2', volunteerItemId: 'nv', dateISO: '2026-09-01', hours: null, statusLabel: 'Completed', historical: false },
        { id: 'n3', volunteerItemId: 'nv', dateISO: '2026-09-02', hours: null, statusLabel: 'Canceled', historical: false },
        { id: 'n4', volunteerItemId: 'nv', dateISO: '2026-09-03', hours: null, statusLabel: 'RSVP', historical: false },
        { id: 'n5', volunteerItemId: 'nv', dateISO: '2026-09-04', hours: null, statusLabel: 'No-Show', historical: false },
        { id: 'n6', volunteerItemId: null, dateISO: '2026-09-05', hours: null, statusLabel: 'Completed', historical: false },
        { id: 'n7', volunteerItemId: 'nv', dateISO: '2019-06-01', hours: null, statusLabel: 'Completed', historical: true } ],
      boardOf: { nv: '20' },
    }, sent);
    d.config.donationRollups.volunteerBoards = [];
    d.config.donationRollups.historicalVolunteerBoards = [{ ...HIST_BOARD, columns: { ...HIST_BOARD.columns, historical: 'hist' } }];
    await runMembership(d, d.now!, { all: true, since: null }, null);
    const rows = await new D1VolunteerActivityStore(env.DB).forOwner('nv');
    expect(rows.filter((r) => r.qualifies).map((r) => [r.registrationItemId, r.activityDateISO]).sort()).toEqual([['n1', '2026-09-01'], ['n2', '2026-09-01']]);
    // The two same-day rows build one run, identical to a single row's.
    const runs = buildRuns(rows.filter((r) => r.qualifies).map((r) => ({ id: r.registrationItemId, kind: 'volunteer' as const, dateISO: r.activityDateISO!, lifetime: false })), 13);
    expect(runs).toEqual([{ start: '2026-09-01', end: runs[0]!.end, activities: 2 }]);
    expect(runs[0]!.end).toBe(buildRuns([{ id: 'x', kind: 'volunteer', dateISO: '2026-09-01', lifetime: false }], 13)[0]!.end);
  });

  it('phase 2 backfills migrated Term Starts from the board, blank as "", and skips post-cutover gifts', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const gifts = new D1GiftsStore(env.DB);
    const base = { ownerItemId: 'bf-owner', ownerBoardId: '20', amountCents: 500, fiscalYear: 2019, status: 'Received' };
    await gifts.refreshFacts([
      { ...base, mondayItemId: 'bf-1', giftDateISO: '2019-01-01' }, { ...base, mondayItemId: 'bf-2', giftDateISO: '2019-02-01' },
      { ...base, mondayItemId: 'bf-3', giftDateISO: '2026-11-01', fiscalYear: 2027 } ], 'import', 'now');
    const d = deps({ columnText: { 'bf-1': { ts: '2019-01-01 00:00' }, 'bf-2': { ts: '' } } }, sent);
    const last: MembershipDetail = { ...PASS, phase: 'backfill-terms' };
    const report = await runMembership(d, d.now!, { all: false, since: null }, last);   // nightly continuation
    expect(report.detail).toMatchObject({ phase: 'enqueue', loadedAtISO: '2027-12-03T10:00:00.000Z' });   // phase 2 finished
    const rows = await gifts.giftsForOwner('bf-owner');
    expect(rows.find((g) => g.mondayItemId === 'bf-1')?.termStart).toBe('2019-01-01');
    expect(rows.find((g) => g.mondayItemId === 'bf-2')?.termStart).toBe('');
    expect(rows.find((g) => g.mondayItemId === 'bf-3')?.termStart).toBeNull();
    expect((report.detail as MembershipDetail).backfilled).toBeGreaterThanOrEqual(2);
  });

  const seedGifts = (owners: [string, string][]) => new D1GiftsStore(env.DB).refreshFacts(owners.map(([ownerItemId, ownerBoardId]) => ({
    mondayItemId: `gift-${ownerItemId}`, ownerItemId, ownerBoardId, amountCents: 500, giftDateISO: '2020-01-01', fiscalYear: 2020, status: 'Received' })), 'import', 'now');

  it('phase 3 enqueues owners with a gift on a membership board plus check-in-only owners, once, skipping those recomputed since the given instant', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({}, sent);
    await seedGifts([['q-a', '20'], ['q-b', '20'], ['q-c', '28'], ['q-org', '13']]);   // '13' has no membership columns
    const volunteers = new D1VolunteerActivityStore(env.DB);
    await volunteers.upsert({ registrationItemId: 'q-r', boardId: '7', ownerItemId: 'q-vol', ownerBoardId: '28',
      activityDateISO: '2027-01-01', hours: null, qualifies: true, source: 'sweep' }, 'now');
    await volunteers.upsert({ registrationItemId: 'q-r99', boardId: '7', ownerItemId: 'q-elsewhere', ownerBoardId: '99',   // unconfigured board
      activityDateISO: '2027-01-01', hours: null, qualifies: true, source: 'sweep' }, 'now');
    await new D1OwnerRecomputesStore(env.DB).record({ ownerItemId: 'q-b', ownerBoardId: '20', fetchedAt: '2026-10-18T01:00:00Z', writtenAt: '2026-10-18T01:01:00Z' });
    const last: MembershipDetail = { ...PASS, since: '2026-10-18T00:00:00Z' };
    const report = await runMembership(d, d.now!, { all: false, since: null }, last);
    expect(sent.map((m) => [m.ownerItemId, m.ownerBoardId]).sort()).toEqual([['q-a', '20'], ['q-c', '28'], ['q-vol', '28']]);
    expect(sent.every((m) => m.donationItemId === 'custodian:membership')).toBe(true);
    expect(sent.every((m) => m.bulk === true)).toBe(true); // a full backfill is paced against Monday's daily limit
    expect(report.detail).toMatchObject({ phase: 'enqueue', remaining: 0, enqueued: 3 });
  });

  it('phase 3, with the Membership Terms board, also enqueues people who are members only by People\'s dates', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [
      { id: 'q-since', text: { msince: '2018-04-01', mt: 'Member' } }, { id: 'q-life', text: { msince: null, mt: 'Lifetime' } },
      { id: 'q-none', text: { msince: null, mt: null } }, { id: 'q-a', text: { msince: '2019-01-01', mt: 'Member' } } ] } }, sent);
    d.config.donationRollups.membershipTerms = { boardId: 77,
      columns: { person: 'p', start: 's', end: 'e', kind: 'k', activities: 'a', runKey: 'rk', coversUntil: 'cu', firstName: 'fn', lastName: 'ln', voterEmail: 've' },
      kindLabels: { new: 'New', lapsedRenewal: 'Lapsed renewal', lifetime: 'Lifetime', fromPeople: 'From People' }, contactColumnsByBoard: {} };
    await seedGifts([['q-a', '20']]);
    await runMembership(d, d.now!, { all: false, since: null }, PASS);
    expect(sent.map((m) => [m.ownerItemId, m.ownerBoardId]).sort()).toEqual([['q-a', '20'], ['q-life', '20'], ['q-since', '20']]);
  });

  it('phase 3, without the Membership Terms board, does not page People', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({ pages: { '20': [{ id: 'q-since', text: { msince: '2018-04-01', mt: 'Member' } }] } }, sent);
    await runMembership(d, d.now!, { all: false, since: null }, PASS);
    expect(sent.map((m) => m.ownerItemId)).not.toContain('q-since');
  });

  it('loadedAtISO is the wall clock when phase 2 finishes, not the run start', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({}, sent);
    delete d.now;   // production: no pinned clock
    const report = await runMembership(d, new Date('2020-01-01T00:00:00Z'), { all: false, since: null }, { ...PASS, phase: 'backfill-terms' });
    expect((report.detail as MembershipDetail).loadedAtISO! > '2026-01-01').toBe(true);
  });

  it('phase 3 skips only owners recomputed after the load finished, not ones recomputed between since and then', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({}, sent);
    await seedGifts([['l-before', '20'], ['l-after', '20']]);
    const recomputes = new D1OwnerRecomputesStore(env.DB);
    await recomputes.record({ ownerItemId: 'l-before', ownerBoardId: '20', fetchedAt: '2026-10-18T12:00:00Z', writtenAt: '2026-10-18T12:01:00Z' });
    await recomputes.record({ ownerItemId: 'l-after', ownerBoardId: '20', fetchedAt: '2026-10-19T12:00:00Z', writtenAt: '2026-10-19T12:01:00Z' });
    const last: MembershipDetail = { ...PASS, since: '2026-10-18T00:00:00Z', loadedAtISO: '2026-10-19T00:00:00Z' };
    await runMembership(d, d.now!, { all: false, since: null }, last);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['l-before']);
    // With no since at all, loadedAtISO alone decides.
    sent.length = 0;
    await runMembership(d, d.now!, { all: false, since: null }, { ...PASS, loadedAtISO: '2026-10-19T00:00:00Z' });
    expect(sent.map((m) => m.ownerItemId)).toEqual(['l-before']);
  });

  it('phase 3 slices at ENQUEUE_PER_RUN and resumes from an owner-id cursor', async () => {
    const sent: RecomputeQueueMessage[] = [];
    await seedGifts(Array.from({ length: ENQUEUE_PER_RUN + 5 }, (_, i) => [`s-${String(i).padStart(5, '0')}`, '20'] as [string, string]));
    const d = deps({}, sent);
    const first = await runMembership(d, d.now!, { all: false, since: null }, PASS);
    expect(sent.length).toBe(ENQUEUE_PER_RUN);
    expect(first.detail).toMatchObject({ remaining: 5, cursor: `s-${String(ENQUEUE_PER_RUN - 1).padStart(5, '0')}` });
    const second = await runMembership(d, d.now!, { all: false, since: null }, first.detail as MembershipDetail);
    expect(sent.length).toBe(ENQUEUE_PER_RUN + 5);
    expect(second.detail).toMatchObject({ remaining: 0 });
  });

  it('anniversaries still run during an unfinished all=true pass, and the pass continues', async () => {
    const sent: RecomputeQueueMessage[] = [];
    await seedGifts([['p-giver', '20']]);
    const d = deps({ pages: { '20': [{ id: 'p-anniv', text: { mcts: '2026-11-03' } }] } }, sent);   // anniversary today
    const report = await runMembership(d, d.now!, { all: false, since: null }, PASS);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['p-anniv', 'p-giver']);
    expect(report.summary).toContain('enqueued 1 anniversary recompute(s)');
    expect(report.summary).toContain('enqueued 1 owners');
    expect(report.detail).toMatchObject({ all: true, phase: 'enqueue', remaining: 0, anniversariesThroughISO: '2027-12-03' });
  });

  it('phase 3 skips an owner whose board never resolved (a deleted attendee)', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({
      pages: { '8': [{ id: 'e1', text: { start: '2027-05-02 18:00' } }] },
      registrations: [
        { id: 'g1', attendeeItemId: 'gone', eventItemId: 'e1', attendanceLabel: 'Attended', roleLabel: 'Volunteer', hours: null },
        { id: 'g2', attendeeItemId: 'here', eventItemId: 'e1', attendanceLabel: 'Attended', roleLabel: 'Volunteer', hours: null } ],
      boardOf: { here: '20' },   // 'gone' is absent, so phase 1 stores ownerBoardId null
    }, sent);
    const report = await runMembership(d, d.now!, { all: true, since: null }, null);
    expect(sent.map((m) => m.ownerItemId)).toEqual(['here']);
    expect(report.detail).toMatchObject({ phase: 'enqueue', remaining: 0, enqueued: 1 });
  });

  it('a fresh all=true after a finished pass starts over at phase 1', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = deps({}, sent);
    const done: MembershipDetail = { ...PASS, cursor: 'zzz', remaining: 0, enqueued: 9 };
    const report = await runMembership(d, d.now!, { all: true, since: '2026-10-18T00:00:00Z' }, done);
    expect(report.detail).toMatchObject({ all: true, since: '2026-10-18T00:00:00Z', loaded: 0 });
  });
});

describe('membership duty — nightly load of the Volunteers board', () => {
  beforeEach(async () => {
    await env.DB.batch(['volunteer_activity', 'owner_recomputes', 'gifts', 'custodian_runs'].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  });
  type Shift = NonNullable<Fake['shifts']>[number];
  const shift = (over: Partial<Shift> = {}): Shift =>
    ({ id: 'n1', volunteerItemId: 'nv', dateISO: '2026-09-01', hours: null, statusLabel: 'Completed', historical: false, ...over });
  const nightly = (shifts: Shift[], sent: RecomputeQueueMessage[], wrap?: (d: CustodianDeps) => CustodianDeps) => {
    const d = deps({ shifts, boardOf: { nv: '20', nw: '28' } }, sent);
    d.config.donationRollups.volunteerBoards = [];
    d.config.donationRollups.historicalVolunteerBoards = [{ ...HIST_BOARD, columns: { ...HIST_BOARD.columns, historical: 'hist' } }];
    return wrap ? wrap(d) : d;
  };
  const run = (d: CustodianDeps) => runMembership(d, d.now!, { all: false, since: null }, null);
  const owners = (sent: RecomputeQueueMessage[]) => sent.map((m) => [m.ownerItemId, m.ownerBoardId]);

  it('loads a new Completed row and enqueues exactly its owner; a second run, and an unchanged board, enqueue nothing', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = nightly([shift(), shift({ id: 'n2', volunteerItemId: 'nw', statusLabel: 'RSVP' })], sent);
    const first = await run(d);
    expect(owners(sent)).toEqual([['nv', '20']]);   // the RSVP row is stored, but counts for no one
    expect(first.summary).toContain('2 volunteer row(s) changed, enqueued 1 owner(s)');
    const store = new D1VolunteerActivityStore(env.DB);
    expect(await store.forOwner('nv')).toEqual([expect.objectContaining({ registrationItemId: 'n1', activityDateISO: '2026-09-01', qualifies: true, source: 'historical' })]);
    sent.length = 0;
    await run(d);
    expect(sent).toEqual([]);
  });

  it('a row that turns from RSVP to Completed enqueues its owner; one that turns to Canceled enqueues the owner it counted for', async () => {
    const sent: RecomputeQueueMessage[] = [];
    await run(nightly([shift({ statusLabel: 'RSVP' })], sent));
    expect(sent).toEqual([]);
    await run(nightly([shift({ statusLabel: 'Completed' })], sent));
    expect(owners(sent)).toEqual([['nv', '20']]);
    sent.length = 0;
    await run(nightly([shift({ statusLabel: 'Canceled' })], sent));
    expect(owners(sent)).toEqual([['nv', '20']]);
  });

  it('with pendingStatusLabels: an upcoming RSVP enqueues its owner and is stored pending; once its date passes it enqueues them again', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const withPending = (d: CustodianDeps) => {
      const b = d.config.donationRollups.historicalVolunteerBoards[0]!;
      d.config.donationRollups.historicalVolunteerBoards = [{ ...b, pendingStatusLabels: ['RSVP', 'Confirmed'] }];
      return d;
    };
    // now = 2027-12-03
    await run(nightly([shift({ statusLabel: 'RSVP', dateISO: '2027-12-20' })], sent, withPending));
    expect(owners(sent)).toEqual([['nv', '20']]);
    const store = new D1VolunteerActivityStore(env.DB);
    expect(await store.hasPendingSignUp('nv')).toBe(true);
    expect(await store.forOwner('nv')).toEqual([]);   // pending never counts as activity
    sent.length = 0;
    await run(nightly([shift({ statusLabel: 'RSVP', dateISO: '2027-12-20' })], sent, withPending));
    expect(sent).toEqual([]);
    // The same row, its date now past: no longer pending, so its owner is recomputed out of Pending.
    await run(nightly([shift({ statusLabel: 'RSVP', dateISO: '2027-12-02' })], sent, withPending));
    expect(owners(sent)).toEqual([['nv', '20']]);
    expect(await store.hasPendingSignUp('nv')).toBe(false);
  });

  it('a Canceled or past sign-up is never pending, and a board without pendingStatusLabels stores none', async () => {
    const sent: RecomputeQueueMessage[] = [];
    await run(nightly([shift({ statusLabel: 'RSVP', dateISO: '2027-12-20' })], sent));
    expect(sent).toEqual([]);
    expect(await new D1VolunteerActivityStore(env.DB).hasPendingSignUp('nv')).toBe(false);
  });

  it('a row re-pointed to another person enqueues both people', async () => {
    const sent: RecomputeQueueMessage[] = [];
    await run(nightly([shift()], sent));
    sent.length = 0;
    await run(nightly([shift({ volunteerItemId: 'nw' })], sent));
    expect(owners(sent).sort()).toEqual([['nv', '20'], ['nw', '28']]);
  });

  it('under the write switch off it computes but stores and enqueues nothing', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const d = nightly([shift()], sent, (live) => custodianDepsFor('dry-run', live,
      { worker: 'donation-rollups', environment: 'production', mode: 'off', logLevel: 'normal', piiKeys: DEFAULT_PII_KEYS, deliveryId: 'custodian:test' }));
    const report = await run(d);
    log.mockRestore();
    expect(sent).toEqual([]);
    expect(report.summary).toContain('1 volunteer row(s) changed');
    expect(await new D1VolunteerActivityStore(env.DB).forOwner('nv')).toEqual([]);
  });

  const stored = (id: string) => new D1VolunteerActivityStore(env.DB).forOwner(id);

  it('(a) a failed enqueue stores nothing and reports not ok; the next run re-detects and enqueues', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = nightly([shift()], sent);
    d.queue = { sendBatch: async () => { throw new Error('queue down'); } };
    expect((await run(d)).ok).toBe(false);
    expect(await stored('nv')).toEqual([]);
    d.queue = { sendBatch: async (m) => { sent.push(...m); } };
    await run(d);
    expect(owners(sent)).toEqual([['nv', '20']]);
    expect(await stored('nv')).toHaveLength(1);
  });

  it('owners are enqueued with a delay, so the rows are stored before a recompute reads them', async () => {
    const calls: unknown[] = [];
    const d = nightly([shift()], []);
    d.queue = { sendBatch: async (_m, opts) => { calls.push(opts); } };
    await run(d);
    expect(calls).toEqual([{ delaySeconds: 120 }]);
  });

  it('(b) a Monday failure on the second board stores and enqueues nothing for the first either', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = nightly([shift()], sent);
    d.config.donationRollups.historicalVolunteerBoards = [...d.config.donationRollups.historicalVolunteerBoards, { ...HIST_BOARD, boardId: 10 }];
    const real = d.mondayClient.pageHistoricalShifts.bind(d.mondayClient);
    d.mondayClient = { ...d.mondayClient, pageHistoricalShifts: async (board, cursor) => {
      if (board.boardId === 10) throw new Error('monday down');
      return real(board, cursor);
    } };
    const report = await run(d);
    expect(report.ok).toBe(false);
    expect(sent).toEqual([]);
    expect(await stored('nv')).toEqual([]);
  });

  it('(c) an upsert failure after a successful enqueue leaves the rows unstored; the next run re-enqueues (a duplicate) and stores them', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = nightly([shift()], sent);
    const real = d.volunteers;
    d.volunteers = Object.assign(Object.create(real), { upsertMany: async () => { throw new Error('d1 down'); } });
    expect((await run(d)).ok).toBe(false);
    expect(owners(sent)).toEqual([['nv', '20']]);
    expect(await stored('nv')).toEqual([]);
    d.volunteers = real;
    await run(d);
    expect(owners(sent)).toEqual([['nv', '20'], ['nv', '20']]);
    expect(await stored('nv')).toHaveLength(1);
    await run(d);
    expect(sent).toHaveLength(2);
  });

  it('(d) more changed owners than the cap: exactly the cap is enqueued and stored tonight, the rest tomorrow, none lost or repeated', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const n = ENQUEUE_PER_RUN + 5;
    const ids = Array.from({ length: n }, (_, i) => `c${String(i).padStart(5, '0')}`);
    const d = deps({ shifts: ids.map((id) => shift({ id: `s-${id}`, volunteerItemId: id })), boardOf: Object.fromEntries(ids.map((id) => [id, '20'])) }, sent);
    d.config.donationRollups.volunteerBoards = [];
    d.config.donationRollups.historicalVolunteerBoards = [{ ...HIST_BOARD, columns: { ...HIST_BOARD.columns, historical: 'hist' } }];
    const first = await run(d);
    expect(sent).toHaveLength(ENQUEUE_PER_RUN);
    expect(first.ok).toBe(true);
    expect(first.summary).toContain('5 more change(s) remain');
    expect((await d.volunteers.forBoard('9'))).toHaveLength(ENQUEUE_PER_RUN);
    await run(d);
    expect(sent).toHaveLength(n);
    expect(new Set(sent.map((m) => m.ownerItemId)).size).toBe(n);
    expect((await d.volunteers.forBoard('9'))).toHaveLength(n);
    await run(d);
    expect(sent).toHaveLength(n);
  });

  it('an all=true pass still loads and enqueues as before (the nightly load does not run on it)', async () => {
    const sent: RecomputeQueueMessage[] = [];
    const d = nightly([shift()], sent);
    const report = await runMembership(d, d.now!, { all: true, since: null }, null);
    expect(owners(sent)).toEqual([['nv', '20']]);
    expect(report.summary).not.toContain('volunteer row(s) changed');
  });
});

describe('membership duty — nightly lapse', () => {
  // now = 2027-12-03. Each person is both on the paged board and in the fresh by-id read.
  type P = { id: string; ms: string | null; mt: string | null; muntil: string | null };
  const people = (ps: P[], fresh: Partial<Record<string, Partial<P>>> = {}): Fake => ({
    pages: { '20': ps.map((p) => ({ id: p.id, text: { ms: p.ms, mt: p.mt, muntil: p.muntil } })) },
    columnText: Object.fromEntries(ps.map((p) => [p.id, { ms: p.ms, mt: p.mt, muntil: p.muntil, ...fresh[p.id] }])),
    writes: [],
  });
  const run = (d: CustodianDeps) => runMembership(d, d.now!, { all: false, since: null }, null);

  it('sets Lapsed on Active non-Lifetime people whose Member Until is before today, and no one else', async () => {
    const f = people([
      { id: 'yesterday', ms: 'Active', mt: 'Member', muntil: '2027-12-02' },
      { id: 'long-ago', ms: 'Active', mt: 'Member', muntil: '2026-10-30' },
      { id: 'no-tier', ms: 'Active', mt: null, muntil: '2027-11-14' },
      { id: 'today', ms: 'Active', mt: 'Member', muntil: '2027-12-03' },
      { id: 'future', ms: 'Active', mt: 'Member', muntil: '2028-01-01' },
      { id: 'blank-until', ms: 'Active', mt: 'Member', muntil: null },
      { id: 'lifetime', ms: 'Active', mt: 'Lifetime', muntil: '2020-01-01' },
      { id: 'already', ms: 'Lapsed', mt: 'Member', muntil: '2027-01-01' },
      { id: 'no-status', ms: null, mt: 'Member', muntil: '2027-01-01' },
    ]);
    const report = await run(deps(f, []));
    expect(report.ok).toBe(true);
    expect(f.writes).toEqual(['yesterday', 'long-ago', 'no-tier'].map((itemId) => ({ boardId: 20, itemId, values: { ms: { label: 'Lapsed' } } })));
    expect(report.summary).toContain('lapsed 3 of 3');
  });

  it('re-reads each candidate first and skips anyone a recompute has since renewed or removed', async () => {
    const f = people([
      { id: 'renewed', ms: 'Active', mt: 'Member', muntil: '2027-11-01' },
      { id: 'gone', ms: 'Active', mt: 'Member', muntil: '2027-11-01' },
      { id: 'still', ms: 'Active', mt: 'Member', muntil: '2027-11-01' },
    ], { renewed: { muntil: '2028-12-03' } });
    delete f.columnText!['gone'];
    await run(deps(f, []));
    expect(f.writes!.map((w) => w.itemId)).toEqual(['still']);
  });

  it('stops at the run’s write budget and reports the rest as left for the next run', async () => {
    const f = people(['a', 'b', 'c'].map((id) => ({ id, ms: 'Active', mt: 'Member', muntil: '2027-01-01' })));
    const d = deps(f, []);
    d.writeBudget = new WriteBudget(2);
    const report = await run(d);
    expect(f.writes!.map((w) => w.itemId)).toEqual(['a', 'b']);
    expect(report.summary).toContain('lapsed 2 of 3');
    expect(LAPSE_WRITES_PER_RUN).toBeGreaterThan(0);
  });

  it('one failed write does not stop the rest, and reports not ok; a rate limit ends the run', async () => {
    const f = people(['a', 'b', 'c'].map((id) => ({ id, ms: 'Active', mt: 'Member', muntil: '2027-01-01' })));
    f.failWrite = (id) => (id === 'a' ? new Error('locked') : null);
    const report = await run(deps(f, []));
    expect(report.ok).toBe(false);
    expect(f.writes!.map((w) => w.itemId)).toEqual(['b', 'c']);

    const g = people(['a', 'b'].map((id) => ({ id, ms: 'Active', mt: 'Member', muntil: '2027-01-01' })));
    g.failWrite = () => new MondayRateLimitError('429', 60);
    await expect(run(deps(g, []))).rejects.toBeInstanceOf(MondayRateLimitError);
  });

  it('under the write switch off it reports who would lapse but writes nothing', async () => {
    const f = people([{ id: 'a', ms: 'Active', mt: 'Member', muntil: '2027-01-01' }]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const d = custodianDepsFor('dry-run', deps(f, []),
      { worker: 'donation-rollups', environment: 'production', mode: 'off', logLevel: 'normal', piiKeys: DEFAULT_PII_KEYS, deliveryId: 'custodian:test' });
    const report = await run(d);
    log.mockRestore();
    expect(f.writes).toEqual([]);
    expect(report.summary).toContain('lapsed 1 of 1');
  });
});
