import { describe, it, expect } from 'vitest';
import { toPerson, summarize, preview } from './stewardship-preview-lib.mjs';

const columns = {
  email: 'e', label: 'l', membershipStatus: 'ms', membershipTier: 'mt', memberType: 'ty', memberSince: 'si',
  memberUntil: 'un', hasActiveRecurringGift: 'rg', doNotSolicit: 'dns', lastGiftAmount: 'amt', firstName: 'fn', memberEmailsOff: 'off', emailConsent: 'ec',
};
const item = (over = {}) => ({
  id: '7', e: 'a@x.org', l: '', ms: 'Active', mt: 'Standard', ty: 'New', si: '2026-11-01', un: '2027-11-01',
  rg: '', dns: '', amt: '25', fn: 'Ann', off: '', ec: 'Subscribed', ...over,
});

describe('toPerson', () => {
  it('maps a checked box to true and a blank one to false', () => {
    const p = toPerson(item({ rg: 'v', dns: 'v', off: '' }), columns);
    expect(p).toMatchObject({ itemId: '7', email: 'a@x.org', firstName: 'Ann', hasActiveRecurringGift: true, doNotSolicit: true, memberEmailsOff: false, lastGiftAmount: '25', memberType: 'New' });
    expect(toPerson(item({ off: 'v' }), columns).memberEmailsOff).toBe(true);
    expect(toPerson(item(), columns).hasActiveRecurringGift).toBe(false);
  });
});

describe('summarize', () => {
  const w = (stage, due, kind = 'renewal') => ({ kind, stage, due });
  it('counts sends per stage, clears apart, late sends and runs', () => {
    const writes = [w('renewalDayOf', '2026-11-20'), w('renewalDayOf', '2026-11-27'), w('welcomeDayAfter', '2026-11-30', 'welcome'), w(null, '', 'clear')];
    expect(summarize(writes, { today: '2026-11-30', catchUpDays: 2, maxSendsPerRun: 2 })).toEqual({
      byStage: { renewalDayOf: 2, welcomeDayAfter: 1 }, cleared: 1, late: 2, runs: 2,
    });
  });
  it('never counts the lapsed email late, as run.ts does: it ignores the window', () => {
    const writes = [w('lapsed', '2026-11-10'), w('renewalDayOf', '2026-11-20')];
    expect(summarize(writes, { today: '2026-11-30', catchUpDays: 2, maxSendsPerRun: 10 })).toMatchObject({
      byStage: { lapsed: 1, renewalDayOf: 1 }, late: 1,
    });
  });
  it('has no runs when nothing sends', () => {
    expect(summarize([], { today: '2026-11-30', catchUpDays: 2, maxSendsPerRun: 100 }).runs).toBe(0);
  });
});

describe('preview', () => {
  const settings = {
    columns,
    plan: {
      labels: { welcomeDayAfter: 'W1', welcome3Weeks: 'W2', renewal3Weeks: 'R3', renewal1Week: 'R1', renewalDayOf: 'R0', lapsed: 'L' },
      activeStatusValue: 'Active', lifetimeTierValue: 'Lifetime', newMemberTypeValue: 'New',
      catchUpDays: 2, renewalMonthsEarly: 0, renewalMinGapDays: 3, welcomeMaxDaysLate: 60, catchUpFrom: '2026-11-30',
      lapsedStatusValue: 'Lapsed', lapsedDaysAfter: 7, lapsedMaxDaysAfter: 60,
      undeliverableConsentValue: 'Cleaned',
    },
    maxSendsPerRun: 100,
  };
  it('plans from a window start and reports it without any address', () => {
    const items = [item({ si: '2026-11-20' }), item({ id: '8', e: 'b@x.org', amt: '', si: '2026-11-20' })];
    const r = preview(items, settings, { today: '2026-11-30', from: '2026-11-15' });
    expect(r.from).toBe('2026-11-15');
    expect(r.skippedNoGift).toBe(1);
    expect(r.summary.byStage).toEqual({ welcomeDayAfter: 1 });
    expect(JSON.stringify(r)).not.toContain('@');
  });
  it('counts the lapsed email, whatever the window', () => {
    const items = [item({ ms: 'Lapsed', ty: 'Continuing', un: '2026-11-10' })];
    const early = { ...settings, plan: { ...settings.plan, catchUpFrom: '2026-11-01' } };
    expect(preview(items, early, { today: '2026-11-30' }).summary.byStage).toEqual({ lapsed: 1 });
    // Member Until before catchUpFrom: no lapsed email.
    expect(preview(items, settings, { today: '2026-11-30' }).summary.byStage).toEqual({});
  });
  it('leaves out an address that bounces, as the run does', () => {
    const r = preview([item({ si: '2026-11-20', ec: 'Cleaned' })], settings, { today: '2026-11-30', from: '2026-11-15' });
    expect(r.skippedUndeliverable).toBe(1);
    expect(r.summary.byStage).toEqual({});
  });
  it('clamps a recent --from to today less catchUpDays, as the run does', () => {
    expect(preview([], settings, { today: '2026-11-30', from: '2026-11-30' }).from).toBe('2026-11-28');
    expect(preview([], settings, { today: '2026-11-30', from: '2026-11-29' }).from).toBe('2026-11-28');
  });
  it('throws naming a column id the items lack, as the Worker does, with no person data', () => {
    const missing = item();
    delete missing.amt;
    expect(() => preview([item(), missing], { ...settings, boardId: 100 }, { today: '2026-11-30' }))
      .toThrow('stewardship: board 100 has no column "amt"');
    try {
      preview([missing], { ...settings, boardId: 100 }, { today: '2026-11-30' });
    } catch (err) {
      expect(err.message).not.toMatch(/@|Ann/);
    }
  });
  it('uses the configured catch-up start when no --from is given', () => {
    expect(preview([], settings, { today: '2026-11-30' }).from).toBe('2026-11-28');
  });
});

describe('imports', () => {
  it('imports plan.ts cleanly from Node', async () => {
    const plan = await import('../src/stewardship/plan.ts');
    expect(typeof plan.planStewardship).toBe('function');
    expect(typeof plan.windowFrom).toBe('function');
  });
});
