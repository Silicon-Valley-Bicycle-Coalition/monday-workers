// Free text from an outside source, made safe to land in a spreadsheet: a board exported to
// Excel or CSV reads a cell starting with =, +, - or @ (or a tab or carriage return) as a
// formula, so such text gets a leading apostrophe, the usual "this is text" marker. Only for
// values written to text columns and item names; numbers, dates, emails, labels and ids keep
// their own shapes and never pass through here (a negative amount stays a number).
// Same file in benevity-import/src/util/spreadsheetSafe.ts.
const FORMULA_START = /^[=+\-@\t\r]/;

export function spreadsheetSafe(text: string): string {
  return FORMULA_START.test(text) ? `'${text}` : text;
}
