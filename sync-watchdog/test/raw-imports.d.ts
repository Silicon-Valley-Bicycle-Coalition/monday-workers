// Vite serves `?raw` imports as the file's text, and `import.meta.glob` lists files at build time.
// config/coverage.test.ts uses both inside the test runtime, where node:fs is unavailable: to read
// scripts/check-worker-flags.mjs's text, and to load every Worker's cloudflare.config.ts (its default
// export and its source). Adapted from member-portal/test/raw-imports.d.ts.
declare module '*?raw' {
  const text: string;
  export default text;
}

interface ImportMeta {
  glob(pattern: string, options: { query: '?raw'; import: 'default'; eager: true }): Record<string, string>;
  glob(pattern: string, options: { import: 'default'; eager: true }): Record<string, unknown>;
}
