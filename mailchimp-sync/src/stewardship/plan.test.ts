import { describe, it, expect } from 'vitest';
import { formatGiftAmount } from '../consumer/mapDonor';
import { addDays, hasGiftAmount, planStewardship, sendOrder, spreadOptOutsByAddress, windowFrom, type StewardshipPerson, type StewardshipPlan, type StewardshipPlanOptions, type StewardshipWrite } from './plan';

const LABELS = {
  welcomeDayAfter: 'Welcome: day after',
  welcome3Weeks: 'Welcome: 3 weeks',
  renewal3Weeks: 'Renewal: 3 weeks before',
  renewal1Week: 'Renewal: 1 week before',
  renewalDayOf: 'Renewal: day of',
  lapsed: 'Lapsed: 1 week after',
};
const opts: StewardshipPlanOptions = {
  today: '2026-12-01',
  labels: LABELS,
  activeStatusValue: 'Active',
  lifetimeTierValue: 'Lifetime',
  newMemberTypeValue: 'New',
  catchUpDays: 2,
  renewalMonthsEarly: 0,
  renewalMinGapDays: 3,
  from: '2026-11-29',
  welcomeMaxDaysLate: 60,
  lateWelcomes: new Set(),
  lapsedStatusValue: 'Lapsed',
  lapsedDaysAfter: 7,
  lapsedMaxDaysAfter: 60,
  catchUpFrom: '2026-11-01',
  undeliverableConsentValue: 'Cleaned',
};
const person = (over: Partial<StewardshipPerson> = {}): StewardshipPerson => ({
  itemId: '1',
  email: 'a@x.org',
  firstName: 'Ada',
  memberEmailsOff: false,
  label: '',
  membershipStatus: 'Active',
  membershipTier: 'Member',
  memberType: 'Continuing',
  memberSince: '2025-12-22',
  memberUntil: '2026-12-22',
  hasActiveRecurringGift: false,
  doNotSolicit: false,
  lastGiftAmount: '50',
  lastGiftDate: '2025-12-22',
  emailConsent: 'Subscribed',
  ...over,
});
// A test that moves today without naming a window gets a normal day's: today less catchUpDays.
const plan = (people: StewardshipPerson[], o: Partial<StewardshipPlanOptions> = {}) => {
  const today = o.today ?? opts.today;
  const from = o.from ?? (o.today === undefined ? opts.from : addDays(today, -(o.catchUpDays ?? opts.catchUpDays)));
  return planStewardship(people, { ...opts, ...o, from });
};
const stages = (p: StewardshipPlan) => p.writes.map((w) => [w.itemId, w.stage, w.due]);

describe('renewal stages', () => {
  it('sets each stage on its day: 21, 7 and 0 days before Member Until', () => {
    expect(plan([person({ memberUntil: '2026-12-22' })]).writes).toEqual([{
      itemId: '1', email: 'a@x.org', label: LABELS.renewal3Weeks, kind: 'renewal', stage: 'renewal3Weeks', cycleKey: '2026-12-22', due: '2026-12-01', firstName: 'Ada', lastGiftAmount: '50', memberUntil: '2026-12-22',
    }]);
    expect(plan([person({ memberUntil: '2026-12-08', label: LABELS.renewal3Weeks })]).writes[0]?.label).toBe(LABELS.renewal1Week);
    expect(plan([person({ memberUntil: '2026-12-01', label: LABELS.renewal1Week })]).writes[0]?.label).toBe(LABELS.renewalDayOf);
  });

  it('catches up a missed day or two, but never sends a stage twice', () => {
    expect(plan([person({ memberUntil: '2026-12-20' })]).writes[0]?.label).toBe(LABELS.renewal3Weeks); // 19 days: 2 late
    expect(plan([person({ memberUntil: '2026-12-19' })]).writes).toEqual([]); // 18 days: too late for 3 weeks, early for 1 week
    expect(plan([person({ memberUntil: '2026-12-22', label: LABELS.renewal3Weeks })]).writes).toEqual([]);
  });

  it('never sends day-of after the date has passed', () => {
    expect(plan([person({ memberUntil: '2026-11-30', label: LABELS.renewal1Week })]).writes).toEqual([]);
  });

  it('does not go backwards to an earlier stage', () => {
    // 6 days out with day-of already set can only be stale data; leave it.
    expect(plan([person({ memberUntil: '2026-12-07', label: LABELS.renewalDayOf })]).writes).toEqual([]);
  });

  it('clears a renewal label once the person renews, so next year starts fresh', () => {
    const p = person({ memberUntil: '2027-12-01', label: LABELS.renewal3Weeks });
    expect(plan([p]).writes).toEqual([{ itemId: '1', email: 'a@x.org', label: '', kind: 'clear', stage: null, cycleKey: '', due: '', firstName: 'Ada', lastGiftAmount: '50', memberUntil: '', renewedAfter: 'renewal3Weeks' }]);
  });

  it('leaves out lifetime, recurring, Do Not Solicit, inactive and address-less members', () => {
    const due = { memberUntil: '2026-12-22' };
    for (const p of [
      person({ ...due, membershipTier: 'Lifetime' }),
      person({ ...due, hasActiveRecurringGift: true }),
      person({ ...due, doNotSolicit: true }),
      person({ ...due, membershipStatus: 'Lapsed' }),
      person({ ...due, membershipStatus: '' }),
      person({ ...due, email: '' }),
    ]) expect(plan([p]).writes).toEqual([]);
  });
});

describe('renewalMonthsEarly', () => {
  const early = { renewalMonthsEarly: 1 };

  it('counts each stage from Member Until less the months', () => {
    // Member Until 2027-01-22 less a month is 2026-12-22, 21 days out.
    expect(plan([person({ memberUntil: '2027-01-22' })], early).writes[0]?.label).toBe(LABELS.renewal3Weeks);
    expect(plan([person({ memberUntil: '2027-01-08', label: LABELS.renewal3Weeks })], early).writes[0]?.label).toBe(LABELS.renewal1Week);
    expect(plan([person({ memberUntil: '2027-01-01', label: LABELS.renewal1Week })], early).writes[0]?.label).toBe(LABELS.renewalDayOf);
  });

  it('sends nothing on the unshifted dates', () => {
    for (const memberUntil of ['2026-12-22', '2026-12-08', '2026-12-01']) expect(plan([person({ memberUntil })], early).writes).toEqual([]);
  });

  it('keeps the day-of label through the last month, then clears it on renewal', () => {
    expect(plan([person({ memberUntil: '2026-12-15', label: LABELS.renewalDayOf })], early).writes).toEqual([]);
    expect(plan([person({ memberUntil: '2028-01-01', label: LABELS.renewalDayOf })], early).writes[0]).toMatchObject({ label: '', kind: 'clear' });
  });

  it('uses the last day of a shorter month', () => {
    const march31 = person({ memberUntil: '2027-03-31', label: LABELS.renewal1Week });
    expect(plan([march31], { ...early, today: '2027-02-28' }).writes[0]?.label).toBe(LABELS.renewalDayOf);
    // A day earlier nothing is due yet; Feb 28 is the date, not an overflowed Mar 3.
    expect(plan([march31], { ...early, today: '2027-02-27' }).writes).toEqual([]);
  });

  it('crosses a year boundary', () => {
    const jan5 = person({ memberUntil: '2027-01-05', label: LABELS.renewal1Week });
    expect(plan([jan5], { ...early, today: '2026-12-05' }).writes[0]?.label).toBe(LABELS.renewalDayOf);
  });

  it('still ignores a person with no Member Until', () => {
    expect(plan([person({ memberUntil: '' })], early).writes).toEqual([]);
  });

  it('leaves the welcome emails alone', () => {
    const fresh = person({ memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-12-30' });
    expect(plan([fresh], early).writes[0]?.label).toBe(LABELS.welcomeDayAfter);
  });
});

describe('termChange: 13-month terms before 2027-01-01, 12-month terms from then on', () => {
  const o = { renewalMonthsEarly: 1, termChange: { fromISO: '2027-01-01', termMonths: 12, previousTermMonths: 13 } };
  // The day each reminder goes for one person, run daily with each label written back, as the Worker does.
  const sentOn = (over: Partial<StewardshipPerson>, from: string, to: string): [string | null, string][] => {
    const out: [string | null, string][] = [];
    let p = person(over);
    for (let today = from; today <= to; today = addDays(today, 1)) {
      const w = plan([p], { ...o, today }).writes[0];
      if (w === undefined) continue;
      out.push([w.stage, today]);
      p = { ...p, label: w.label };
    }
    return out;
  };

  it('13-month term: a gift on 2026-12-10 is reminded up to 12 months after it, a month before Member Until', () => {
    expect(sentOn({ lastGiftDate: '2026-12-10', memberUntil: '2028-01-10' }, '2027-09-01', '2028-01-31')).toEqual([
      ['renewal3Weeks', '2027-11-19'], ['renewal1Week', '2027-12-03'], ['renewalDayOf', '2027-12-10'],
    ]);
  });

  it('12-month term: a gift on 2027-01-01 is reminded up to Member Until itself', () => {
    expect(sentOn({ lastGiftDate: '2027-01-01', memberUntil: '2028-01-01' }, '2027-09-01', '2028-01-31')).toEqual([
      ['renewal3Weeks', '2027-12-11'], ['renewal1Week', '2027-12-25'], ['renewalDayOf', '2028-01-01'],
    ]);
  });

  it('a 12-month Member Until past the overlap needs no gift date (a volunteer shift set it)', () => {
    expect(sentOn({ lastGiftDate: '2026-05-01', memberUntil: '2028-03-15' }, '2027-09-01', '2028-03-31')).toEqual([
      ['renewal3Weeks', '2028-02-23'], ['renewal1Week', '2028-03-08'], ['renewalDayOf', '2028-03-15'],
    ]);
  });

  it('both terms in one membership: the one that set Member Until counts', () => {
    // 2026-12-31 + 13 months outlasts 2027-01-02 + 12 months, so this is a 13-month term.
    expect(sentOn({ lastGiftDate: '2027-01-02', memberUntil: '2028-01-31' }, '2027-09-01', '2028-01-31').at(-1)).toEqual(['renewalDayOf', '2027-12-31']);
    // 2026-12-10, then 2027-01-20 (12 months, later): a 12-month term.
    expect(sentOn({ lastGiftDate: '2027-01-20', memberUntil: '2028-01-20' }, '2027-09-01', '2028-01-31').at(-1)).toEqual(['renewalDayOf', '2028-01-20']);
  });

  it('with no termChange every term is reminded renewalMonthsEarly ahead', () => {
    const p = person({ lastGiftDate: '2027-01-01', memberUntil: '2028-01-01', label: LABELS.renewal1Week });
    for (const termChange of [null, undefined]) {
      expect(plan([p], { ...o, termChange, today: '2027-12-01' }).writes[0]?.stage).toBe('renewalDayOf');
    }
  });

  it('never counts past Member Until when renewalMonthsEarly is already 0', () => {
    const p = person({ memberUntil: '2028-03-15', label: LABELS.renewal1Week });
    expect(plan([p], { ...o, renewalMonthsEarly: 0, today: '2028-03-15' }).writes[0]).toMatchObject({ stage: 'renewalDayOf', due: '2028-03-15' });
  });
});

describe('welcome emails', () => {
  const fresh = { memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' };

  it('sends the first the day after Member Since and the second three weeks after', () => {
    expect(plan([person(fresh)]).writes[0]).toMatchObject({ label: LABELS.welcomeDayAfter, kind: 'welcome' });
    const later = person({ ...fresh, memberSince: '2026-11-10', label: LABELS.welcomeDayAfter });
    expect(plan([later]).writes[0]).toMatchObject({ label: LABELS.welcome3Weeks, kind: 'welcome' });
  });

  it('catches up a missed day, and never repeats', () => {
    expect(plan([person({ ...fresh, memberSince: '2026-11-28' })]).writes[0]?.label).toBe(LABELS.welcomeDayAfter);
    expect(plan([person({ ...fresh, memberSince: '2026-11-27' })]).writes).toEqual([]);
    expect(plan([person({ ...fresh, label: LABELS.welcomeDayAfter })]).writes).toEqual([]);
  });

  it('skips the second when the first never went (joined before launch)', () => {
    expect(plan([person({ ...fresh, memberSince: '2026-11-10' })]).writes).toEqual([]);
  });

  it('is for new members only, and respects Do Not Solicit', () => {
    expect(plan([person({ ...fresh, memberType: 'Continuing' })]).writes).toEqual([]);
    expect(plan([person({ ...fresh, memberType: 'Lapsed renewal' })]).writes).toEqual([]);
    expect(plan([person({ ...fresh, doNotSolicit: true })]).writes).toEqual([]);
  });

  it('welcomes a lifetime or recurring new member too', () => {
    expect(plan([person({ ...fresh, membershipTier: 'Lifetime', memberUntil: '' })]).writes[0]?.label).toBe(LABELS.welcomeDayAfter);
    expect(plan([person({ ...fresh, hasActiveRecurringGift: true })]).writes[0]?.label).toBe(LABELS.welcomeDayAfter);
  });
});

describe('people who never gave', () => {
  const welcome1 = { memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-12-30' };
  const welcome2 = { ...welcome1, memberSince: '2026-11-10', label: LABELS.welcomeDayAfter };
  const renewal1 = { memberUntil: '2026-12-22' };
  const renewal2 = { memberUntil: '2026-12-08', label: LABELS.renewal3Weeks };
  const renewal3 = { memberUntil: '2026-12-01', label: LABELS.renewal1Week };

  for (const [name, due] of Object.entries({ welcome1, welcome2, renewal1, renewal2, renewal3 })) {
    it(`sets no ${name} label without a gift, and counts the person once`, () => {
      expect(plan([person(due)])).toMatchObject({ writes: [{ itemId: '1' }], skippedNoGift: 0 });
      // Unreadable text counts as no gift too: not emailing is the safe side.
      for (const lastGiftAmount of ['', '0', '0.00', '$0', '-5', 'n/a']) {
        expect(plan([person({ ...due, lastGiftAmount })])).toEqual({ writes: [], skippedNoGift: 1, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 0 });
      }
    });
  }

  it('reads a formatted amount as a gift', () => {
    for (const lastGiftAmount of ['0.5', '1250', '1,250.00', '$1,250']) {
      expect(plan([person({ ...renewal1, lastGiftAmount })])).toMatchObject({ writes: [{ itemId: '1' }], skippedNoGift: 0 });
    }
  });

  it('still clears a renewal label after a renewal', () => {
    const renewed = person({ memberUntil: '2027-12-01', label: LABELS.renewalDayOf, lastGiftAmount: '' });
    expect(plan([renewed])).toMatchObject({ writes: [{ itemId: '1', label: '', kind: 'clear' }], skippedNoGift: 0, skippedOptOut: 0 });
  });

  it('counts only people who were due an email', () => {
    expect(plan([
      person({ memberUntil: '2027-06-01', lastGiftAmount: '' }),
      person({ ...renewal1, doNotSolicit: true, lastGiftAmount: '' }),
    ])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 0 });
  });
});

describe('Member Emails Off', () => {
  const renewal = { memberUntil: '2026-12-22' };
  const welcome = { memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' };

  it('sends no renewal or welcome, and counts the person once', () => {
    expect(plan([person({ ...renewal, memberEmailsOff: true })])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 1, skippedUndeliverable: 0, skippedBadAddress: 0 });
    expect(plan([person({ ...welcome, memberEmailsOff: true })])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 1, skippedUndeliverable: 0, skippedBadAddress: 0 });
  });

  it('counts only people who were due an email', () => {
    expect(plan([person({ memberUntil: '2027-06-01', memberEmailsOff: true })]).skippedOptOut).toBe(0);
  });

  it('still clears a renewal label after a renewal', () => {
    const renewed = person({ memberUntil: '2027-12-01', label: LABELS.renewal3Weeks, memberEmailsOff: true });
    expect(plan([renewed])).toMatchObject({ writes: [{ kind: 'clear' }], skippedOptOut: 0 });
  });
});

describe('an address that bounces', () => {
  const renewal = { memberUntil: '2026-12-22' };
  const welcome = { memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' };

  it('sends nothing to a Cleaned address, and counts the person once', () => {
    expect(plan([person({ ...renewal, emailConsent: 'Cleaned' })])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 1, skippedBadAddress: 0 });
    expect(plan([person({ ...welcome, emailConsent: 'Cleaned' })])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 1, skippedBadAddress: 0 });
  });

  it('sends nothing to a Personal Email that is not one usable address, and counts the person once', () => {
    for (const email of ['a@x.org, b@x.org', 'Jordan Rivera', 'a @x.org', 'a@x', '"a"@x.org']) {
      expect(plan([person({ ...renewal, email })])).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 1 });
    }
    expect(plan([person({ ...renewal, email: 'first.last+tag@sub.x.org' })]).writes).toHaveLength(1);
  });

  it('still emails an Unsubscribed or blank consent (the newsletter is separate)', () => {
    for (const emailConsent of ['Unsubscribed', '', 'Not in Mailchimp']) {
      expect(plan([person({ ...renewal, emailConsent })]).writes).toHaveLength(1);
    }
  });

  it('still clears a renewal label after a renewal', () => {
    const renewed = person({ memberUntil: '2027-12-01', label: LABELS.renewal1Week, emailConsent: 'Cleaned' });
    expect(plan([renewed]).writes).toMatchObject([{ kind: 'clear', renewedAfter: 'renewal1Week' }]);
  });
});

describe('write details', () => {
  it('carries the stage, and Member Until as the cycle key, for each renewal', () => {
    expect(plan([person({ memberUntil: '2026-12-08', label: LABELS.renewal3Weeks })]).writes[0]).toMatchObject({ stage: 'renewal1Week', cycleKey: '2026-12-08', memberUntil: '2026-12-08' });
    expect(plan([person({ memberUntil: '2026-12-01', label: LABELS.renewal1Week })]).writes[0]).toMatchObject({ stage: 'renewalDayOf', cycleKey: '2026-12-01' });
  });

  it('carries Member Since as the cycle key for each welcome', () => {
    const fresh = { memberType: 'New', memberSince: '2026-11-30', memberUntil: '2027-11-30' };
    expect(plan([person(fresh)]).writes[0]).toMatchObject({ stage: 'welcomeDayAfter', cycleKey: '2026-11-30', firstName: 'Ada', lastGiftAmount: '50', memberUntil: '2027-11-30' });
    const later = person({ ...fresh, memberSince: '2026-11-10', label: LABELS.welcomeDayAfter });
    expect(plan([later]).writes[0]).toMatchObject({ stage: 'welcome3Weeks', cycleKey: '2026-11-10' });
  });
});

describe('catching up over a window', () => {
  const launch: StewardshipPlanOptions = { ...opts, today: '2026-12-01', from: '2026-11-01', renewalMonthsEarly: 1 };

  it('sends day-of, not the missed 3-week and 1-week, when R passed in the gap', () => {
    expect(stages(plan([person({ memberUntil: '2026-12-20' })], launch))).toEqual([['1', 'renewalDayOf', '2026-11-20']]);
  });
  it('sends day-of when R is in the gap and the 1-week date too', () => {
    expect(stages(plan([person({ memberUntil: '2026-12-28' })], launch))).toEqual([['1', 'renewalDayOf', '2026-11-28']]);
  });
  it('sends 1-week when the 3-week window passed in the gap', () => {
    expect(stages(plan([person({ memberUntil: '2027-01-05' })], launch))).toEqual([['1', 'renewal1Week', '2026-11-28']]);
  });
  it('sends no renewal reminder once Member Until has passed', () => {
    expect(plan([person({ memberUntil: '2026-11-30' })], launch).writes).toEqual([]);
  });
  it('never goes backwards: a label past the latest due stage sends nothing', () => {
    expect(plan([person({ memberUntil: '2027-01-05', label: LABELS.renewalDayOf })], launch).writes).toEqual([]);
  });
  it('renewed during the gap: clears the label, sends nothing', () => {
    expect(plan([person({ memberUntil: '2027-12-20', label: LABELS.renewal1Week })], launch).writes.map((w) => w.kind)).toEqual(['clear']);
  });
  it('welcomes someone who joined in the gap, late', () => {
    expect(stages(plan([person({ memberType: 'New', memberSince: '2026-11-12', memberUntil: '2027-11-12' })], launch))).toEqual([['1', 'welcomeDayAfter', '2026-11-13']]);
  });
  it('does not welcome past welcomeMaxDaysLate', () => {
    expect(plan([person({ memberType: 'New', memberSince: '2026-09-01', memberUntil: '2027-09-01' })], { ...launch, from: '2026-09-01' }).writes).toEqual([]);
  });
  it('sends no welcome 2 after a late welcome 1', () => {
    const p = person({ memberType: 'New', memberSince: '2026-11-10', memberUntil: '2027-11-10', label: LABELS.welcomeDayAfter });
    expect(plan([p], { ...opts, lateWelcomes: new Set(['1:2026-11-10']) }).writes).toEqual([]);
    expect(stages(plan([p], opts))).toEqual([['1', 'welcome3Weeks', '2026-12-01']]);
  });
  it('does not widen the welcome 2 window with from', () => {
    const p = person({ memberType: 'New', memberSince: '2026-11-05', memberUntil: '2027-11-05', label: LABELS.welcomeDayAfter });
    expect(plan([p], launch).writes).toEqual([]); // due 11-26, before today less catchUpDays
  });
  it('sends no welcome with a blank or bad Member Since, whatever the window', () => {
    // Member Until well clear of the window, so no renewal falls due instead.
    const newMember = { memberType: 'New', memberUntil: '2027-11-12' };
    expect(plan([
      person({ ...newMember, memberSince: '' }),
      person({ ...newMember, itemId: '2', memberSince: 'soon' }),
      person({ ...newMember, itemId: '3', memberSince: '2026-02-30' }),
    ], launch).writes).toEqual([]);
  });
});

describe('renewalMinGapDays: no two reminders a day or two apart', () => {
  const launch: StewardshipPlanOptions = { ...opts, today: '2026-12-01', from: '2026-11-01', renewalMonthsEarly: 1, catchUpDays: 2, renewalMinGapDays: 3 };

  it('holds a late 3-week reminder when 1-week is due tomorrow', () => {
    // R 12-09: 3-week due 11-18 (late), 1-week due 12-02.
    expect(plan([person({ memberUntil: '2027-01-09' })], launch).writes).toEqual([]);
  });
  it('sends a late 3-week reminder when 1-week is more than the gap away', () => {
    // R 12-13: 3-week due 11-22 (late), 1-week due 12-06, 5 days away.
    expect(stages(plan([person({ memberUntil: '2027-01-13' })], launch))).toEqual([['1', 'renewal3Weeks', '2026-11-22']]);
  });
  it('holds at a gap of exactly renewalMinGapDays, sends one day past it', () => {
    // R 12-11: 1-week due 12-04, 3 days away. R 12-12: 1-week due 12-05, 4 days away.
    expect(plan([person({ memberUntil: '2027-01-11' })], launch).writes).toEqual([]);
    expect(stages(plan([person({ memberUntil: '2027-01-12' })], launch))).toEqual([['1', 'renewal3Weeks', '2026-11-21']]);
  });
  it('never holds day-of, however late', () => {
    expect(stages(plan([person({ memberUntil: '2026-12-28' })], launch))).toEqual([['1', 'renewalDayOf', '2026-11-28']]);
  });
  it('never holds an on-time reminder', () => {
    // R 12-22: 3-week due today, 1-week 14 days away.
    expect(stages(plan([person({ memberUntil: '2027-01-22' })], launch))).toEqual([['1', 'renewal3Weeks', '2026-12-01']]);
  });
  it('holds a late 1-week reminder when day-of is 2 days away, then sends day-of on its date', () => {
    // R 12-03: 1-week due 11-26 (late), day-of due 12-03.
    const p = person({ memberUntil: '2027-01-03', label: LABELS.renewal3Weeks });
    expect(plan([p], launch).writes).toEqual([]);
    expect(stages(plan([p], { ...launch, today: '2026-12-03' }))).toEqual([['1', 'renewalDayOf', '2026-12-03']]);
  });
  it('holds nothing at 0', () => {
    expect(stages(plan([person({ memberUntil: '2027-01-09' })], { ...launch, renewalMinGapDays: 0 }))).toEqual([['1', 'renewal3Weeks', '2026-11-18']]);
  });
});

describe('spreadOptOutsByAddress', () => {
  it('turns member emails off on every item sharing an address with one that has it', () => {
    const out = spreadOptOutsByAddress([
      person({ itemId: '1', email: 'a@x.org', memberEmailsOff: true }),
      person({ itemId: '2', email: ' A@X.org ' }),
      person({ itemId: '3', email: 'b@x.org' }),
    ]);
    expect(out.map((p) => [p.itemId, p.memberEmailsOff])).toEqual([['1', true], ['2', true], ['3', false]]);
  });

  it('never matches on a blank address', () => {
    const out = spreadOptOutsByAddress([person({ itemId: '1', email: '', memberEmailsOff: true }), person({ itemId: '2', email: '' })]);
    expect(out.map((p) => p.memberEmailsOff)).toEqual([true, false]);
  });
});

describe('sendOrder', () => {
  const w = (itemId: string, kind: StewardshipWrite['kind'], stage: StewardshipWrite['stage'], cycleKey: string, due: string): StewardshipWrite => ({
    itemId, email: '', label: '', kind, stage, cycleKey, due, firstName: '', lastGiftAmount: '', memberUntil: '',
  });
  const o = { today: '2026-12-01', catchUpDays: 2, welcomeMaxDaysLate: 60, lapsedMaxDaysAfter: 60 };
  it('puts on-time sends first, then late ones by soonest lateness limit, stable otherwise', () => {
    const writes = [
      w('lateRenewal', 'renewal', 'renewal1Week', '2026-12-20', '2026-11-13'), // limit 12-20 (Member Until)
      w('onTime1', 'renewal', 'renewal3Weeks', '2026-12-22', '2026-12-01'),
      w('lateWelcome', 'welcome', 'welcomeDayAfter', '2026-10-05', '2026-10-06'), // limit 12-04 (Member Since + 60)
      w('clear', 'clear', null, '', ''),
      w('onTime2', 'welcome', 'welcomeDayAfter', '2026-11-29', '2026-11-30'),
      w('lateRenewal2', 'renewal', 'renewal3Weeks', '2026-12-03', '2026-11-12'), // limit 12-03
    ];
    expect(sendOrder(writes, o).map((x) => x.itemId)).toEqual(['onTime1', 'clear', 'onTime2', 'lateRenewal2', 'lateWelcome', 'lateRenewal']);
    expect(writes[0]!.itemId).toBe('lateRenewal'); // not sorted in place
  });
  it('limits a late lapsed email at Member Until + lapsedMaxDaysAfter, not Member Until', () => {
    const writes = [
      w('lateLapsed', 'renewal', 'lapsed', '2026-10-10', '2026-10-17'), // limit 12-09, though Member Until is 10-10
      w('lateWelcome', 'welcome', 'welcomeDayAfter', '2026-10-21', '2026-10-22'), // limit 12-20
      w('onTimeLapsed', 'renewal', 'lapsed', '2026-11-23', '2026-11-30'),
      w('lateRenewal', 'renewal', 'renewal1Week', '2026-12-05', '2026-11-28'), // limit 12-05
    ];
    expect(sendOrder(writes, o).map((x) => x.itemId)).toEqual(['onTimeLapsed', 'lateRenewal', 'lateLapsed', 'lateWelcome']);
    expect(sendOrder(writes, { ...o, lapsedMaxDaysAfter: 30 }).map((x) => x.itemId)).toEqual(['onTimeLapsed', 'lateLapsed', 'lateRenewal', 'lateWelcome']);
  });
});

describe('the lapsed email', () => {
  const launch: StewardshipPlanOptions = { ...opts, today: '2026-12-01', from: '2026-11-01', renewalMonthsEarly: 1 };
  const lapsed = (over: Partial<StewardshipPerson> = {}) => person({ membershipStatus: 'Lapsed', memberUntil: '2026-11-10', ...over });

  it('sends lapsed 7 days after Member Until, whatever the window', () => {
    expect(stages(plan([person({ membershipStatus: 'Lapsed', memberUntil: '2026-11-10' })], { ...launch, from: '2026-11-29' }))).toEqual([['1', 'lapsed', '2026-11-17']]);
  });

  it('writes the lapsed label as a renewal, keyed on Member Until', () => {
    expect(plan([lapsed()]).writes).toEqual([{
      itemId: '1', email: 'a@x.org', label: LABELS.lapsed, kind: 'renewal', stage: 'lapsed', cycleKey: '2026-11-10', due: '2026-11-17', firstName: 'Ada', lastGiftAmount: '50', memberUntil: '2026-11-10',
    }]);
  });

  it('sends no lapsed before day 7 or after day 60', () => {
    expect(plan([lapsed({ memberUntil: '2026-11-28' })], launch).writes).toEqual([]); // due 12-05
    expect(plan([lapsed({ memberUntil: '2026-09-30' })], { ...launch, catchUpFrom: '2026-09-01' }).writes).toEqual([]); // day 62
    // Both ends are inclusive: day 7 and day 60.
    expect(stages(plan([lapsed({ memberUntil: '2026-11-24' })], launch))).toEqual([['1', 'lapsed', '2026-12-01']]);
    expect(stages(plan([lapsed({ memberUntil: '2026-10-02' })], { ...launch, catchUpFrom: '2026-09-01' }))).toEqual([['1', 'lapsed', '2026-10-09']]);
  });

  it('sends lapsed only to people whose Member Until is on or after catchUpFrom', () => {
    expect(plan([lapsed({ memberUntil: '2026-10-25' })], launch).writes).toEqual([]); // day 37, before the floor
    expect(stages(plan([lapsed({ memberUntil: '2026-11-01' })], launch))).toEqual([['1', 'lapsed', '2026-11-08']]);
    expect(stages(plan([lapsed({ memberUntil: '2026-11-10' })], launch))).toEqual([['1', 'lapsed', '2026-11-17']]);
  });

  it('follows the configured days', () => {
    expect(plan([lapsed({ memberUntil: '2026-11-28' })], { lapsedDaysAfter: 3 }).writes[0]).toMatchObject({ stage: 'lapsed', due: '2026-12-01' });
    expect(plan([lapsed({ memberUntil: '2026-10-02' })], { lapsedMaxDaysAfter: 59, catchUpFrom: '2026-09-01' }).writes).toEqual([]);
  });

  it('sends lapsed once: not to someone already labelled lapsed', () => {
    expect(plan([lapsed({ label: LABELS.lapsed })], launch).writes).toEqual([]);
  });

  it('follows any earlier label: a renewal reminder or a welcome', () => {
    for (const label of [LABELS.renewal3Weeks, LABELS.renewal1Week, LABELS.renewalDayOf, LABELS.welcomeDayAfter]) {
      expect(stages(plan([lapsed({ label })], launch))).toEqual([['1', 'lapsed', '2026-11-17']]);
    }
  });

  it('skips a lapsed person who is Lifetime, recurring, Do Not Solicit, opted out, Cleaned or giftless', () => {
    expect(plan([
      lapsed({ membershipTier: 'Lifetime' }),
      lapsed({ itemId: '2', hasActiveRecurringGift: true }),
      lapsed({ itemId: '3', doNotSolicit: true }),
      lapsed({ itemId: '4', email: '' }),
    ], launch)).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 0 });
    expect(plan([lapsed({ memberEmailsOff: true })], launch)).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 1, skippedUndeliverable: 0, skippedBadAddress: 0 });
    expect(plan([lapsed({ emailConsent: 'Cleaned' })], launch)).toEqual({ writes: [], skippedNoGift: 0, skippedOptOut: 0, skippedUndeliverable: 1, skippedBadAddress: 0 });
    expect(plan([lapsed({ lastGiftAmount: '' })], launch)).toEqual({ writes: [], skippedNoGift: 1, skippedOptOut: 0, skippedUndeliverable: 0, skippedBadAddress: 0 });
  });

  it('is for Lapsed status only, and needs a real Member Until', () => {
    for (const membershipStatus of ['Active', 'Inactive', '']) expect(plan([lapsed({ membershipStatus })], launch).writes).toEqual([]);
    for (const memberUntil of ['', '2026-02-30', 'soon']) expect(plan([lapsed({ memberUntil })], launch).writes).toEqual([]);
  });

  it('clears a lapsed label after a renewal, crediting the lapsed email', () => {
    const renewed = person({ label: LABELS.lapsed, memberUntil: '2027-12-01' });
    expect(plan([renewed], launch).writes).toEqual([{
      itemId: '1', email: 'a@x.org', label: '', kind: 'clear', stage: null, cycleKey: '', due: '', firstName: 'Ada', lastGiftAmount: '50', memberUntil: '', renewedAfter: 'lapsed',
    }]);
    // Still lapsed, Member Until in the past: the label stays.
    expect(plan([lapsed({ label: LABELS.lapsed, memberUntil: '2026-09-01' })], launch).writes).toEqual([]);
  });

  it('sends no renewal reminder to a Lapsed status', () => {
    // Each would be due on a normal day for an Active member.
    expect(plan([
      lapsed({ memberUntil: '2026-12-22' }),
      lapsed({ itemId: '2', memberUntil: '2026-12-08', label: LABELS.renewal3Weeks }),
      lapsed({ itemId: '3', memberUntil: '2026-12-01', label: LABELS.renewal1Week }),
    ]).writes).toEqual([]);
  });
});

describe('windowFrom', () => {
  it('starts the day after the cursor', () => expect(windowFrom('2026-11-20', '2026-11-01', '2026-12-01', 2)).toBe('2026-11-21'));
  it('starts at catchUpFrom with no cursor', () => expect(windowFrom(null, '2026-11-01', '2026-12-01', 2)).toBe('2026-11-01'));
  it('is never later than today − catchUpDays', () => expect(windowFrom('2026-12-05', '2026-11-01', '2026-12-01', 2)).toBe('2026-11-29'));
  it('treats a cursor that is not a date as none', () => {
    for (const bad of ['', 'yesterday', '2026-11-2', '2026-13-01']) expect(windowFrom(bad, '2026-11-01', '2026-12-01', 2)).toBe('2026-11-01');
  });
  it('crosses a month and a year', () => {
    expect(windowFrom('2026-11-30', '2026-11-01', '2027-01-05', 2)).toBe('2026-12-01');
    expect(windowFrom('2026-12-31', '2026-11-01', '2027-01-05', 2)).toBe('2027-01-01');
  });
});

describe('hasGiftAmount', () => {
  it('agrees with formatGiftAmount', () => {
    for (const text of ['', ' ', '0', '0.00', '-5', '$0', '$1,250.50', '50', ' 50 ', '0.5', 'abc', 'n/a', 'Infinity']) {
      expect(hasGiftAmount(text), text).toBe(formatGiftAmount(text) !== '');
    }
  });
});
