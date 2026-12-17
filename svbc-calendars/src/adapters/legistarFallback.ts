import type { LegistarSourceConfig, NormalizedEvent } from '../types';
import { fetchBartAdvisoryPageEvents } from './bartAdvisoryPage';
import { fetchOpenCitiesMeetingsEvents } from './openCitiesMeetings';
import { errorMessage } from '../util/errorMessage';

/**
 * Runs the Legistar fetch and, when it fails and the source names a fallback page, reads that page
 * instead (GH#310). If both fail, the error carries both reasons, so the alert shows each. The
 * Legistar error never holds the request URL, which can carry a token.
 */
export async function withLegistarFallback(source: LegistarSourceConfig, now: Date, legistar: () => Promise<NormalizedEvent[]>): Promise<NormalizedEvent[]> {
  try {
    return await legistar();
  } catch (legistarError) {
    const fallback = source.fallback;
    if (!fallback) {
      throw legistarError;
    }
    try {
      const events =
        fallback.adapter === 'bartAdvisoryPage'
          ? await fetchBartAdvisoryPageEvents(source, fallback, now)
          : await fetchOpenCitiesMeetingsEvents(source, fallback);
      // Warn, not error: the feed is current, but Legistar is still failing and someone may want
      // to know (Cloudflare's real-time issue alerts fire on error-level logs only).
      console.warn(`svbc-calendars: source "${source.id}" read its ${fallback.adapter} page because Legistar failed: ${errorMessage(legistarError)}`);
      return events;
    } catch (fallbackError) {
      throw new Error(`${errorMessage(legistarError)}; fallback ${fallback.adapter}: ${errorMessage(fallbackError)}`);
    }
  }
}
