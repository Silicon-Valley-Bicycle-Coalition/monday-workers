import { describe, it, expect } from 'vitest';
import { spreadsheetSafe } from './spreadsheetSafe';

describe('spreadsheetSafe', () => {
  it('prefixes text a spreadsheet would read as a formula', () => {
    for (const text of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1']) {
      expect(spreadsheetSafe(text)).toBe(`'${text}`);
    }
  });

  it('leaves ordinary text alone, including a formula character later on', () => {
    for (const text of ['Jordan Lee', 'Acme - Matching', 'a=b', '', "'already"]) {
      expect(spreadsheetSafe(text)).toBe(text);
    }
  });
});
