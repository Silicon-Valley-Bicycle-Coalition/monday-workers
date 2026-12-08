import { defineConfig } from 'vitest/config';

// Only the TypeScript tests. The node:test files under test/*.test.mjs (the page and its assets)
// run under `node --test`, never vitest.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'config/**/*.test.ts'],
  },
});
