import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:workers';
import { applyRecords, type ApplyDeps, type ApplyResult } from './applyRecords';
import { validateConfig } from '../config';
import type { DtdDonation } from '../dtd/types';
import type { DonationItem, DtdMondayClient, PersonItem } from '../monday/client';
import { getRecord, upsertRecord, type StoredRecord } from '../db/records';
import { getExport, recordExports } from '../db/pushes';
import { MondayApiError } from '../monday/graphql';
import sandbox from '../../config/sandbox.json';

const config = validateConfig(sandbox);
const D = config.donations;
const P = config.people;
const NOW = new Date('2026-11-03T12:00:00Z');
const LATER = new Date('2026-11-10T13:00:00Z');

function item(over: Partial<DonationItem> = {}): DonationItem {
  return {
    id: '500', amount: 50, date: '2026-10-01', status: 'Received', giftType: 'Donation', funraiseId: 'fr-1',
    salesforceId: null, benevityTransactionId: null, anonymous: false, donorItemId: '900', matchedByItemId: null,
    matchesGiftItemId: null, matchPairing: null, matchStatus: null, sentToDtd: null, updatedAt: '', ...over,
  };
}
function person(over: Partial<PersonItem> = {}): PersonItem {
  return { id: '900', email: 'pat@example.org', householdEmail: null, firstName: 'Pat', lastName: 'Example', phone: null, ...over };
}
function rec(over: Partial<DtdDonation> = {}): DtdDonation {
  return {
    donation_identifier: 'fr-1', source: null, donation_datetime: '2026-10-01T08:00:00-07:00',
    donor_email: 'pat@example.org', donation_amount: null, company_name: 'Example Corp', doublethedonation_company_id: null,
    status: 'Waiting for Donor', matching_gift_status: null, employer_identification_status: 'identified',
    matched_amount: null, plugin_link: null, ...over,
  };
}
const mondayRec = (id: string, over: Partial<DtdDonation> = {}) => rec({ donation_identifier: `monday-${id}`, source: 'CSV Import', ...over });
const exportItem = (id: string) => recordExports(env.DB, [{ mondayItemId: id, giftDate: '2026-10-01' }], '2026-11-01T00:00:00.000Z');

interface Harness {
  deps: ApplyDeps;
  donationWrites: { id: string; values: Record<string, unknown> }[];
  personWrites: { id: string; values: Record<string, unknown> }[];
  lookups: string[];
  items: Map<string, DonationItem>;
  people: Map<string, PersonItem>;
  state: { failDonationWrite: boolean };
}

function harness(): Harness {
  const h: Harness = { donationWrites: [], personWrites: [], lookups: [], items: new Map(), people: new Map(), state: { failDonationWrite: false }, deps: undefined as unknown as ApplyDeps };
  h.people.set('900', person());
  const monday: Partial<DtdMondayClient> = {
    findDonationByFunraiseId: async (id) => { h.lookups.push(`fr:${id}`); return [...h.items.values()].find((i) => i.funraiseId === id) ?? null; },
    findDonationBySalesforceId: async (id) => { h.lookups.push(`sf:${id}`); return [...h.items.values()].find((i) => i.salesforceId === id) ?? null; },
    getDonation: async (id) => { h.lookups.push(`id:${id}`); return h.items.get(id) ?? null; },
    getPeople: async (ids) => ids.flatMap((i) => h.people.get(i) ?? []),
    updateDonation: async (id, values) => {
      if (h.state.failDonationWrite) throw new Error('monday down');
      h.donationWrites.push({ id, values });
    },
    updatePerson: async (id, values) => { h.personWrites.push({ id, values }); },
  };
  h.deps = { monday: monday as DtdMondayClient, db: env.DB, config };
  return h;
}

const counts = (over: Partial<ApplyResult>): ApplyResult => ({ rows: 0, written: 0, unchanged: 0, confirmed: 0, unresolved: 0, notOnPeople: 0, ownMismatch: 0, ownMismatchIds: [], ...over });

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM dtd_records').run();
  await env.DB.prepare('DELETE FROM pushes').run();
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('applyRecords', () => {
  it('writes Match Status, raw stage and company for a Funraise record, and the company on People', async () => {
    const h = harness();
    h.items.set('500', item());
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, written: 1 }));
    expect(h.donationWrites).toEqual([{
      id: '500',
      values: { [D.matchStatus]: { label: 'Waiting for donor' }, [D.dtdStatusRaw]: 'Waiting for Donor', [D.matchCompany]: 'Example Corp' },
    }]);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: false, companyName: 'Example Corp', donationDatetime: '2026-10-01T15:00:00.000Z' });
  });

  it('People gets DTD Company only (no company id, no link)', async () => {
    const h = harness();
    h.items.set('500', item());
    await applyRecords(h.deps, [rec({ doublethedonation_company_id: 'c-7', plugin_link: 'https://example.org/match/abc' })], NOW);
    expect(h.personWrites).toEqual([{ id: '900', values: { [P.dtdCompany]: 'Example Corp' } }]);
  });

  it('keys Match Status on the stage, never on matching_gift_status', async () => {
    const h = harness();
    h.items.set('500', item());
    await applyRecords(h.deps, [rec({ status: 'Closed (Program Eligibility)', matching_gift_status: 'Match Initiated' })], NOW);
    expect(h.donationWrites[0]!.values[D.matchStatus]).toEqual({ label: 'Not eligible' });
  });

  it('an unknown stage maps to Other', async () => {
    const h = harness();
    h.items.set('500', item());
    await applyRecords(h.deps, [rec({ status: 'A Stage DTD Invented' })], NOW);
    expect(h.donationWrites[0]!.values[D.matchStatus]).toEqual({ label: 'Other' });
  });

  it('a paired gift stays Matched', async () => {
    const h = harness();
    h.items.set('500', item({ matchStatus: 'Matched' }));
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, unchanged: 1 }));
    expect(h.donationWrites).toEqual([]);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: false });
  });

  it('Funraise and Salesforce rows resolve as before', async () => {
    const h = harness();
    h.items.set('500', item());
    h.items.set('502', item({ id: '502', funraiseId: null, salesforceId: '006xx0000001' }));
    const result = await applyRecords(h.deps, [rec(), rec({ donation_identifier: '006xx0000001', source: 'Salesforce' })], NOW);
    expect(h.lookups).toEqual(['fr:fr-1', 'sf:006xx0000001']);
    expect(h.donationWrites.map((w) => w.id)).toEqual(['500', '502']);
    expect(result.written).toBe(2);
    expect(h.donationWrites.every((w) => !(D.sentToDtd in w.values))).toBe(true);
  });

  describe('monday-<id> rows', () => {
    it('resolve only when the ledger shows it exported', async () => {
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null }));
      expect(await applyRecords(h.deps, [mondayRec('501')], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
      expect(h.lookups).toEqual([]);
      expect(h.donationWrites).toEqual([]);
      expect(await getRecord(env.DB, 'monday-501')).toMatchObject({ mondayItemId: null, unmatched: true });
      await exportItem('501');
      await applyRecords(h.deps, [mondayRec('501')], LATER);
      expect(h.lookups).toEqual(['id:501']);
      expect(h.donationWrites.map((w) => w.id)).toEqual(['501']);
    });

    it('ignore an API-era ledger row that was only recorded as failed', async () => {
      await env.DB.prepare("INSERT INTO pushes (monday_item_id, dtd_identifier, state) VALUES ('501', 'monday-501', 'failed')").run();
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null }));
      await applyRecords(h.deps, [mondayRec('501')], NOW);
      expect(h.lookups).toEqual([]);
      expect(h.donationWrites).toEqual([]);
    });

    it('a matching row confirms the export and sets Sent to DTD', async () => {
      await exportItem('501');
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null }));
      const result = await applyRecords(h.deps, [mondayRec('501')], NOW);
      expect(result).toEqual(counts({ rows: 1, written: 1, confirmed: 1 }));
      expect(h.donationWrites).toEqual([{
        id: '501',
        values: {
          [D.matchStatus]: { label: 'Waiting for donor' }, [D.dtdStatusRaw]: 'Waiting for Donor', [D.matchCompany]: 'Example Corp',
          [D.sentToDtd]: { date: '2026-11-03' },
        },
      }]);
      expect((await getExport(env.DB, '501'))!.confirmedAt).toBe(NOW.toISOString());
    });

    it('confirm a Matched gift too, writing only Sent to DTD', async () => {
      await exportItem('501');
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null, matchStatus: 'Matched' }));
      const result = await applyRecords(h.deps, [mondayRec('501')], NOW);
      expect(result).toEqual(counts({ rows: 1, written: 1, confirmed: 1 }));
      expect(h.donationWrites).toEqual([{ id: '501', values: { [D.sentToDtd]: { date: '2026-11-03' } } }]);
    });

    it('with a different email write nothing, count ownMismatch and leave the export unconfirmed', async () => {
      await exportItem('501');
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null }));
      const result = await applyRecords(h.deps, [mondayRec('501', { donor_email: 'attacker@evil.example' })], NOW);
      expect(result).toEqual(counts({ rows: 1, ownMismatch: 1, ownMismatchIds: ['501'] }));
      expect(h.donationWrites).toEqual([]);
      expect(h.personWrites).toEqual([]);
      expect((await getExport(env.DB, '501'))!.confirmedAt).toBeNull();
      expect(await getRecord(env.DB, 'monday-501')).toMatchObject({ mondayItemId: null, unmatched: true });
    });

    it('with an amount more than 1% off write nothing and count ownMismatch', async () => {
      await exportItem('501');
      const h = harness();
      h.items.set('501', item({ id: '501', funraiseId: null, amount: 50 }));
      expect(await applyRecords(h.deps, [mondayRec('501', { donation_amount: 5000 })], NOW)).toMatchObject({ ownMismatch: 1, ownMismatchIds: ['501'] });
      expect(h.donationWrites).toEqual([]);
      expect((await getExport(env.DB, '501'))!.confirmedAt).toBeNull();
    });

    it('an item on another board is unresolved', async () => {
      await exportItem('888');
      const h = harness();
      expect(await applyRecords(h.deps, [mondayRec('888')], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
      expect(await getRecord(env.DB, 'monday-888')).toMatchObject({ mondayItemId: null, unmatched: true });
    });
  });

  it('applying the same records twice writes nothing the second time', async () => {
    await exportItem('501');
    const h = harness();
    h.items.set('500', item());
    h.items.set('501', item({ id: '501', funraiseId: null }));
    const records = [rec(), mondayRec('501')];
    expect(await applyRecords(h.deps, records, NOW)).toEqual(counts({ rows: 2, written: 2, confirmed: 1 }));
    h.donationWrites.length = 0;
    h.personWrites.length = 0;
    h.lookups.length = 0;
    expect(await applyRecords(h.deps, records, LATER)).toEqual(counts({ rows: 2, unchanged: 2 }));
    expect(h.donationWrites).toEqual([]);
    expect(h.personWrites).toEqual([]);
    expect(h.lookups).toEqual([]);
    expect((await getExport(env.DB, '501'))!.confirmedAt).toBe(NOW.toISOString());
  });

  it('writes again when the stage changes', async () => {
    const h = harness();
    h.items.set('500', item());
    await applyRecords(h.deps, [rec()], NOW);
    const second = await applyRecords(h.deps, [rec({ status: 'Closed (Program Eligibility)' })], LATER);
    expect(second.written).toBe(1);
    expect(h.donationWrites[1]!.values[D.matchStatus]).toEqual({ label: 'Not eligible' });
  });

  it('leaves an unmatched record stored for the next file, which lands it', async () => {
    const h = harness();
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: null, unmatched: true });
    h.items.set('500', item());
    expect(await applyRecords(h.deps, [rec()], LATER)).toEqual(counts({ rows: 1, written: 1 }));
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: false });
  });

  it('stores a record whose Monday write throws as retryable, logs it scrubbed, and finishes it with the next file', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const h = harness();
    h.items.set('500', item());
    h.deps.monday.updateDonation = async () => { throw new Error('column rejected value pat@example.org'); };
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: true });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain('dtd-sync: apply item fr-1 failed column rejected value [email]');
    expect(lines.join('\n')).not.toContain('pat@example.org');

    const h2 = harness();
    h2.items.set('500', item());
    await applyRecords(h2.deps, [rec()], LATER);
    expect(h2.donationWrites).toHaveLength(1);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ unmatched: false });
  });

  it('a Monday outage mid-file throws so the file retries, and the next delivery finishes the rest', async () => {
    const h = harness();
    h.items.set('500', item());
    h.items.set('501', item({ id: '501', funraiseId: 'fr-2' }));
    h.deps.monday.updateDonation = async (id, values) => {
      if (id === '501') throw new MondayApiError('Monday 429', { httpStatus: 429 });
      h.donationWrites.push({ id, values });
    };
    await expect(applyRecords(h.deps, [rec(), rec({ donation_identifier: 'fr-2' })], NOW)).rejects.toBeInstanceOf(MondayApiError);
    expect(h.donationWrites.map((w) => w.id)).toEqual(['500']);
    expect(await getRecord(env.DB, 'fr-2')).toMatchObject({ mondayItemId: '501', unmatched: true });

    const h2 = harness();
    h2.items.set('500', item());
    h2.items.set('501', item({ id: '501', funraiseId: 'fr-2' }));
    expect(await applyRecords(h2.deps, [rec(), rec({ donation_identifier: 'fr-2' })], LATER)).toEqual(counts({ rows: 2, written: 1, unchanged: 1 }));
    expect(h2.donationWrites.map((w) => w.id)).toEqual(['501']);
  });

  it('a non-outage Monday error stays a per-row failure', async () => {
    const h = harness();
    h.items.set('500', item());
    h.deps.monday.updateDonation = async () => { throw new MondayApiError('bad value', { httpStatus: 200, code: 'ColumnValueException' }); };
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
  });

  it('keeps a record retryable when updatePerson throws after updateDonation, then finishes it', async () => {
    const h = harness();
    h.items.set('500', item());
    const updatePerson = h.deps.monday.updatePerson;
    h.deps.monday.updatePerson = async () => { throw new Error('monday down'); };
    await applyRecords(h.deps, [rec()], NOW);
    expect(h.donationWrites).toHaveLength(1);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ unmatched: true });
    h.deps.monday.updatePerson = updatePerson;
    await applyRecords(h.deps, [rec()], LATER);
    expect(h.personWrites.map((w) => w.id)).toEqual(['900']);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ unmatched: false });
  });

  it('a Sent to DTD write that fails leaves the export unconfirmed, and the next file writes it', async () => {
    await exportItem('501');
    const h = harness();
    h.items.set('501', item({ id: '501', funraiseId: null }));
    h.state.failDonationWrite = true;
    await applyRecords(h.deps, [mondayRec('501')], NOW);
    expect((await getExport(env.DB, '501'))!.confirmedAt).toBeNull();
    h.state.failDonationWrite = false;
    expect((await applyRecords(h.deps, [mondayRec('501')], LATER)).confirmed).toBe(1);
    expect(h.donationWrites[0]!.values[D.sentToDtd]).toEqual({ date: '2026-11-10' });
  });

  it('carries an existing item id forward when a record cannot be resolved this file', async () => {
    const stored: StoredRecord = {
      donationIdentifier: 'fr-1', mondayItemId: '500', source: null, status: ':old', matchingGiftStatus: null,
      employerStatus: null, companyId: null, companyName: null, matchedAmount: null, donationDatetime: null,
      updatedSeenAt: '2026-10-01T00:00:00.000Z', unmatched: true, donorEmailHash: null, donationAmount: null,
    };
    await upsertRecord(env.DB, stored);
    const h = harness();
    await applyRecords(h.deps, [rec()], NOW);
    expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: true, status: 'Waiting for Donor' });
  });

  it('writes nothing for a donor that is not on People (an Organizations donor) and counts notOnPeople', async () => {
    const h = harness();
    h.items.set('500', item({ donorItemId: '777' }));
    expect(await applyRecords(h.deps, [rec()], NOW)).toEqual(counts({ rows: 1, notOnPeople: 1 }));
    expect(h.donationWrites).toEqual([]);
    expect(h.personWrites).toEqual([]);
    h.items.set('500', item({ donorItemId: null }));
    expect((await applyRecords(h.deps, [rec()], LATER)).notOnPeople).toBe(1);
    expect(h.donationWrites).toEqual([]);
  });

  describe('ownership check (DTD plugin key is public, so a record can be forged)', () => {
    const noWrites = (h: Harness) => { expect(h.donationWrites).toEqual([]); expect(h.personWrites).toEqual([]); };

    it('does not write when the donor email differs, and logs the item id without the email', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const h = harness();
      h.items.set('500', item());
      expect(await applyRecords(h.deps, [rec({ donor_email: 'attacker@evil.example' })], NOW)).toEqual(counts({ rows: 1, unresolved: 1 }));
      noWrites(h);
      expect(log).toHaveBeenCalledWith('dtd-sync: apply item 500 skipped: donor mismatch');
      expect(log.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/@/);
      const stored = await getRecord(env.DB, 'fr-1');
      expect(stored).toMatchObject({ mondayItemId: null, unmatched: true });
      expect(JSON.stringify(stored)).not.toContain('evil.example');
    });

    it('does not write when the DTD record has no email', async () => {
      const h = harness();
      h.items.set('500', item());
      await applyRecords(h.deps, [rec({ donor_email: null })], NOW);
      noWrites(h);
    });

    it('matches the email case-insensitively and trimmed, and accepts the household email', async () => {
      const h = harness();
      h.items.set('500', item());
      await applyRecords(h.deps, [rec({ donor_email: '  PAT@Example.ORG ' })], NOW);
      expect(h.donationWrites.map((w) => w.id)).toEqual(['500']);

      const h2 = harness();
      h2.items.set('500', item({ funraiseId: 'fr-2' }));
      h2.people.set('900', person({ householdEmail: 'Home@Example.org' }));
      await applyRecords(h2.deps, [rec({ donation_identifier: 'fr-2', donor_email: 'home@example.org' })], NOW);
      expect(h2.donationWrites.map((w) => w.id)).toEqual(['500']);
    });

    it('does not write when the amounts differ by more than 1%, and writes within 1%', async () => {
      const h = harness();
      h.items.set('500', item({ amount: 50 }));
      await applyRecords(h.deps, [rec({ donation_amount: 60 })], NOW);
      noWrites(h);
      await env.DB.prepare('DELETE FROM dtd_records').run();
      await applyRecords(h.deps, [rec({ donation_amount: 50.4 })], LATER);
      expect(h.donationWrites).toHaveLength(1);
    });

    it('skips the amount check when DTD sends no amount', async () => {
      const h = harness();
      h.items.set('500', item({ amount: 50 }));
      await applyRecords(h.deps, [rec({ donation_amount: null })], NOW);
      expect(h.donationWrites).toHaveLength(1);
    });

    it('never writes a mismatched record when a later file re-sends it, nor stores the raw email', async () => {
      const h = harness();
      h.items.set('500', item());
      const forged = [rec({ donor_email: 'attacker@evil.example' })];
      await applyRecords(h.deps, forged, NOW);
      await applyRecords(h.deps, forged, LATER);
      noWrites(h);
      const row = await env.DB.prepare('SELECT * FROM dtd_records WHERE donation_identifier = ?').bind('fr-1').first();
      expect(JSON.stringify(row)).not.toContain('evil.example');
      expect(row).toMatchObject({ unmatched: 1, monday_item_id: null });
    });

    it('keeps a verified row unchanged when a later DTD update has a different email', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const h = harness();
      h.items.set('500', item());
      await applyRecords(h.deps, [rec()], NOW);
      const before = await getRecord(env.DB, 'fr-1');
      expect(before).toMatchObject({ mondayItemId: '500', unmatched: false });
      h.donationWrites.length = 0;
      h.personWrites.length = 0;
      await applyRecords(h.deps, [rec({ donor_email: 'attacker@evil.example', status: 'Closed (Program Eligibility)', company_name: 'Evil Co' })], LATER);
      noWrites(h);
      expect(await getRecord(env.DB, 'fr-1')).toEqual(before);
      expect(log).toHaveBeenCalledWith('dtd-sync: apply item 500 kept: unverified update');
    });

    describe('a verified row changes only after re-verification', () => {
      async function verified() {
        const h = harness();
        h.items.set('500', item());
        await applyRecords(h.deps, [rec()], NOW);
        const before = await getRecord(env.DB, 'fr-1');
        expect(before).toMatchObject({ mondayItemId: '500', unmatched: false });
        h.donationWrites.length = 0;
        h.personWrites.length = 0;
        return { h, before, update: [rec({ status: 'Closed (Program Eligibility)', company_name: 'Other Co' })] };
      }

      it('keeps the row when the record no longer resolves', async () => {
        const { h, before, update } = await verified();
        h.items.clear();
        await applyRecords(h.deps, update, LATER);
        noWrites(h);
        expect(await getRecord(env.DB, 'fr-1')).toEqual(before);
      });

      it('keeps the row when the record resolves to a different item', async () => {
        const { h, before, update } = await verified();
        h.items.set('500', item({ funraiseId: null }));
        h.items.set('501', item({ id: '501' }));
        await applyRecords(h.deps, update, LATER);
        noWrites(h);
        expect(await getRecord(env.DB, 'fr-1')).toEqual(before);
      });

      it('keeps the row when the lookup throws', async () => {
        const { h, before, update } = await verified();
        h.deps.monday.findDonationByFunraiseId = async () => { throw new Error('monday down'); };
        await applyRecords(h.deps, update, LATER);
        noWrites(h);
        expect(await getRecord(env.DB, 'fr-1')).toEqual(before);
      });

      it('updates as before when the same item verifies', async () => {
        const { h, update } = await verified();
        await applyRecords(h.deps, update, LATER);
        expect(h.donationWrites).toHaveLength(1);
        expect(await getRecord(env.DB, 'fr-1')).toMatchObject({ mondayItemId: '500', unmatched: false, status: 'Closed (Program Eligibility)', companyName: 'Other Co' });
      });
    });
  });
});
