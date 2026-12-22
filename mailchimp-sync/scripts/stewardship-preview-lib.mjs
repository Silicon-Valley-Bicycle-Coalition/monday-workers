// Pure parts of stewardship-preview.mjs: People rows to StewardshipPerson, and the counts printed.
// Type-stripped imports only (plan.ts has type-only imports so Node can load it).
import { addDays, planStewardship, windowFrom } from '../src/stewardship/plan.ts';

// The field rules of createStewardshipMonday().readPeople (src/stewardship/run.ts): `item` is
// { id, [columnId]: trimmed text } with the email column already preferring its email value, and a
// checkbox is checked when its text is non-empty.
export function toPerson(item, columns) {
  const c = columns;
  return {
    itemId: item.id,
    email: item[c.email] ?? '',
    firstName: item[c.firstName] ?? '',
    memberEmailsOff: (item[c.memberEmailsOff] ?? '') !== '',
    label: item[c.label] ?? '',
    membershipStatus: item[c.membershipStatus] ?? '',
    membershipTier: item[c.membershipTier] ?? '',
    memberType: item[c.memberType] ?? '',
    memberSince: item[c.memberSince] ?? '',
    memberUntil: item[c.memberUntil] ?? '',
    hasActiveRecurringGift: (item[c.hasActiveRecurringGift] ?? '') !== '',
    doNotSolicit: (item[c.doNotSolicit] ?? '') !== '',
    lastGiftAmount: item[c.lastGiftAmount] ?? '',
    lastGiftDate: item[c.lastGiftDate] ?? '',
    emailConsent: item[c.emailConsent] ?? '',
  };
}

// The Worker's readPeople check: a mistyped config id comes back as no column value at all, so an
// item without one of the configured columns throws (naming the id only) rather than reading as
// blanks, which would plan nothing and look reassuring.
export function assertColumns(items, columns, boardId) {
  const ids = Object.values(columns);
  for (const item of items) {
    for (const id of ids) if (!Object.hasOwn(item, id)) throw new Error(`stewardship: board ${boardId} has no column "${id}"`);
  }
}

// Counts only. `late` = sends due before the normal window (today less catchUpDays), never the
// lapsed email, which ignores the window (as run.ts countLate); `runs` = how many capped runs the
// sends would take.
export function summarize(writes, { today, catchUpDays, maxSendsPerRun }) {
  const byStage = {};
  let cleared = 0;
  let late = 0;
  let sends = 0;
  const normalStart = addDays(today, -catchUpDays);
  for (const w of writes) {
    if (w.kind === 'clear') {
      cleared += 1;
      continue;
    }
    sends += 1;
    byStage[w.stage] = (byStage[w.stage] ?? 0) + 1;
    if (w.stage !== 'lapsed' && w.due < normalStart) late += 1;
  }
  return { byStage, cleared, late, runs: Math.ceil(sends / maxSendsPerRun) };
}

// `from` (YYYY-MM-DD) is the stored cursor's next day, clamped to at most today less catchUpDays as
// the run does; without it the first run's start, as windowFrom gives it with no cursor. The ledger is out of sight, so lateWelcomes is empty and anyone already
// emailed still counts: the result is an upper bound. Contains no address or name.
export function preview(items, settings, { today, from }) {
  const { plan, columns, maxSendsPerRun } = settings;
  assertColumns(items, columns, settings.boardId);
  // `from` is the stored cursor's next day: clamp it exactly as the run does (windowFrom).
  const windowStart = windowFrom(from === undefined ? null : addDays(from, -1), plan.catchUpFrom, today, plan.catchUpDays);
  const result = planStewardship(items.map((item) => toPerson(item, columns)), {
    today,
    from: windowStart,
    labels: plan.labels,
    activeStatusValue: plan.activeStatusValue,
    lifetimeTierValue: plan.lifetimeTierValue,
    newMemberTypeValue: plan.newMemberTypeValue,
    catchUpDays: plan.catchUpDays,
    renewalMonthsEarly: plan.renewalMonthsEarly,
    termChange: plan.termChange ?? null,
    renewalMinGapDays: plan.renewalMinGapDays,
    welcomeMaxDaysLate: plan.welcomeMaxDaysLate,
    lapsedStatusValue: plan.lapsedStatusValue,
    lapsedDaysAfter: plan.lapsedDaysAfter,
    lapsedMaxDaysAfter: plan.lapsedMaxDaysAfter,
    catchUpFrom: plan.catchUpFrom,
    lateWelcomes: new Set(),
    undeliverableConsentValue: plan.undeliverableConsentValue,
  });
  return {
    from: windowStart,
    today,
    skippedNoGift: result.skippedNoGift,
    skippedOptOut: result.skippedOptOut,
    skippedUndeliverable: result.skippedUndeliverable,
    summary: summarize(result.writes, { today, catchUpDays: plan.catchUpDays, maxSendsPerRun }),
  };
}
