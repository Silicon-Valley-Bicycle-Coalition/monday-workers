export interface NormalizedEvent {
  sourceId: string;
  externalId: string;
  title: string;
  committeeName: string;
  startUtc: string; // ISO 8601, UTC
  endUtc: string | null;
  /**
   * An all-day event: startUtc and endUtc are calendar dates at UTC midnight (end exclusive), and
   * ics.ts writes them as DATE values. Set only when true.
   */
  allDay?: boolean;
  location: string | null;
  url: string | null;
  description?: string | null;
  // Eventbrite-only fields, populated by src/adapters/eventbrite.ts and consumed only by
  // src/eventsApi.ts (the /events JSON API and /widget HTML) for its richer display — ics.ts
  // ignores all of these when building a calendar's .ics output.
  startLocal?: string;
  endLocal?: string;
  timezone?: string;
  isFree?: boolean;
  onlineEvent?: boolean;
  summary?: string | null;
  logoUrl?: string | null;
  venueName?: string | null;
  venueCity?: string | null;
  venueAddress?: string | null;
}

export interface LegistarSourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'legistar';
  client: string;
  bodyId: number;
  /** The agency's own page for the same meetings, read when the Legistar Web API fails (GH#310). */
  fallback?: LegistarFallbackConfig;
}

/**
 * A page on the agency's own site that lists the committee's meetings. Since 2026-12-06 Legistar's
 * edge refuses requests from cloud addresses, token or not (GH#310), so these pages stand in.
 */
export type LegistarFallbackConfig = BartAdvisoryPageConfig | OpenCitiesMeetingsConfig;

/**
 * A bart.gov advisory committee page (Drupal), whose "Meeting Notices, Agenda and Minutes" table
 * lists one row per meeting once its agenda is posted, with the date only, so the time is config.
 */
export interface BartAdvisoryPageConfig {
  adapter: 'bartAdvisoryPage';
  /** The committee page without its `?year=` query, e.g. `https://www.bart.gov/about/bod/advisory/bicycle`. */
  pageUrl: string;
  /** The usual start time in Pacific time, as the page states it, e.g. `6:00 PM`. */
  meetingTime: string;
  location?: string;
}

/**
 * A Granicus OpenCities city site page for one commission (e.g. cupertino.gov), whose "Upcoming
 * Meetings" box links each meeting to its Legistar detail page by its Legistar event id.
 */
export interface OpenCitiesMeetingsConfig {
  adapter: 'openCitiesMeetings';
  pageUrl: string;
}

export interface CivicPlusSourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'civicplus';
  domain: string;
  catId: number;
}

export interface CaltrainBatacSourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'caltrainBatac';
  pageUrl: string;
  titleFilter: string;
}

/** A Granicus iQM2 agenda portal (e.g. VTA's), read from its HTML meeting list. */
export interface Iqm2SourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'iqm2';
  /** The portal's host, e.g. `santaclaravta.iqm2.com`. */
  domain: string;
  /** The meeting group exactly as the list's tooltips name it after `Board:`. */
  board: string;
}

export interface EventbriteSourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'eventbrite';
  organizerId: string;
}

/** A Local Team's Google Calendar (GH#313); listed under "Local Team Calendars", not committees. */
export interface GoogleCalendarSourceConfig {
  id: string;
  name: string;
  committeeName: string;
  adapter: 'googleCalendar';
  /** The calendar's id from its Google Calendar settings, e.g. `abc123@group.calendar.google.com`. */
  calendarId: string;
}

export type SourceConfig =
  | LegistarSourceConfig
  | CivicPlusSourceConfig
  | CaltrainBatacSourceConfig
  | Iqm2SourceConfig
  | EventbriteSourceConfig
  | GoogleCalendarSourceConfig;

export interface CalendarsConfig {
  sources: SourceConfig[];
}

export interface SourceStatus {
  consecutiveFailures: number;
  lastError: string | null;
  lastSuccessAt: string | null;
}

/** Environment bindings declared in cloudflare.config.ts, plus secrets. */
export interface Env {
  EVENTBRITE_ORG_ID: string;
  /** /events, /widget edge-cache TTL in seconds (existing behavior, unchanged: 900 = 15 min). */
  CACHE_TTL: string;
  /** /calendars/*.ics, /calendars edge-cache TTL in seconds (new: 86400 = 24h — "nothing needs to be real-time"). */
  CALENDAR_CACHE_TTL: string;
  /** Bump to invalidate the edge cache on deploy. */
  CACHE_VERSION: string;
  /** Cloudflare Web Analytics site token; omit/empty to skip the beacon script. */
  CF_WEB_ANALYTICS_TOKEN?: string;
  /** Eventbrite private OAuth token (set via `cf workers secrets update`). */
  EVENTBRITE_TOKEN: string;
  /**
   * Optional Legistar Web API tokens, a JSON object of client name to token, e.g.
   * `{"sanjose":"..."}` (set via `cf workers secrets update`). A client missing from it is fetched without one.
   */
  LEGISTAR_TOKENS?: string;
  /** Slack incoming-webhook URL for source-failure alerts (set via `cf workers secrets update`). */
  SLACK_WEBHOOK_URL: string;
  /** Last-known-good ICS + per-source failure-streak status. */
  CALENDAR_KV: KVNamespace;
  /** Per-route, per-source usage/health metrics. */
  CALENDAR_ANALYTICS: AnalyticsEngineDataset;
  /** Provisioned in cloudflare.config.ts — see README "Reliability: traffic and cost limits". */
  REQUEST_RATE_LIMITER: RateLimit;
}
