import type { LegistarSourceConfig, NormalizedEvent, OpenCitiesMeetingsConfig } from '../types';
import { zonedTimeToUtc } from '../util/zonedTime';
import { toValidUrl } from '../util/toValidUrl';
import { textOf } from '../util/html';
import { SOURCE_FETCH_TIMEOUT_MS } from '../util/fetchTimeout';
import { SOURCE_USER_AGENT } from '../util/userAgent';

// A Granicus OpenCities city site (cupertino.gov) shows an "Upcoming Meetings" box on each
// commission's page. The site fills it from Legistar on its own servers, so it still has the
// meetings when the Legistar Web API refuses us (GH#310). Each meeting is one link to its Legistar
// detail page, whose LEGID is the Legistar event id, holding two paragraphs:
//
//   <a href="https://cupertino.legistar.com/MeetingDetail.aspx?LEGID=5405&amp;GID=341&amp;G=…">
//     <p><span>January 20, 2027 7:00 PM</span></p>
//     <p>10185 North Stelling Road, Quinlan Conference Room and via Teleconference</p>
//   </a>
//
// The LEGID becomes the externalId, the same id the Legistar adapter uses, so a meeting keeps its
// UID when the feed moves between the two.

const HEADING_PATTERN = /<h\d\b[^>]*>\s*Upcoming Meetings\s*<\/h\d>/i;
const MEETING_LINK_PATTERN = /<a\b[^>]*\bhref="([^"]*MeetingDetail\.aspx\?LEGID=(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
const PARAGRAPH_PATTERN = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
const DATE_TIME_PATTERN = /^([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i;
const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];

function startUtc(dateLine: string, legId: string): string {
  const match = DATE_TIME_PATTERN.exec(dateLine);
  const month = match ? MONTHS.indexOf(match[1]!.toUpperCase()) + 1 : 0;
  if (!match || month === 0) {
    throw new Error(`openCitiesMeetings: unparseable meeting date "${dateLine}" for meeting ${legId}`);
  }
  const [, , day, year, hourStr, minute, meridiem] = match;
  const hour = (Number(hourStr) % 12) + (meridiem!.toUpperCase() === 'PM' ? 12 : 0);
  return zonedTimeToUtc(Number(year), month, Number(day), hour, Number(minute), 'America/Los_Angeles').toISOString();
}

export async function fetchOpenCitiesMeetingsEvents(source: LegistarSourceConfig, fallback: OpenCitiesMeetingsConfig): Promise<NormalizedEvent[]> {
  const response = await fetch(fallback.pageUrl, {
    headers: { 'User-Agent': SOURCE_USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`openCitiesMeetings: page fetch failed: ${response.status} ${response.statusText}`);
  }
  const html = await response.text();

  // The box can be empty between seasons, but a page without it means the markup changed (or an
  // error page came back 200): fail, so the KV copy is served and the failure alerts.
  const heading = HEADING_PATTERN.exec(html);
  if (!heading) {
    throw new Error('openCitiesMeetings: no "Upcoming Meetings" box on the commission page');
  }

  const events: NormalizedEvent[] = [];
  const seen = new Set<string>();
  for (const link of html.slice(heading.index).matchAll(MEETING_LINK_PATTERN)) {
    const [, href, legId, inner] = link;
    if (seen.has(legId!)) {
      continue;
    }
    seen.add(legId!);
    const lines = [...inner!.matchAll(PARAGRAPH_PATTERN)].map((p) => textOf(p[1]!)).filter((line) => line !== '');
    const [dateLine = textOf(inner!), location = null] = lines;
    events.push({
      sourceId: source.id,
      externalId: legId!,
      title: source.committeeName,
      committeeName: source.committeeName,
      startUtc: startUtc(dateLine, legId!),
      endUtc: null,
      location,
      url: toValidUrl(textOf(href!)),
    });
  }
  return events;
}
