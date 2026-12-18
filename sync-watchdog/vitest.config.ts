import { fileURLToPath } from 'node:url';
import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig, defineProject } from 'vitest/config';

export default defineConfig(
  defineProject({
    resolve: {
      alias: {
        // config/coverage.test.ts loads every Worker's cloudflare.config.ts. CI installs only this
        // Worker's dependencies, so each of them resolves `cf/config` to this Worker's copy.
        'cf/config': fileURLToPath(import.meta.resolve('cf/config')),
      },
    },
    plugins: [
      cloudflareTest({
        config: true,
        // cloudflare.config.ts binds MAILCHIMP_USAGE to mailchimp-sync and MONDAY_AUTH to monday-auth,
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
