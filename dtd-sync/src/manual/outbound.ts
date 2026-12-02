import type { DtdSyncConfig } from '../config';
import { getExport, unconfirmedBetween, unconfirmedSince } from '../db/pushes';
import { pushDecision, windowFloor } from '../mapping/eligibility';
import type { DonationItem, DtdMondayClient } from '../monday/client';
import { spreadsheetSafe } from '../util/spreadsheetSafe';

/** Why a gift is left out of the file in a way staff should hear about. */
export type OutboundSkip = 'unsafe-email' | 'expired-unconfirmed';

/** One gift to hand DTD in the weekly import file. */
export interface OutboundRow {
  itemId: string; amount: number; email: string; phone: string | null; firstName: string; lastName: string;
  /** YYYY-MM-DD, the Monday gift Date. */
  giftDate: string;
}

export interface OutboundDeps { monday: DtdMondayClient; db: D1Database; config: DtdSyncConfig }

/** DTD's sample import header, in its order (dtd-sync/README.md, "DTD file formats"). */
const HEADER = ['Campaign', 'Identifier', 'Donation Amount', 'Email', 'Phone', 'First Name', 'Last Name', 'Company', 'Timestamp'];

/**
 * The gifts to put in this week's DTD import: eligible gifts dated inside `push.windowDays`, plus gifts
 * already exported that DTD's feed hasn't confirmed, kept until `push.keepUnconfirmedDays` past the gift
 * date. Confirmed gifts are never sent again. The caller records the export once the file is delivered.
 */
export async function selectOutbound(
  deps: OutboundDeps, now: Date, onSkip?: (reason: OutboundSkip) => void,
): Promise<OutboundRow[]> {
  const { monday, db, config } = deps;
  const push = config.push;
  const keepFloor = windowFloor({ windowDays: push.keepUnconfirmedDays, backfillFromISO: null }, now);
  // pushDecision applies one window; judge by the longer one, since the shorter window only decides
  // which gifts are looked up fresh, not which carried-over ones stay eligible.
  const judge = { ...push, windowDays: push.keepUnconfirmedDays, backfillFromISO: null };

  // Gifts exported but never confirmed whose gift date has just passed the keep floor drop out of the
  // file for good. Count the ones that crossed it since last week's run (gift date in the 7 days before
  // the floor), so each is reported once.
  const priorFloor = new Date(Date.parse(`${keepFloor}T00:00:00Z`) - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  for (const _row of await unconfirmedBetween(db, priorFloor, keepFloor)) onSkip?.('expired-unconfirmed');

  const dated = await monday.listDonationsDatedSince(windowFloor(push, now));
  const have = new Set(dated.map((g) => g.id));
  const carried = (await unconfirmedSince(db, keepFloor)).map((r) => r.mondayItemId).filter((id) => !have.has(id));
  const gifts: DonationItem[] = [...dated, ...(carried.length > 0 ? await monday.getDonations(carried) : [])];

  const donorIds = [...new Set(gifts.map((g) => g.donorItemId).filter((id): id is string => id !== null))];
  const donors = new Map((donorIds.length > 0 ? await monday.getPeople(donorIds) : []).map((p) => [p.id, p]));

  const out: OutboundRow[] = [];
  for (const gift of gifts) {
    const donor = gift.donorItemId === null ? null : donors.get(gift.donorItemId) ?? null;
    // The personal address, else the household's; pushDecision then checks the one we will send.
    const email = donor?.email?.trim() || donor?.householdEmail?.trim() || null;
    const resolved = donor === null ? null : { ...donor, email };
    if (!pushDecision(gift, resolved, judge, now).send || resolved === null || email === null) continue;
    // The address goes into a spreadsheet unquoted-by-prefix (an apostrophe would corrupt it), so one
    // that could read as a formula, or isn't plainly one address, is left out rather than altered.
    if (!SAFE_EMAIL.test(email)) { onSkip?.('unsafe-email'); continue; }
    // Eligibility passed, so these are set; a gift DTD already confirmed is done.
    if (gift.amount === null || gift.date === null) continue;
    if ((await getExport(db, gift.id))?.confirmedAt) continue;
    out.push({
      itemId: gift.id, amount: gift.amount, email, phone: resolved.phone, firstName: resolved.firstName,
      lastName: resolved.lastName, giftDate: gift.date,
    });
  }
  return out.sort((a, b) => a.giftDate.localeCompare(b.giftDate) || a.itemId.localeCompare(b.itemId));
}

// No leading = + - @ or whitespace; no whitespace; exactly one @; a dotted domain.
const SAFE_EMAIL = /^[^\s@=+\-][^\s@]*@[^\s@.]+(\.[^\s@.]+)+$/;
// A leading + then digits and separators; anything else would be read as a formula or isn't a number.
const SAFE_PHONE = /^\+?[0-9][0-9 ().-]*$/;

// RFC 4180: quote a field holding a comma, quote, or line break; double its quotes.
function field(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/**
 * DTD's import file for `rows`. Names are free text from donors, so a leading =, +, - or @ is
 * neutralized before the file reaches a spreadsheet. Company stays empty (DTD identifies employers).
 */
export function toDtdImportCsv(rows: OutboundRow[], campaign: string): string {
  const lines = [HEADER.join(',')];
  for (const r of rows) {
    lines.push([
      campaign, `monday-${r.itemId}`, r.amount.toFixed(2), r.email, r.phone !== null && SAFE_PHONE.test(r.phone.trim()) ? r.phone.trim() : '',
      spreadsheetSafe(r.firstName), spreadsheetSafe(r.lastName), '', r.giftDate,
    ].map(field).join(','));
  }
  return `${lines.join('\r\n')}\r\n`;
}
