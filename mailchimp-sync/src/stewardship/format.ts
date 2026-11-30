// Display formats for the stewardship emails' merge values. Strip-only TypeScript, no imports:
// kept apart from emails.ts so each can be loaded on its own.

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// A Monday number column's text ("50", "1,250.00", "$50") as dollars with cents: "$50.00",
// "$1,250.00". Blank, zero, negative or unreadable gives '' (no gift to name).
export function formatGiftDollars(text: string): string {
  const amount = Number(text.trim().replace(/[$,]/g, ''));
  if (text.trim() === '' || !Number.isFinite(amount) || amount <= 0) return '';
  return USD.format(amount);
}

// An ISO date ("2026-08-12") as "Aug 12, 2026". Read as calendar parts, so no timezone can move the
// day. Blank or unreadable gives ''.
export function formatMemberUntil(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!match) return '';
  const month = MONTHS[Number(match[2]) - 1];
  if (month === undefined) return '';
  return `${month} ${Number(match[3])}, ${match[1]}`;
}
