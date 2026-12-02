// dtd-sync's own CSV reader (it began as a copy of benevity-import/src/parse/csv.ts and has diverged:
// DTD's export carries free-text cells such as Insights and Custom Fields, so a quoted field here may
// contain CR or LF). RFC 4180: `""` inside quotes is a quote; rows end at CRLF, LF or CR outside
// quotes; wholly blank lines are dropped. `unterminatedQuote` is true when a quote is still open at
// the end of the text: everything after it was read as one field, so rows may be missing.
export function parseCsvRows(text: string): { rows: string[][]; unterminatedQuote: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  const endRow = (): void => {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else field += char;
    } else if (char === '"') inQuotes = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else field += char;
  }
  if (field !== '' || row.length > 0) endRow();
  return { rows, unterminatedQuote: inQuotes };
}
