import { describe, it, expect } from 'vitest';
import { parseCsvRows } from './csv';

describe('parseCsvRows', () => {
  it('splits rows on CRLF, LF and drops blank lines', () => {
    expect(parseCsvRows('a,b\r\n\r\nc,d\ne,f')).toEqual([['a', 'b'], ['c', 'd'], ['e', 'f']]);
  });
  it('keeps newlines, commas and escaped quotes inside quoted fields', () => {
    expect(parseCsvRows('a,"x\r\ny, ""z"""\nb,c\n')).toEqual([['a', 'x\r\ny, "z"'], ['b', 'c']]);
  });
  it('keeps empty trailing fields', () => {
    expect(parseCsvRows('a,,\n')).toEqual([['a', '', '']]);
  });
});
