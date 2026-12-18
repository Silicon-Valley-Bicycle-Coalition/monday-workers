// Vite serves `?raw` imports as the file's text. Used by src/sendGuard.test.ts to read the D1
// migration. Copied from member-portal/test/raw-imports.d.ts.
declare module '*?raw' {
  const text: string;
  export default text;
}
