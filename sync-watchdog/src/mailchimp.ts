// mailchimp:* — the Mailchimp account's billable usage against its plan, so staff hear before a
// plan limit (an overage on the current plans, a higher tier on Legacy Monthly), not on the bill.
// The numbers come from mailchimp-sync's UsageReport entrypoint over a service binding, so this
// Worker never holds the Mailchimp key.
//
//   mailchimp:contacts  the billed count reached warnPercent of the plan's limit; while it stays
//                       over, it posts again every contactsRemindEveryDays, not daily
//   mailchimp:jump      the count rose by more than jumpPerRun since the previous hourly run
//                       (an import or a bulk resubscribe), the day it happens
//   mailchimp:sends     this month's campaign sends reached sendWarnPercent of the plan's
//                       monthly send limit (only for a plan that has one)

import type { SubjectResult } from './checks';
import type { MailchimpWatch } from './config';

// mailchimp-sync/src/usage/usage.ts's MailchimpUsage; keep the two in step.
export interface MailchimpUsage {
  subscribed: number;
  contacts: number;
  audiences: number;
  sendsThisMonth: number;
  monthStart: string;
  readAt: string;
}

export interface UsageSource {
  usage(): Promise<MailchimpUsage>;
}

// The count at the previous run, for mailchimp:jump. Kept in STATE beside the subject states.
export const LAST_COUNT_KEY = 'mailchimp:last-count';
interface LastCount {
  count: number;
  at: string;
}

const HOUR_MS = 3_600_000;
// Compare only against a reading from one of the last two runs; an older one would turn a day of
// ordinary signups into a "jump".
const MAX_JUMP_BASELINE_HOURS = 2;
const n = (x: number) => x.toLocaleString('en-US');
const pct = (part: number, whole: number) => Math.round((part / whole) * 100);

export async function mailchimpSubjects(
  m: MailchimpWatch | undefined,
  source: UsageSource | undefined,
  state: KVNamespace,
  now: Date,
): Promise<SubjectResult[]> {
  if (!m) return [];
  const subjects = ['mailchimp:contacts', 'mailchimp:jump', ...(m.monthlySendLimit === null ? [] : ['mailchimp:sends'])];
  let usage: MailchimpUsage;
  try {
    if (!source) throw new Error('the MAILCHIMP_USAGE service binding is missing');
    usage = await source.usage();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return subjects.map((subject) => ({ subject, health: 'check-failed', error }));
  }

  const count = m.basis === 'subscribed' ? usage.subscribed : usage.contacts;
  const label = m.basis === 'subscribed' ? 'subscribed contacts' : 'contacts';
  const results: SubjectResult[] = [];

  const threshold = Math.ceil((m.limit * m.warnPercent) / 100);
  results.push({
    subject: 'mailchimp:contacts',
    remindEveryDays: m.contactsRemindEveryDays,
    health:
      count < threshold
        ? { ok: true }
        : { ok: false, detail: `${n(count)} ${label}, ${pct(count, m.limit)}% of the ${n(m.limit)} on ${m.plan} (alerts from ${m.warnPercent}%)` },
  });

  const prevRaw = await state.get(LAST_COUNT_KEY);
  const prev = prevRaw === null ? null : (JSON.parse(prevRaw) as LastCount);
  const comparable = prev !== null && now.getTime() - Date.parse(prev.at) <= MAX_JUMP_BASELINE_HOURS * HOUR_MS;
  const rise = comparable ? count - prev.count : 0;
  results.push({
    subject: 'mailchimp:jump',
    health:
      rise <= m.jumpPerRun
        ? { ok: true }
        : { ok: false, detail: `${label} rose by ${n(rise)} in an hour (${n(prev!.count)} to ${n(count)}); check for an import or bulk resubscribe` },
  });
  await state.put(LAST_COUNT_KEY, JSON.stringify({ count, at: now.toISOString() } satisfies LastCount));

  if (m.monthlySendLimit !== null) {
    const sendThreshold = Math.ceil((m.monthlySendLimit * m.sendWarnPercent) / 100);
    results.push({
      subject: 'mailchimp:sends',
      health:
        usage.sendsThisMonth < sendThreshold
          ? { ok: true }
          : {
              ok: false,
              detail: `${n(usage.sendsThisMonth)} campaign emails sent this month, ${pct(usage.sendsThisMonth, m.monthlySendLimit)}% of the ${n(m.monthlySendLimit)} limit (alerts from ${m.sendWarnPercent}%)`,
            },
    });
  }
  return results;
}
