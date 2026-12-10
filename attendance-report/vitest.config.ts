import { defineConfig } from 'vitest/config';

// Plain Node tests: Monday is faked, and nothing here needs the Workers runtime pool.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'config/**/*.test.ts'],
  },
});
