// Vite's ?raw imports (config/split.test.ts reads wrangler.jsonc as text).
declare module '*?raw' {
  const text: string;
  export default text;
}
