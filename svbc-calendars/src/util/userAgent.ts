/**
 * Names this Worker to every source page we read (iQM2, bart.gov, cupertino.gov). Requests with no
 * User-Agent are an easy target for a bot filter, so we send a short, honest one. Keep any web
 * address out of it: some bot filters refuse a User-Agent that holds one.
 */
export const SOURCE_USER_AGENT = 'svbc-calendars/1.0';

/**
 * The User-Agent for Legistar's Web API only. Since the December 2026 outage, Granicus requires
 * this exact name from API clients, and its edge (Akamai) answers 403 "Access Denied" to ours
 * (GitHub #310). We have this second hand, from other API users: Granicus support told
 * BenKelly97/council on 2026-12-21 (its CHANGELOG), and NYC Council's API email of 2026-12-18 says
 * the same (judithhubbard/state-bill-tracker, states/nyc/NOTES.md).
 */
export const LEGISTAR_API_USER_AGENT = 'GovMeetingsLegistarAPI';
