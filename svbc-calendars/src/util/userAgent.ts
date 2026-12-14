/**
 * Names this Worker to the edge of every scraped or API source (Legistar, iQM2). Requests with no
 * User-Agent are an easy target for a bot filter, so we send a short, honest one.
 *
 * Keep it short and keep any web address out of it. Since about 2026-12-08 Legistar's edge
 * (Akamai, in front of webapi.legistar.com) answers 403 "Access Denied" to a User-Agent that holds
 * a web address, which is what our earlier `(+https://github.com/…)` form did (GitHub #310).
 * Another civic project saw the same 403 on all 65 Legistar portals and cleared it with a short
 * User-Agent: getcommunityone/open-navigator#3236, commit c502bdc. The repo is how Granicus can
 * reach us; it's named in the README, not here.
 */
export const SOURCE_USER_AGENT = 'svbc-calendars/1.0';
