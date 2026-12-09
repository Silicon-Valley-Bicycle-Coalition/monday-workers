import { defineConfig } from 'vitest/config';

// Plain Node tests: the Monday client and KV are faked, not run in the Workers runtime pool.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'config/**/*.test.ts'],
  },
});
