import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { selectOutbound, toDtdImportCsv, type OutboundRow } from './outbound';
import { recordExports, confirmExport } from '../db/pushes';
import { validateConfig, type DtdSyncConfig } from '../config';
import type { DonationItem, DtdMondayClient, PersonItem } from '../monday/client';
import sandbox from '../../config/sandbox.json';

const NOW = new Date('2026-12-01T20:00:00Z');
const HEADER = 'Campaign,Identifier,Donation Amount,Email,Phone,First Name,Last Name,Company,Timestamp';

function config(allowEmails: DtdSyncConfig['push']['allowEmails'] = '*'): DtdSyncConfig {
  const c = validateConfig(sandbox);
  return { ...c, push: { ...c.push, allowEmails, backfillFromISO: null } };
}
function gift(id: string, over: Partial<DonationItem> = {}): DonationItem {
  return {
    id, amount: 25, date: '2026-11-28', status: 'Received', giftType: 'Donation', funraiseId: null, salesforceId: null,
    benevityTransactionId: null, anonymous: false, donorItemId: `p${id}`, matchedByItemId: null, matchesGiftItemId: null,
    matchPairing: null, matchStatus: null, sentToDtd: null, updatedAt: '', ...over,
  };
}
function person(id: string, over: Partial<PersonItem> = {}): PersonItem {
  return { id, email: `${id}@example.org`, householdEmail: null, firstName: 'Pat', lastName: 'Rivera', phone: null, ...over };
}

// listDonationsDatedSince honors the floor it is asked for; getDonations serves the ledger's ids.
function fakeMonday(gifts: DonationItem[], people: PersonItem[]): DtdMondayClient {
  return {
    listDonationsDatedSince: async (floor: string) => gifts.filter((g) => g.date !== null && g.date >= floor),
    getDonations: async (ids: string[]) => gifts.filter((g) => ids.includes(g.id)),
    getPeople: async (ids: string[]) => people.filter((p) => ids.includes(p.id)),
  } as unknown as DtdMondayClient;
}

beforeEach(async () => { await env.DB.prepare('DELETE FROM pushes').run(); });

describe('selectOutbound', () => {
  it('selects eligible gifts in the 45-day window that are not confirmed', async () => {
    const gifts = [gift('1'), gift('2'), gift('3', { funraiseId: 'fr-9' }), gift('4', { giftType: 'Matching Donation' })];
    const people = ['p1', 'p2', 'p3', 'p4'].map((id) => person(id));
    await recordExports(env.DB, [{ mondayItemId: '2', giftDate: '2026-11-28' }], '2026-11-29T00:00:00Z');
    await confirmExport(env.DB, '2', '2026-11-30T00:00:00Z');
    const rows = await selectOutbound({ monday: fakeMonday(gifts, people), db: env.DB, config: config() }, NOW);
    expect(rows).toEqual([{ itemId: '1', amount: 25, email: 'p1@example.org', phone: null, firstName: 'Pat', lastName: 'Rivera', giftDate: '2026-11-28' }]);
  });

  it('keeps an unconfirmed gift older than 45 days until 90 days past its gift date, then drops it', async () => {
    const gifts = [gift('1', { date: '2026-09-25' }), gift('2', { date: '2026-08-20' }), gift('3', { date: '2026-09-25' })];
    const people = ['p1', 'p2', 'p3'].map((id) => person(id));
    // 1 and 2 were exported and never confirmed; 3 was never exported, so it is outside the 45-day window.
    await recordExports(env.DB, [{ mondayItemId: '1', giftDate: '2026-09-25' }, { mondayItemId: '2', giftDate: '2026-08-20' }], '2026-09-26T00:00:00Z');
    const rows = await selectOutbound({ monday: fakeMonday(gifts, people), db: env.DB, config: config() }, NOW);
    expect(rows.map((r) => r.itemId)).toEqual(['1']);
  });

  it('uses personal email, else household email', async () => {
    const gifts = [gift('1'), gift('2'), gift('3')];
    const people = [
      person('p1', { email: 'me@example.org', householdEmail: 'home@example.org' }),
      person('p2', { email: null, householdEmail: 'home@example.org' }),
      person('p3', { email: ' ', householdEmail: null }),
    ];
    const rows = await selectOutbound({ monday: fakeMonday(gifts, people), db: env.DB, config: config() }, NOW);
    expect(rows.map((r) => [r.itemId, r.email])).toEqual([['1', 'me@example.org'], ['2', 'home@example.org']]);
  });

  it('sandbox: only emails in push.allowEmails', async () => {
    const gifts = [gift('1'), gift('2')];
    const people = [person('p1', { email: 'Ok@example.org' }), person('p2', { email: 'other@example.org' })];
    const rows = await selectOutbound({ monday: fakeMonday(gifts, people), db: env.DB, config: config(['ok@example.org']) }, NOW);
    expect(rows.map((r) => r.itemId)).toEqual(['1']);
    expect(await selectOutbound({ monday: fakeMonday(gifts, people), db: env.DB, config: config(null) }, NOW)).toEqual([]);
  });
});

describe('selectOutbound expired unconfirmed', () => {
  // NOW is 2026-12-01, so the 90-day keep floor is 2026-09-02 and last week's was 2026-08-26.
  it('reports each unconfirmed export whose gift date crossed the floor since last week, once', async () => {
    await recordExports(env.DB, [
      { mondayItemId: 'a', giftDate: '2026-08-30' }, // crossed this week
      { mondayItemId: 'b', giftDate: '2026-08-26' }, // crossed this week (first day)
      { mondayItemId: 'c', giftDate: '2026-08-20' }, // reported in an earlier week
      { mondayItemId: 'd', giftDate: '2026-09-05' }, // still kept
      { mondayItemId: 'e', giftDate: '2026-08-31' }, // confirmed, so nothing expired
    ], '2026-08-31T00:00:00Z');
    await confirmExport(env.DB, 'e', '2026-09-01T00:00:00Z');
    const skips: string[] = [];
    await selectOutbound({ monday: fakeMonday([], []), db: env.DB, config: config() }, NOW, (r) => skips.push(r));
    expect(skips).toEqual(['expired-unconfirmed', 'expired-unconfirmed']);
  });
});

describe('selectOutbound email shape', () => {
  it.each([['=', '=cmd@example.org'], ['@', '@example.org'], ['+', '+x@example.org'], ['two @', 'a@b@example.org'], ['space', 'a b@example.org']])(
    'skips a gift whose email starts with or contains %s', async (_n, email) => {
      const skips: string[] = [];
      const rows = await selectOutbound({ monday: fakeMonday([gift('1')], [person('p1', { email })]), db: env.DB, config: config() }, NOW, (r) => skips.push(r));
      expect(rows).toEqual([]);
      expect(skips).toEqual(['unsafe-email']);
    });
});

describe('toDtdImportCsv', () => {
  it('keeps +1 415-555-0100 as the phone', () => {
    const r: OutboundRow = { itemId: '1', amount: 5, email: 'a@example.org', phone: '+1 415-555-0100', firstName: 'A', lastName: 'B', giftDate: '2026-11-30' };
    expect(toDtdImportCsv([r], 'S').split('\r\n')[1]).toBe('S,monday-1,5.00,a@example.org,+1 415-555-0100,A,B,,2026-11-30');
  });
  it('blanks a phone of =1+1', () => {
    const r: OutboundRow = { itemId: '1', amount: 5, email: 'a@example.org', phone: '=1+1', firstName: 'A', lastName: 'B', giftDate: '2026-11-30' };
    expect(toDtdImportCsv([r], 'S').split('\r\n')[1]).toBe('S,monday-1,5.00,a@example.org,,A,B,,2026-11-30');
  });
});

describe('toDtdImportCsv', () => {
  const row = (over: Partial<OutboundRow> = {}): OutboundRow => ({
    itemId: '123', amount: 25, email: 'pat@example.org', phone: '+14155550123', firstName: 'Pat', lastName: 'Rivera', giftDate: '2026-11-30', ...over,
  });

  it("writes DTD's header and one row per gift", () => {
    const [header, line, rest] = toDtdImportCsv([row()], 'SVBC').split('\r\n');
    expect(header).toBe(HEADER);
    expect(line).toBe('SVBC,monday-123,25.00,pat@example.org,+14155550123,Pat,Rivera,,2026-11-30');
    expect(rest).toBe('');
  });
  it('leaves Phone empty when there is none', () => {
    expect(toDtdImportCsv([row({ phone: null })], 'SVBC').split('\r\n')[1]).toBe('SVBC,monday-123,25.00,pat@example.org,,Pat,Rivera,,2026-11-30');
  });
  it('neutralizes a first name starting with =', () => {
    const line = toDtdImportCsv([row({ firstName: '=HYPERLINK("x")' })], 'SVBC').split('\r\n')[1];
    expect(line).toContain(`"'=HYPERLINK(""x"")"`);
    expect(line).not.toMatch(/,=/);
  });
  it('quotes a field containing a comma or quote', () => {
    const line = toDtdImportCsv([row({ lastName: 'Smith, Jr.', firstName: 'Pat "P"' })], 'SVBC').split('\r\n')[1];
    expect(line).toContain(',"Pat ""P""","Smith, Jr.",');
  });
  it('writes only the header for no rows', () => {
    expect(toDtdImportCsv([], 'SVBC')).toBe(`${HEADER}\r\n`);
  });
});
