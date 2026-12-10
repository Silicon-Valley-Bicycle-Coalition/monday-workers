import type { ParsedBlock } from '../parse/report';

// `YYMMDD <platform> <net>.xlsx`: the date is the block's latest Donation Date, the net its Net
// Total Payment to two decimals with no thousands separator. Null when the block has no usable
// rows (header error or empty), so nothing is written for it.
export function workbookName(block: ParsedBlock, platformLabel: string): string | null {
  if (block.headerError !== null || block.rows.length === 0) return null;
  const latest = block.rows.reduce((max, r) => (r.donationDate > max ? r.donationDate : max), '');
  const yymmdd = latest.slice(2, 4) + latest.slice(5, 7) + latest.slice(8, 10);
  return `${yymmdd} ${platformLabel} ${block.reportedNetTotal.toFixed(2)}.xlsx`;
}
