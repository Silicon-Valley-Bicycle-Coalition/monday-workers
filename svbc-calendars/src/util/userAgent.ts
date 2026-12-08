/**
 * Names this Worker to the edge of every scraped or API source (Legistar, iQM2). Requests with no
 * User-Agent are an easy target for a bot filter, and an honest one with a contact URL is what the
 * platform (Granicus runs both) can reach us through.
 */
export const SOURCE_USER_AGENT = 'svbc-calendars/1.0 (+https://github.com/Silicon-Valley-Bicycle-Coalition/monday-workers)';
