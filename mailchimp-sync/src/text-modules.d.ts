// The stewardship copy (src/stewardship/copy/*.md) is imported as text, by the Text rule in
// wrangler.config.ts. `wrangler types` used to declare these modules from that rule; `cf workers
// types` reads only cloudflare.config.ts, so the declaration lives here.
declare module '*.md' {
  const text: string;
  export default text;
}
