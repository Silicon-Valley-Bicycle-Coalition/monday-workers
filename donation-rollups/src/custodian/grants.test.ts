import { describe, it, expect } from 'vitest';
import { runGrants, missingGrants, fiscalYearOfLabel, dollars, GRANTS_LISTED_IN_ALERT, type GrantsDetail } from './grants';
import type { CustodianDeps, CustodianMondayClient } from './custodian';
import type { GrantRecord } from '../monday/client';
import type { DonationRollupsConfig, GrantGiftsConfig } from '../types';

const GRANTS: GrantGiftsConfig = { boardId: 70, columns: { status: 'st', fiscalYear: 'fy', donations: 'dn', amount: 'am' },
  statusLabels: ['Awarded', 'Completed'], fiscalYearsBack: 1 };
const FY = { startMonth: 7, timeZone: 'America/Los_Angeles' };
// A Wednesday and a Monday in FY2027 (Pacific).
const WEDNESDAY = new Date('2026-12-16T17:00:00Z');
const MONDAY = new Date('2026-12-14T17:00:00Z');

const grant = (id: string, over: Partial<GrantRecord> = {}): GrantRecord =>
  ({ id, name: `Grant ${id}`, statusLabel: 'Awarded', fiscalYearLabel: 'FY2026', amountCents: 100000, donationItemIds: [], ...over });

function deps(pages: GrantRecord[][], opts: { cfg?: GrantGiftsConfig | null; lastMissing?: string[] } = {}) {
  let call = 0;
  const cursors: (string | null)[] = [];
  const mondayClient = {
    async pageGrants(_cfg: GrantGiftsConfig, cursor: string | null) {
      cursors.push(cursor);
      const items = pages[call] ?? [];
      call += 1;
      return { items, cursor: call < pages.length ? `c${call}` : null };
    },
  } as unknown as CustodianMondayClient;
  const lastRuns = opts.lastMissing === undefined ? [] : [{ duty: 'grants', ranAt: '', ok: true,
    report: { detail: { missing: opts.lastMissing.map((id) => ({ id })) } } }];
  const config = { fiscalYear: FY, monday: { accountUrl: 'https://svbc.monday.com' },
    donationRollups: { grantGifts: opts.cfg === undefined ? GRANTS : opts.cfg } } as unknown as DonationRollupsConfig;
  const gifts = { async lastRuns() { return lastRuns; } };
  return { d: { mondayClient, config, gifts } as unknown as CustodianDeps, cursors };
}

describe('fiscalYearOfLabel and dollars', () => {
  it('reads FY2026-style labels only', () => {
    expect(fiscalYearOfLabel('FY2026')).toBe(2026);
    expect(fiscalYearOfLabel(' fy 2027 ')).toBe(2027);
    for (const label of ['Previous', '', null, '2026', 'FY26']) expect(fiscalYearOfLabel(label)).toBeNull();
  });
  it('rounds to whole dollars with separators', () => {
    expect(dollars(36742000)).toBe('$367,420');
    expect(dollars(null)).toBe('no amount');
  });
});

describe('missingGrants', () => {
  it('keeps listed statuses in the checked fiscal years with no linked gift, oldest year first', () => {
    const out = missingGrants([
      grant('a', { name: 'Zeta', fiscalYearLabel: 'FY2027' }),
      grant('b', { name: 'Alpha' }),
      grant('c', { donationItemIds: ['d1'] }),              // has a gift
      grant('d', { statusLabel: 'Pledged' }),               // not awarded
      grant('e', { statusLabel: null }),                    // blank status
      grant('f', { fiscalYearLabel: 'FY2025' }),            // too old
      grant('g', { fiscalYearLabel: 'Previous' }),          // not a fiscal year
      grant('h', { fiscalYearLabel: null }),                // blank FY
      grant('i', { statusLabel: 'Completed', name: 'Mid' }),
    ], GRANTS.statusLabels, [2026, 2027]);
    expect(out.map((m) => m.id)).toEqual(['b', 'i', 'a']);
    expect(out[0]).toEqual({ id: 'b', name: 'Alpha', fiscalYear: 2026, amountCents: 100000 });
  });
});

describe('runGrants', () => {
  it('skips cleanly when Grants & Contracts is not configured', async () => {
    const { d } = deps([], { cfg: null });
    expect(await runGrants(d, WEDNESDAY)).toEqual({ ok: true, summary: 'grants: not configured, skipped' });
  });

  it('pages the whole board and reports ok when every grant has a gift', async () => {
    const { d, cursors } = deps([[grant('a', { donationItemIds: ['d1'] })], [grant('b', { donationItemIds: ['d2'] })]]);
    const r = await runGrants(d, WEDNESDAY);
    expect(cursors).toEqual([null, 'c1']);
    expect(r.ok).toBe(true);
    expect(r.summary).toMatch(/every Awarded\/Completed grant for FY2026 to FY2027 has a gift on Donations \(2 grants checked\)/);
    expect(r.detail).toEqual({ checked: 2, fiscalYears: [2026, 2027], missing: [], newlyMissing: [] } satisfies GrantsDetail);
  });

  it('alerts on the first run, naming each grant with its year and amount and a link to the board', async () => {
    const { d } = deps([[grant('a', { name: 'Lyft outreach', amountCents: 800000 }), grant('b', { donationItemIds: ['d1'] })]]);
    const r = await runGrants(d, WEDNESDAY);
    expect(r.ok).toBe(false);
    expect(r.summary).toBe('grants: 1 Awarded/Completed grant for FY2026 to FY2027 has no gift on Donations, so the Donor Roll Call ' +
      'board can\'t list it (1 new since the last check): Lyft outreach (FY2026, $8,000, new). Add the gift on Donations and link it ' +
      'in the grant\'s Donations column. https://svbc.monday.com/boards/70');
    expect(r.detail?.newlyMissing).toEqual(['a']);
  });

  it('stays quiet on a weekday when the same grants are still missing', async () => {
    const { d } = deps([[grant('a'), grant('b')]], { lastMissing: ['a', 'b'] });
    const r = await runGrants(d, WEDNESDAY);
    expect(r.ok).toBe(true);
    expect(r.summary).toMatch(/^grants: 2 .* have no gift .* \(0 new since the last check\)$/);
    expect(r.detail?.missing.map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('reminds on Mondays while any are still missing', async () => {
    const { d } = deps([[grant('a')]], { lastMissing: ['a'] });
    const r = await runGrants(d, MONDAY);
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(/Grant a \(FY2026, \$1,000\)\./);
  });

  it('alerts when a grant is newly missing, listing new ones first', async () => {
    const { d } = deps([[grant('a', { name: 'Alpha' }), grant('b', { name: 'Beta' })]], { lastMissing: ['a'] });
    const r = await runGrants(d, WEDNESDAY);
    expect(r.ok).toBe(false);
    expect(r.summary).toMatch(/\(1 new since the last check\): Beta \(FY2026, \$1,000, new\); Alpha \(FY2026, \$1,000\)\./);
  });

  it('lists at most GRANTS_LISTED_IN_ALERT grants and counts the rest', async () => {
    const many = Array.from({ length: GRANTS_LISTED_IN_ALERT + 2 }, (_, i) => grant(`g${String(i).padStart(2, '0')}`));
    const r = await runGrants(deps([many]).d, WEDNESDAY);
    expect(r.summary).toMatch(/; and 2 more\./);
    expect(r.detail?.missing).toHaveLength(GRANTS_LISTED_IN_ALERT + 2);
  });

  it('checks only the current fiscal year when fiscalYearsBack is 0', async () => {
    const { d } = deps([[grant('a'), grant('b', { fiscalYearLabel: 'FY2027' })]], { cfg: { ...GRANTS, fiscalYearsBack: 0 } });
    const r = await runGrants(d, WEDNESDAY);
    expect(r.detail?.fiscalYears).toEqual([2027]);
    expect(r.detail?.missing.map((m) => m.id)).toEqual(['b']);
  });

  it('lets a board read failure throw, so runDuty reports it as a crash', async () => {
    const d = deps([]).d;
    (d.mondayClient as { pageGrants: unknown }).pageGrants = async () => { throw new Error('monday API: board 70 not returned'); };
    await expect(runGrants(d, WEDNESDAY)).rejects.toThrow(/board 70/);
  });
});
