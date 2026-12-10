// Accepts Benevity's plain decimals and what a spreadsheet writes back when staff resave the
// report: thousands separators ("1,498.40") and the accounting-format zero (" -   ").
export function parseAmount(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '-') return 0;
  const normalized = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed) ? trimmed.replaceAll(',', '') : trimmed;
  const value = Number(normalized);
  if (!Number.isFinite(value)) {
    throw new Error(`money: "${raw}" is not a valid amount`);
  }
  return Math.round(value * 100) / 100;
}
