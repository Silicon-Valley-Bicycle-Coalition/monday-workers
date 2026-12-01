// Same check as member-portal/src/email/plausibleEmail.ts. Not RFC validation: it only refuses
// what could not be one deliverable address (blank, spaces, quotes, no dot after the @, a display
// label instead of an address) before a send is attempted.
const PLAUSIBLE = /^[^\s@"'\\]+@[^\s@"'\\]+\.[^\s@"'\\]+$/;
const MAX_LENGTH = 254;

export function isPlausibleEmail(value: string): boolean {
  return value.length <= MAX_LENGTH && PLAUSIBLE.test(value);
}
