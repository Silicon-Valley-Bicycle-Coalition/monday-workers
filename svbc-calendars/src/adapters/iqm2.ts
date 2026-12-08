import type { Iqm2SourceConfig, NormalizedEvent } from '../types';
import { zonedTimeToUtc } from '../util/zonedTime';
import { SOURCE_FETCH_TIMEOUT_MS } from '../util/fetchTimeout';
import { SOURCE_USER_AGENT } from '../util/userAgent';

// Granicus iQM2 agenda portals (VTA's is santaclaravta.iqm2.com) publish no iCal export, and their
// RSS lists only published agendas and minutes, not the year's scheduled meetings. The calendar's
// list view has every meeting in a From/To window, each row linking to its detail page with a
// tooltip that holds the whole record, one field per line:
//
//   WEDNESDAY, JANUARY 14, 2026  6:30 PM
//
//   Board:	Bicycle & Pedestrian Advisory Committee (BPAC)
//   Type:	Regular Meeting
//   Status:	Closed            (Scheduled | Closed | Cancelled)
//
//   	VTA Conference Room B-106
//   	3331 North First Street, San Jose, CA  95134
//
// The group dropdown is an ASP.NET postback and ignores query parameters, so the page carries every
// group and the board is picked out here.

const WINDOW_DAYS_BACK = 90;
const WINDOW_DAYS_AHEAD = 400;
const DAY_MS = 86_400_000;

const ROW_LINK_PATTERN = /<a href="\/Citizens\/Detail_Meeting\.aspx\?ID=(\d+)" title="([^"]*)"/g;
const DATE_PATTERN = /^[A-Z]+,\s+([A-Z]+)\s+(\d{1,2}),\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*(AM|PM)$/i;
const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const NAMED_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref.startsWith('#')) {
      const code = ref[1] === 'x' || ref[1] === 'X' ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/** M/D/YYYY, the form the portal's own calendar links use. */
function portalDate(instant: Date): string {
  return `${instant.getUTCMonth() + 1}/${instant.getUTCDate()}/${instant.getUTCFullYear()}`;
}

interface Iqm2Meeting {
  id: string;
  dateLine: string;
  fields: Map<string, string>;
  locationLines: string[];
}

function parseTooltip(id: string, tooltip: string): Iqm2Meeting {
  const lines = decodeEntities(tooltip).split(/\r\n?|\n/);
  const fields = new Map<string, string>();
  const locationLines: string[] = [];
  for (const line of lines.slice(1)) {
    const field = /^([A-Za-z ]+):\t(.*)$/.exec(line);
    if (field) {
      fields.set(field[1]!, field[2]!.trim());
    } else if (line.trim() !== '') {
      locationLines.push(line.replace(/\s+/g, ' ').trim());
    }
  }
  return { id, dateLine: (lines[0] ?? '').trim(), fields, locationLines };
}

function startUtc(meeting: Iqm2Meeting): string {
  const match = DATE_PATTERN.exec(meeting.dateLine);
  const month = match ? MONTHS.indexOf(match[1]!.toUpperCase()) + 1 : 0;
  if (!match || month === 0) {
    throw new Error(`iqm2: unparseable meeting date "${meeting.dateLine}" for meeting ${meeting.id}`);
  }
  const [, , day, year, hourStr, minute, meridiem] = match;
  const hour = (Number(hourStr) % 12) + (meridiem!.toUpperCase() === 'PM' ? 12 : 0);
  return zonedTimeToUtc(Number(year), month, Number(day), hour, Number(minute), 'America/Los_Angeles').toISOString();
}

/** A location the portal hasn't set yet reads "Tbd" / "Tbd, Tbd, CA  95134": better left out. */
function location(meeting: Iqm2Meeting): string | null {
  if (meeting.locationLines.length === 0 || meeting.locationLines.some((line) => /\btbd\b/i.test(line))) {
    return null;
  }
  return meeting.locationLines.join(', ');
}

export async function fetchIqm2Events(source: Iqm2SourceConfig, now: Date): Promise<NormalizedEvent[]> {
  const from = portalDate(new Date(now.getTime() - WINDOW_DAYS_BACK * DAY_MS));
  const to = portalDate(new Date(now.getTime() + WINDOW_DAYS_AHEAD * DAY_MS));
  const url = `https://${source.domain}/Citizens/Calendar.aspx?View=List&From=${from}&To=${to}`;

  const response = await fetch(url, {
    headers: { 'User-Agent': SOURCE_USER_AGENT, Accept: 'text/html' },
    signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`iqm2: ${source.domain} calendar fetch failed: ${response.status} ${response.statusText}`);
  }
  const html = await response.text();

  const meetings = [...html.matchAll(ROW_LINK_PATTERN)].map((match) => parseTooltip(match[1]!, match[2]!));
  // An agency's whole calendar is never empty over this window, so no rows at all means the
  // markup changed (or an error page came back 200): fail, so the KV copy is served and the
  // failure alerts, rather than publishing an empty feed.
  if (meetings.length === 0) {
    throw new Error(`iqm2: ${source.domain} list page has no meeting rows`);
  }

  return meetings
    .filter((meeting) => meeting.fields.get('Board') === source.board && meeting.fields.get('Status') !== 'Cancelled')
    .map((meeting) => {
      const type = meeting.fields.get('Type');
      return {
        sourceId: source.id,
        externalId: meeting.id,
        title: type && type !== 'Regular Meeting' ? `${source.committeeName} — ${type}` : source.committeeName,
        committeeName: source.committeeName,
        startUtc: startUtc(meeting),
        endUtc: null,
        location: location(meeting),
        url: `https://${source.domain}/Citizens/Detail_Meeting.aspx?ID=${meeting.id}`,
      };
    });
}
