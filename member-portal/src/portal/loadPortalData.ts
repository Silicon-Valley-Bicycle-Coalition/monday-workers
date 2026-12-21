import type { MondayClient } from '../monday/client';
import type { DiscountOrganization, DonorVolunteerHistory, MemberPortalData, PortalView, ShiftDetail, VolunteerShift } from '../types';
import { parseAmount } from '../letters/loadLetterData';
import { errorText } from '../logSafe';

export interface VolunteerHistoryOptions {
  enabled: boolean;
  completedStatuses: string[];
  // My shifts: sign-ups with these statuses dated on or after `today` (Pacific YYYY-MM-DD), or
  // undated, list as upcoming. Unset or empty: no upcoming list.
  upcomingStatuses?: string[];
  today?: string;
  shiftDetails?: { meetingPoint: string; whatToBring: string };
}

export interface UpcomingOptions {
  statuses: string[];
  today: string;
}

// Pure so the status-filter/sort/sum rules are testable without a Monday fake. An empty
// completedStatuses list means "include every status" (see VolunteerHistoryConfig in types.ts).
export function buildVolunteerHistory(shifts: VolunteerShift[], completedStatuses: string[], upcomingOptions?: UpcomingOptions): DonorVolunteerHistory {
  const included = completedStatuses.length > 0 ? shifts.filter((s) => completedStatuses.includes(s.status)) : shifts;
  // Most recent first; Monday date column text is YYYY-MM-DD so string comparison orders
  // correctly, and shifts with no date sort last.
  const sorted = [...included].sort((a, b) => b.date.localeCompare(a.date));
  // parseAmount (shared with the letters path) rather than parseFloat, so formatted number
  // text ("1,250") sums to what the table row displays instead of truncating at the comma.
  const rawTotal = included.reduce((sum, s) => sum + parseAmount(s.hours), 0);
  // Round to 2 decimals so summed fractional shifts (2.1 + 0.2, …) don't render float noise.
  const totalHours = Math.round(rawTotal * 100) / 100;
  if (upcomingOptions === undefined || upcomingOptions.statuses.length === 0) return { shifts: sorted, totalHours };
  // Soonest first; an undated sign-up (Eventbrite date not yet set) goes last.
  const upcoming = shifts
    .filter((s) => upcomingOptions.statuses.includes(s.status) && (s.date === '' || s.date >= upcomingOptions.today))
    .sort((a, b) => (a.date === '' ? 1 : b.date === '' ? -1 : a.date.localeCompare(b.date)));
  return { shifts: sorted, totalHours, upcoming };
}

// Fills each upcoming sign-up's Meeting Point and What to Bring from its listing's shift subitem,
// matched by name (the subitem is named for the Eventbrite ticket type). Pure.
export function withShiftDetails(upcoming: VolunteerShift[], details: ShiftDetail[]): VolunteerShift[] {
  const key = (eventItemId: string, name: string) => `${eventItemId}|${name.trim().toLowerCase()}`;
  const byShift = new Map(details.map((d) => [key(d.eventItemId, d.shiftName), d]));
  return upcoming.map((shift) => {
    if (shift.listingItemId === undefined || shift.ticketType === undefined) return shift;
    const detail = byShift.get(key(shift.listingItemId, shift.ticketType));
    if (detail === undefined) return shift;
    return {
      ...shift,
      meetingPoint: shift.meetingPoint ?? detail.meetingPoint,
      whatToBring: shift.whatToBring ?? detail.whatToBring,
    };
  });
}

export async function loadPortalData(
  donorItemIds: string[],
  monday: MondayClient,
  volunteerOptions?: VolunteerHistoryOptions,
  // routes.ts passes donationHistoryEnabled(config, now). Defaults to true so callers that
  // predate the gate keep the always-on behavior.
  donationHistoryEnabled = true,
  // A door that doesn't show the discount list skips its read (discounts comes back null).
  options: { discounts?: boolean } = {}
): Promise<PortalView> {
  // The volunteer read degrades instead of failing the page: a Volunteers-board error (the
  // integration user not yet granted access, a Monday 429, an unverified query shape) should
  // cost the donor the volunteer section, not their donations/membership/discounts.
  const volunteerLeg: Promise<VolunteerShift[][] | null> = volunteerOptions?.enabled
    ? Promise.all(donorItemIds.map((id) => monday.getVolunteerShiftsForDonor(id))).catch((err) => {
        console.error(`member-portal volunteer history load failed: ${errorText(err)}`);
        return null;
      })
    : Promise.resolve(null);

  // Same degrade-instead-of-fail rule for the shared discount list: an Organizations-board error
  // costs the donor the discounts section (null → omitted), not the page.
  const discountLeg: Promise<DiscountOrganization[] | null> =
    options.discounts === false
      ? Promise.resolve(null)
      : monday.getDiscountOrganizations().catch((err) => {
          console.error(`member-portal discount organizations load failed: ${errorText(err)}`);
          return null;
        });

  // Per donor, not all-or-nothing (issue GL#31): a household login spans several donor items, and
  // one bad record (a deleted item, a Monday error on that id) used to fail the whole page.
  const [donorResults, discounts, shiftsPerDonor] = await Promise.all([
    Promise.allSettled(donorItemIds.map((id) => monday.getMemberPortalData(id, { includeDonations: donationHistoryEnabled }))),
    discountLeg,
    volunteerLeg,
  ]);

  const loaded: { donor: MemberPortalData; index: number }[] = [];
  donorResults.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      loaded.push({ donor: result.value, index });
    } else {
      const reason = errorText(result.reason);
      console.error(`member-portal dashboard load failed for donor "${donorItemIds[index]}": ${reason}`);
    }
  });
  // Nothing to show at all — let the route's error page handle it, as before.
  if (loaded.length === 0 && donorResults.length > 0) {
    throw (donorResults[0] as PromiseRejectedResult).reason;
  }
  const donors = loaded.map((entry) => entry.donor);

  const completedStatuses = volunteerOptions?.completedStatuses ?? [];
  // Keyed by the donor ids Monday echoed back; shiftsPerDonor stays index-aligned with
  // donorItemIds, so look each loaded donor's shifts up by its original index.
  const upcomingOptions =
    volunteerOptions?.upcomingStatuses !== undefined && volunteerOptions.today !== undefined
      ? { statuses: volunteerOptions.upcomingStatuses, today: volunteerOptions.today }
      : undefined;
  const histories =
    shiftsPerDonor === null
      ? null
      : loaded.map(({ donor, index }) => [donor.id, buildVolunteerHistory(shiftsPerDonor[index] ?? [], completedStatuses, upcomingOptions)] as const);

  // One read for every listing behind an upcoming sign-up. A failure drops only the details.
  const detailColumns = volunteerOptions?.shiftDetails;
  const listingIds = (histories ?? []).flatMap(([, h]) => (h.upcoming ?? []).map((s) => s.listingItemId)).filter((id): id is string => id !== undefined);
  let details: ShiftDetail[] = [];
  if (detailColumns !== undefined && listingIds.length > 0 && monday.getShiftDetails !== undefined) {
    details = await monday.getShiftDetails(listingIds, detailColumns).catch((err: unknown) => {
      console.error(`member-portal shift details load failed: ${errorText(err)}`);
      return [];
    });
  }
  const volunteerHistory =
    histories === null
      ? null
      : Object.fromEntries(
          histories.map(([id, h]) => [id, h.upcoming === undefined ? h : { ...h, upcoming: withShiftDetails(h.upcoming, details) }])
        );

  return {
    donors,
    unavailableDonorCount: donorResults.length - loaded.length,
    discounts,
    volunteerHistory,
    donationHistoryEnabled,
  };
}
