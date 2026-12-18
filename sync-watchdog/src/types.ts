import type { MondayTokenSource } from './forms';
import type { UsageSource } from './mailchimp';

export interface Env {
  // mailchimp-sync's UsageReport entrypoint (a worker binding in cloudflare.config.ts).
  MAILCHIMP_USAGE?: UsageSource;
  // monday-auth's ReadOnlyToken entrypoint (a worker binding in cloudflare.config.ts), for the form check.
  MONDAY_AUTH?: MondayTokenSource;
  // The "Enter a gift" form's token (the string after /forms/ in its share link). Unset: the form:
  // subject reports check-failed in the logs.
  DONATION_FORM_TOKEN?: string;
  ENVIRONMENT?: string;
  FLAGS: KVNamespace;
  STATE: KVNamespace;
  CLOUDFLARE_API_TOKEN: string;
  SLACK_WEBHOOK_URL: string;
  // Optional: #staff-tech-help's incoming webhook, for billing alerts (src/run.ts).
  SLACK_BILLING_WEBHOOK_URL?: string;
}
