import type { NormalizedEvent, SourceConfig } from '../types';
import { fetchLegistarEvents } from './legistar';
import { withLegistarFallback } from './legistarFallback';
import { fetchCivicPlusEvents } from './civicplus';
import { fetchCaltrainBatacEvents } from './caltrainBatac';
import { fetchIqm2Events } from './iqm2';
import { fetchEventbriteEvents } from './eventbrite';
import { fetchGoogleCalendarEvents } from './googleCalendar';

export type FetchSourceEvents = (source: SourceConfig, now: Date) => Promise<NormalizedEvent[]>;

const INVALID_LEGISTAR_TOKENS = 'legistar: LEGISTAR_TOKENS must be a JSON object of client name to token string';

/**
 * Parses the optional `LEGISTAR_TOKENS` secret: `{"<client>": "<token>", ...}`. Returns an Error
 * (never one that quotes the secret) when it is malformed, so every Legistar source fails loudly
 * through the usual alert path instead of silently fetching without its token.
 */
function parseLegistarTokens(raw: string | undefined): Record<string, string> | Error {
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Error(INVALID_LEGISTAR_TOKENS);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.values(parsed).some((v) => typeof v !== 'string')) {
    return new Error(INVALID_LEGISTAR_TOKENS);
  }
  return parsed as Record<string, string>;
}

export function createFetchSourceEvents(eventbriteToken: string, legistarTokens?: string): FetchSourceEvents {
  const tokens = parseLegistarTokens(legistarTokens);
  return (source, now) => {
    switch (source.adapter) {
      case 'legistar':
        if (tokens instanceof Error) {
          return Promise.reject(tokens);
        }
        return withLegistarFallback(source, now, () =>
          fetchLegistarEvents(source, now, Object.hasOwn(tokens, source.client) ? tokens[source.client] : undefined)
        );
      case 'civicplus':
        return fetchCivicPlusEvents(source);
      case 'caltrainBatac':
        return fetchCaltrainBatacEvents(source);
      case 'iqm2':
        return fetchIqm2Events(source, now);
      case 'eventbrite':
        return fetchEventbriteEvents(source, eventbriteToken);
      case 'googleCalendar':
        return fetchGoogleCalendarEvents(source, now);
    }
  };
}
