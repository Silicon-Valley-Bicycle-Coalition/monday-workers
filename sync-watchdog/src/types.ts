import type { UsageSource } from './mailchimp';

export interface Env {
  // mailchimp-sync's UsageReport entrypoint (wrangler.jsonc services).
  MAILCHIMP_USAGE?: UsageSource;
  ENVIRONMENT?: string;
  FLAGS: KVNamespace;
  STATE: KVNamespace;
  CLOUDFLARE_API_TOKEN: string;
  SLACK_WEBHOOK_URL: string;
  // Optional: #staff-tech-help's incoming webhook, for billing alerts (src/run.ts).
  SLACK_BILLING_WEBHOOK_URL?: string;
}
