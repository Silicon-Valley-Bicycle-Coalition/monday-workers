import type { BartAdvisoryPageConfig, LegistarSourceConfig, NormalizedEvent } from '../types';
import { parseEventTime } from './legistar';
import { zonedTimeToUtc } from '../util/zonedTime';
import { toValidUrl } from '../util/toValidUrl';
import { textOf } from '../util/html';
import { SOURCE_FETCH_TIMEOUT_MS } from '../util/fetchTimeout';
import { SOURCE_USER_AGENT } from '../util/userAgent';

// BART's advisory committee pages on bart.gov (e.g. /about/bod/advisory/bicycle) carry a
// "Meeting Notices, Agenda and Minutes" table, one year per `?year=` page:
//
//   Date       Meeting              Items
//   12.07.26   Bicycle Task Force   Agenda
//   08.03.26   Bicycle Task Force   Agenda  Minutes
//
// A row appears once its agenda is posted, about a week ahead, so this lists fewer future meetings
// than Legistar did. It stands in for Legistar only when the Legistar Web API fails (GH#310).
// The row has the date only; the time is the committee's usual time from config.

const WINDOW_DAYS_BACK = 90;
const DAY_MS = 86_400_000;

const ROW_PATTERN = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
const TIME_ELEMENT_PATTERN = /<time\b[^>]*>([\s\S]*?)<\/time>/i;
const SHORT_DATE_PATTERN = /^(\d{2})\.(\d{2})\.(\d{2})$/;
const LINK_PATTERN = /<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;

interface BartRow {
  year: number;
  month: number;
  day: number;
  agendaUrl: string | null;
}

/** The Pacific-time calendar year of an instant. */
function pacificYear(instant: Date): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric' }).format(instant));
}

function parseRows(html: string, pageUrl: string): BartRow[] {
  const rows: BartRow[] = [];
  for (const rowMatch of html.matchAll(ROW_PATTERN)) {
    const row = rowMatch[1]!;
    const timeElement = TIME_ELEMENT_PATTERN.exec(row);
    const date = timeElement ? SHORT_DATE_PATTERN.exec(textOf(timeElement[1]!)) : null;
    if (!date) {
      continue; // the header row, or a row without a date
    }
    let agendaUrl: string | null = null;
    for (const link of row.matchAll(LINK_PATTERN)) {
      if (textOf(link[2]!) === 'Agenda') {
        try {
          agendaUrl = toValidUrl(new URL(textOf(link[1]!), pageUrl).href);
        } catch {
          agendaUrl = null;
        }
        break;
      }
    }
    rows.push({ year: 2000 + Number(date[3]), month: Number(date[1]), day: Number(date[2]), agendaUrl });
  }
  return rows;
}

async function fetchYear(pageUrl: string, year: number): Promise<string> {
  const url = new URL(pageUrl);
  url.searchParams.set('year', String(year));
  const response = await fetch(url.href, {
    headers: { 'User-Agent': SOURCE_USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`bartAdvisoryPage: ${year} page fetch failed: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

/**
 * Reads this year's and last year's pages, so the feed keeps the last meetings in early January
 * before the new year's first agenda is posted, and returns the meetings from 90 days back on.
 */
export async function fetchBartAdvisoryPageEvents(source: LegistarSourceConfig, fallback: BartAdvisoryPageConfig, now: Date): Promise<NormalizedEvent[]> {
  const thisYear = pacificYear(now);
  const pages = await Promise.all([fetchYear(fallback.pageUrl, thisYear - 1), fetchYear(fallback.pageUrl, thisYear)]);
  const rows = pages.flatMap((html) => parseRows(html, fallback.pageUrl));
  // Two years of a standing committee are never both empty, so no rows at all means the markup
  // changed (or an error page came back 200): fail, so the KV copy is served and the failure alerts.
  if (rows.length === 0) {
    throw new Error('bartAdvisoryPage: no meeting rows on the committee page');
  }

  const { hour, minute } = parseEventTime(fallback.meetingTime);
  const earliest = now.getTime() - WINDOW_DAYS_BACK * DAY_MS;
  const seen = new Set<string>();
  const events: NormalizedEvent[] = [];
  for (const row of rows) {
    const externalId = `${row.year}-${String(row.month).padStart(2, '0')}-${String(row.day).padStart(2, '0')}`;
    const start = zonedTimeToUtc(row.year, row.month, row.day, hour, minute, 'America/Los_Angeles');
    if (seen.has(externalId) || start.getTime() < earliest) {
      continue;
    }
    seen.add(externalId);
    events.push({
      sourceId: source.id,
      externalId,
      title: source.committeeName,
      committeeName: source.committeeName,
      startUtc: start.toISOString(),
      endUtc: null,
      location: fallback.location ?? null,
      url: row.agendaUrl ?? toValidUrl(fallback.pageUrl),
    });
  }
  return events;
}
