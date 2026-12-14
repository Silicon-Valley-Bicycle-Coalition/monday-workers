import { defineConfig } from 'vitest/config';

// No Workers runtime pool: KV and fetch are faked in the tests, and the HTML work is plain
// string handling, so nothing here needs workerd.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
  },
});
