import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig, defineProject } from 'vitest/config';

export default defineConfig(
  defineProject({
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        // wrangler.jsonc binds MAILCHIMP_USAGE to mailchimp-sync and MONDAY_AUTH to monday-auth,
        // neither running here. Tests pass their own usage source and form reader; these stand-ins
        // only let the test runner start.
        miniflare: {
          serviceBindings: {
            MAILCHIMP_USAGE: () => new Response('mailchimp-sync is not running in tests', { status: 503 }),
            MONDAY_AUTH: () => new Response('monday-auth is not running in tests', { status: 503 }),
          },
        },
      }),
    ],
  }),
);
