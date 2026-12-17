import type { CalendarsConfig, LegistarFallbackConfig, LegistarSourceConfig, SourceConfig } from './types';

const VALID_ADAPTERS = ['legistar', 'civicplus', 'caltrainBatac', 'iqm2', 'eventbrite', 'googleCalendar'] as const;
type AdapterName = (typeof VALID_ADAPTERS)[number];

function requireString(src: Record<string, unknown>, key: string, index: number): string {
  const value = src[key];
  if (typeof value !== 'string' || value === '') {
    throw new Error(`config: sources[${index}].${key} must be a non-empty string`);
  }
  return value;
}

function requireNumber(src: Record<string, unknown>, key: string, index: number): number {
  const value = src[key];
  if (typeof value !== 'number') {
    throw new Error(`config: sources[${index}].${key} must be a number`);
  }
  return value;
}

const VALID_LEGISTAR_FALLBACKS = ['bartAdvisoryPage', 'openCitiesMeetings'] as const;

function validateLegistarFallback(raw: unknown, index: number): LegistarFallbackConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`config: sources[${index}].fallback must be an object`);
  }
  const fallback = raw as Record<string, unknown>;
  const where = `sources[${index}].fallback`;
  const adapter = fallback.adapter;
  if (!VALID_LEGISTAR_FALLBACKS.includes(adapter as (typeof VALID_LEGISTAR_FALLBACKS)[number])) {
    throw new Error(`config: ${where}.adapter must be one of ${VALID_LEGISTAR_FALLBACKS.join(', ')}`);
  }
  const pageUrl = fallback.pageUrl;
  if (typeof pageUrl !== 'string' || !pageUrl.startsWith('https://')) {
    throw new Error(`config: ${where}.pageUrl must be an https URL`);
  }
  if (adapter === 'openCitiesMeetings') {
    return { adapter, pageUrl };
  }
  const meetingTime = fallback.meetingTime;
  if (typeof meetingTime !== 'string' || !/^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(meetingTime)) {
    throw new Error(`config: ${where}.meetingTime must be a time like "6:00 PM"`);
  }
  const location = fallback.location;
  if (location !== undefined && (typeof location !== 'string' || location === '')) {
    throw new Error(`config: ${where}.location must be a non-empty string when given`);
  }
  return { adapter: 'bartAdvisoryPage', pageUrl, meetingTime, ...(location === undefined ? {} : { location }) };
}

function validateSource(raw: unknown, index: number): SourceConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error(`config: sources[${index}] must be an object`);
  }
  const src = raw as Record<string, unknown>;

  const id = requireString(src, 'id', index);
  const name = requireString(src, 'name', index);
  const committeeName = requireString(src, 'committeeName', index);
  const adapter = requireString(src, 'adapter', index);

  if (!VALID_ADAPTERS.includes(adapter as AdapterName)) {
    throw new Error(`config: sources[${index}].adapter must be one of ${VALID_ADAPTERS.join(', ')}`);
  }

  if (adapter === 'legistar') {
    const legistar: LegistarSourceConfig = { id, name, committeeName, adapter: 'legistar', client: requireString(src, 'client', index), bodyId: requireNumber(src, 'bodyId', index) };
    if (src.fallback !== undefined) {
      legistar.fallback = validateLegistarFallback(src.fallback, index);
    }
    return legistar;
  }
  if (adapter === 'civicplus') {
    return { id, name, committeeName, adapter: 'civicplus', domain: requireString(src, 'domain', index), catId: requireNumber(src, 'catId', index) };
  }
  if (adapter === 'caltrainBatac') {
    return { id, name, committeeName, adapter: 'caltrainBatac', pageUrl: requireString(src, 'pageUrl', index), titleFilter: requireString(src, 'titleFilter', index) };
  }
  if (adapter === 'iqm2') {
    return { id, name, committeeName, adapter: 'iqm2', domain: requireString(src, 'domain', index), board: requireString(src, 'board', index) };
  }
  if (adapter === 'googleCalendar') {
    return { id, name, committeeName, adapter: 'googleCalendar', calendarId: requireString(src, 'calendarId', index) };
  }
  return { id, name, committeeName, adapter: 'eventbrite', organizerId: requireString(src, 'organizerId', index) };
}

export function validateConfig(raw: unknown): CalendarsConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('config: expected an object');
  }
  const cfg = raw as Record<string, unknown>;
  if (!Array.isArray(cfg.sources)) {
    throw new Error('config: missing required key "sources" (array)');
  }
  return { sources: cfg.sources.map((s, i) => validateSource(s, i)) };
}
