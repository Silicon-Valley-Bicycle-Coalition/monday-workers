import { describe, it, expect } from 'vitest';
import { parseCsvRows } from './csv';

describe('parseCsvRows', () => {
  it('splits rows on CRLF, LF and drops blank lines', () => {
    expect(parseCsvRows('a,b\r\n\r\nc,d\ne,f').rows).toEqual([['a', 'b'], ['c', 'd'], ['e', 'f']]);
  });
  it('keeps newlines, commas and escaped quotes inside quoted fields', () => {
    expect(parseCsvRows('a,"x\r\ny, ""z"""\nb,c\n').rows).toEqual([['a', 'x\r\ny, "z"'], ['b', 'c']]);
  });
  it('keeps empty trailing fields', () => {
    expect(parseCsvRows('a,,\n').rows).toEqual([['a', '', '']]);
  });
  it('reports a quote still open at the end of the text', () => {
    expect(parseCsvRows('a,b\nc,"d\ne,f\n').unterminatedQuote).toBe(true);
    expect(parseCsvRows('a,"b"\nc,d\n').unterminatedQuote).toBe(false);
  });
});
