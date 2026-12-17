import type { DtdSyncConfig, OutreachConfig } from '../config';
import { daysBefore, todayLosAngeles } from '../dates';
import type { DonationItem, PersonItem, PromptDonor } from '../monday/client';
import { promptVariant, type PromptVariant } from '../outreach/employers';

export type PushConfig = DtdSyncConfig['push'];
export type PushDecision = { send: true } | { send: false; reason: string };

const DAY_MS = 86_400_000;

/** Earliest item Date (YYYY-MM-DD) still eligible: the earlier of now − windowDays and backfillFromISO. */
export function windowFloor(cfg: Pick<PushConfig, 'windowDays' | 'backfillFromISO'>, now: Date): string {
  const rolling = new Date(now.getTime() - cfg.windowDays * DAY_MS).toISOString().slice(0, 10);
  const backfill = cfg.backfillFromISO?.slice(0, 10);
  return backfill !== undefined && backfill < rolling ? backfill : rolling;
}

function allowed(email: string, allow: PushConfig['allowEmails']): boolean {
  if (allow === '*') return true;
  if (allow === null) return false;
  const want = email.trim().toLowerCase();
  return allow.some((a) => a.trim().toLowerCase() === want);
}

/**
 * Whether a Monday gift may receive the post-gift email (nothing is registered with DTD any more).
 * Pure; every "no" carries a short reason so dry runs and tests can see why.
 */
export function pushDecision(item: DonationItem, donor: PersonItem | null, cfg: PushConfig, now: Date): PushDecision {
  const no = (reason: string): PushDecision => ({ send: false, reason });

  // Sent to DTD is a legacy field: nothing sets it now except applying a DTD export row for a gift
  // an earlier build exported. It still blocks a gift staff or that ledger marked.
  if (item.sentToDtd) return no('already-sent');

  if (item.giftType === null || !cfg.giftTypes.includes(item.giftType) || cfg.excludeGiftTypes.includes(item.giftType)) return no('gift-type');
  if (item.funraiseId) return no('funraise');
  if (item.benevityTransactionId) return no('benevity');
  if (item.anonymous) return no('anonymous');
  if (item.status !== cfg.receivedStatus) return no('status');
  if (item.amount === null || !(item.amount > 0)) return no('amount');
  if (item.date === null || item.date < windowFloor(cfg, now)) return no('window');
  const email = donor?.email?.trim();
  if (!email) return no('no-email');
  if (!allowed(email, cfg.allowEmails)) return no('not-allow-listed');
  return { send: true };
}

export type PromptDecision = { send: true; variant: PromptVariant } | { send: false; reason: string };

/** What the prompt job looks up about a gift before deciding. */
export interface PromptFacts { pairedGiftIds: ReadonlySet<string>; knownToDtd: boolean; inCooldown: boolean }

/** Match Status once pairing has linked a Matching Donation to the gift. */
export const MATCHED_LABEL = 'Matched';
/** Match Status prompt gives a gift that had none. */
export const PROMPTED_LABEL = 'Prompted';

// pushDecision's reasons that depend on the donor. Every other reason, and the gift rules below, can
// be judged before the donor is read.
const DONOR_REASONS = new Set(['no-email', 'not-allow-listed']);

/**
 * Whether a gift gets the post-gift matching email, and which one: everything pushDecision requires,
 * plus the email's own rules. Pure; like pushDecision, every "no" carries its reason.
 */
export function promptDecision(
  item: DonationItem, donor: PromptDonor | null, push: PushConfig, outreach: OutreachConfig, facts: PromptFacts, now: Date,
): PromptDecision {
  const no = (reason: string): PromptDecision => ({ send: false, reason });

  const base = pushDecision(item, donor, push, now);
  if (!base.send && !DONOR_REASONS.has(base.reason)) return base;
  // The prompts ledger is the primary guard; what the board shows covers a ledger that was lost, and
  // lets staff hold one gift back by dating it. The counterpart of pushDecision's already-sent.
  if (item.matchPromptSent || item.matchStatus === PROMPTED_LABEL) return no('already-prompted');
  if (item.giftType === null || outreach.excludeGiftTypes.includes(item.giftType)) return no('gift-type');
  // DTD's own limits: no email below the lower or above the upper amount; both ends send.
  if (item.amount === null || item.amount < outreach.minAmount || item.amount > outreach.maxAmount) return no('amount-limit');
  if (item.date === null || item.date > daysBefore(todayLosAngeles(now), outreach.delayDays)) return no('too-recent');
  if (item.date < daysBefore(todayLosAngeles(now), outreach.maxDelayDays)) return no('too-old');
  if (item.matchStatus === MATCHED_LABEL || facts.pairedGiftIds.has(item.id)) return no('paired');
  if (facts.knownToDtd) return no('known-to-dtd');

  if (!base.send) return base;
  if (donor === null) return no('no-email');
  if (donor.doNotSolicit) return no('do-not-solicit');
  if (facts.inCooldown) return no('cooldown');
  const variant = promptVariant(donor.employerName, outreach);
  return variant === null ? no('employer-not-known') : { send: true, variant };
}
