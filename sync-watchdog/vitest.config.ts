import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig, defineProject } from 'vitest/config';

export default defineConfig(
  defineProject({
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        // wrangler.jsonc binds MAILCHIMP_USAGE to mailchimp-sync, which isn't running here. Tests
        // pass their own usage source; this stand-in only lets the test runner start.
        miniflare: {
          serviceBindings: { MAILCHIMP_USAGE: () => new Response('mailchimp-sync is not running in tests', { status: 503 }) },
        },
      }),
    ],
  }),
);
