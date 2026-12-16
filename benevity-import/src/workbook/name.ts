import type { ParsedBlock } from '../parse/report';

// `YYMMDD <platform> <net>.xlsx`: the date is the block's Disbursement Date (the export's
// Disbursement Date column, or Period Ending in the older report), the date staff enter in
// QuickBooks; the net is its Net Total Payment to two decimals with no thousands separator.
// Null when the block has no usable rows or date (header error or empty), so nothing is written
// for it.
export function workbookName(block: ParsedBlock, platformLabel: string): string | null {
  if (block.headerError !== null || block.rows.length === 0) return null;
  const date = block.periodEnding;
  if (!/^\d{4}-\d{2}-\d{2}/.test(date)) return null;
  const yymmdd = date.slice(2, 4) + date.slice(5, 7) + date.slice(8, 10);
  return `${yymmdd} ${platformLabel} ${block.reportedNetTotal.toFixed(2)}.xlsx`;
}
