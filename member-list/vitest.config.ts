import path from 'node:path';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig, defineProject } from 'vitest/config';

export default defineConfig(async () => {
  // DB is donation-rollups' database, so the tests build it from donation-rollups' migrations.
  const migrations = await readD1Migrations(path.join(import.meta.dirname, '../donation-rollups/migrations'));

  return defineProject({
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations },
          // wrangler.jsonc binds MONDAY_AUTH to the monday-auth Worker, which isn't running
          // here; this stand-in only satisfies the binding so the test runner can start.
          serviceBindings: { MONDAY_AUTH: () => new Response('monday-auth is not running in tests', { status: 503 }) },
        },
      }),
    ],
    test: {
      setupFiles: ['./test/apply-migrations.ts'],
      exclude: ['**/node_modules/**'],
    },
  });
});
