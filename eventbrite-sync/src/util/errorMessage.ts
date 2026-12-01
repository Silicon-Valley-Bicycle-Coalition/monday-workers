import { errorText } from '../logSafe';

// The text of a failure, for a log line or a ledger row's `error` column. A Monday or Eventbrite
// error can quote what was sent (an attendee's address), so it is always scrubbed (logSafe.ts).
export function errorMessage(err: unknown): string {
  return errorText(err);
}
