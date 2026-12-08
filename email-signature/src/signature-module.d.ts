// The shared renderer is plain JavaScript under public/ (served to the browser too). Typed here,
// not beside it, so no declaration file lands in the static assets.
declare module '*/signature.mjs' {
  export const GMAIL_SIGNATURE_LIMIT: number;
  export function validateTemplate(t: unknown): string[];
  export function fitsGmail(template: unknown, today?: string): string[];
  export function campaignActive(template: unknown, today: string): boolean;
  export function pacificDate(date: Date): string;
}
