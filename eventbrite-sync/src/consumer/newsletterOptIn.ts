import type { EventbriteAttendee } from '../eventbrite/client';
import { realEmail } from '../eventbrite/placeholder';
import { newsletterOptInFrom } from '../mapping/newsletter';
import type { AttendeeRow } from '../types';
import type { ProcessBatchDeps } from './processBatch';

// mailchimp-sync's PreferenceSync RPC (mailchimp-sync/src/index.ts), restated structurally: the
// two Workers share no package. `optedOut: false` sets the address to pending, so Mailchimp emails
// a confirm link and only the person's own click subscribes them; an address already subscribed
// or pending is left as it is.
export interface NewsletterSink {
  setEmailPreference(email: string, optedOut: boolean, requestId: string): Promise<string>;
}

/**
 * Hands an attendee's newsletter opt-in to mailchimp-sync. Called after the board write and before
 * the ledger row is marked `written`, so a thrown failure (mailchimp-sync on hold, Mailchimp down)
 * retries the message. Only on the attendee's first write (`writtenAt` still null): Eventbrite
 * re-delivers an attendee on every check-in and edit, and asking again would send someone who has
 * since unsubscribed another confirm email. So an answer changed to yes later is not acted on.
 * Never logs the address.
 */
export async function recordNewsletterOptIn(attendee: EventbriteAttendee, row: AttendeeRow, deps: ProcessBatchDeps): Promise<void> {
  const sink = deps.newsletter ?? null;
  const optIn = deps.config.newsletterOptIn;
  // A missing binding is the switch being off, like employerAnswers.
  if (sink === null || optIn?.enabled !== true) return;
  if (row.writtenAt !== null) return;
  if (attendee.cancelled === true || attendee.refunded === true) return;
  // Only the attendee's own address: a placeholder "Info Requested" has none.
  const email = realEmail(attendee.profile?.email);
  if (email === null) return;
  if (!newsletterOptInFrom(attendee, optIn)) return;

  const result = await sink.setEmailPreference(email, false, `eventbrite:${attendee.id}`);
  console.log(`eventbrite-sync consumer: attendee ${attendee.id} newsletter opt-in -> ${result}`);
}
