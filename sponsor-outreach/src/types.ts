import type { MondayTokenSource } from './monday/graphql';

export interface BuildMessage {
  itemId: string;
  writeStamp?: 'dropped';
}

// Bindings for the sponsor-outreach Worker: one webhook route that queues a Build list, and the
// queue consumer that runs it.
export interface Env {
  FLAGS: KVNamespace;
  // The monday-auth broker's Staff sync app (SyncToken entrypoint).
  MONDAY_AUTH: MondayTokenSource;
  BUILD_QUEUE: Queue<BuildMessage>;
  REQUEST_RATE_LIMITER: RateLimit;
  // The shared secret in the Monday automation's webhook URL (?secret=) or X-Webhook-Secret.
  BUILD_WEBHOOK_SECRET?: string;
  // "sandbox" under `cf deploy --mode sandbox`; unset in production.
  ENVIRONMENT?: string;
}
