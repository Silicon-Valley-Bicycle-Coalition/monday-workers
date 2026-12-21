// Which portal tabs have something from the last N days, so the tab bar can badge them and members
// see where the newest information is. Pure: dates are Monday date text (YYYY-MM-DD) and `today`
// is the Pacific calendar date, compared as strings.
//
// What counts, per tab:
//   benefits      a membership that started (Member Since) in the window: a new card and discounts
//   giving        a gift dated in the window
//   events        any upcoming registration, or a past one dated in the window
//   volunteering  any upcoming sign-up (My shifts), or a completed shift dated in the window
//   profile       never: nothing on it carries a date
import type { EventRegistrationListing } from '../events/loadEventRegistrations';
import type { DonorVolunteerHistory, MemberPortalData } from '../types';
import type { TabKey } from './loadHomeData';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// `today` minus `days`, as YYYY-MM-DD.
export function windowStart(today: string, days: number): string {
  const t = Date.parse(`${today}T00:00:00Z`);
  return new Date(t - days * 86_400_000).toISOString().slice(0, 10);
}

export interface RecentInputs {
  donors: Pick<MemberPortalData, 'id' | 'donations' | 'memberSince'>[];
  volunteerHistory: Record<string, DonorVolunteerHistory> | null;
  events: Record<string, EventRegistrationListing> | null;
}

export function recentTabs(inputs: RecentInputs, today: string, days: number): Set<TabKey> {
  const from = windowStart(today, days);
  const inWindow = (date: string | undefined) => {
    const d = (date ?? '').trim();
    return ISO_DATE.test(d) && d >= from && d <= today;
  };
  const recent = new Set<TabKey>();
  for (const donor of inputs.donors) {
    if (inWindow(donor.memberSince)) recent.add('benefits');
    if (donor.donations.some((g) => inWindow(g.date))) recent.add('giving');
    const history = inputs.volunteerHistory?.[donor.id];
    if (history && ((history.upcoming ?? []).length > 0 || history.shifts.some((s) => inWindow(s.date)))) recent.add('volunteering');
    const listing = inputs.events?.[donor.id];
    if (listing && (listing.upcoming.length > 0 || listing.past.some((r) => inWindow(r.eventDate)))) recent.add('events');
  }
  return recent;
}
