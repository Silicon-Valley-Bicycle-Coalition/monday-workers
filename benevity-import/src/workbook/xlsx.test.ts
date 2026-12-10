import { describe, it, expect } from 'vitest';
import { buildWorkbook, crc32 } from './xlsx';

// Test-only reader for a STOREd zip: walks the local file headers.
function readZip(bytes: Uint8Array): Map<string, Uint8Array> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Map<string, Uint8Array>();
  let p = 0;
  while (view.getUint32(p, true) === 0x04034b50) {
    const method = view.getUint16(p + 8, true);
    const crc = view.getUint32(p + 14, true);
    const size = view.getUint32(p + 18, true);
    const nameLen = view.getUint16(p + 26, true);
    const extraLen = view.getUint16(p + 28, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 30, p + 30 + nameLen));
    const start = p + 30 + nameLen + extraLen;
    const data = bytes.subarray(start, start + size);
    expect(method).toBe(0);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p = start + size;
  }
  return out;
}

const text = (b: Uint8Array | undefined): string => new TextDecoder().decode(b);

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('buildWorkbook', () => {
  const rows = [
    ['Donations Report', ''],
    ['Total Donations (Gross)', '1498.16'],
    ['Charity ID', '840-770338658'],
  ];
  const zip = buildWorkbook(rows);
  const parts = readZip(zip);

  it('is a zip', () => {
    expect([...zip.subarray(0, 4)]).toEqual([0x50, 0x4b, 0x03, 0x04]);
  });
  it('holds the minimal parts', () => {
    expect([...parts.keys()].sort()).toEqual([
      '[Content_Types].xml', '_rels/.rels', 'xl/_rels/workbook.xml.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml',
    ]);
    expect(text(parts.get('xl/workbook.xml'))).toContain('name="Benevity"');
  });
  it('writes numbers as numbers and the rest as inline strings', () => {
    const sheet = text(parts.get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('<c r="B2"><v>1498.16</v></c>');
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>Donations Report</t></is></c>');
    expect(sheet).toContain('<c r="B3" t="inlineStr"><is><t>840-770338658</t></is></c>');
  });
  it('keeps a long digit-only id a string', () => {
    const sheet = text(readZip(buildWorkbook([['1234567890123456', '123456789012345']])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>1234567890123456</t></is></c>');
    expect(sheet).toContain('<c r="B1"><v>123456789012345</v></c>');
  });
  it('keeps a leading-zero value text', () => {
    const sheet = text(readZip(buildWorkbook([['02134', '0.50']])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('<c r="A1" t="inlineStr"><is><t>02134</t></is></c>');
    expect(sheet).toContain('<c r="B1"><v>0.50</v></c>');
  });
  it('escapes XML and strips invalid control characters', () => {
    const sheet = text(readZip(buildWorkbook([['a & <b> "c" \'d\'\u0001x']])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('a &amp; &lt;b&gt; &quot;c&quot; &apos;d&apos;x');
    expect(sheet).not.toContain('\u0001');
  });
  it('preserves leading and trailing spaces', () => {
    const sheet = text(readZip(buildWorkbook([[' x ']])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('<t xml:space="preserve"> x </t>');
  });
  it('names columns past Z', () => {
    const wide = Array.from({ length: 29 }, (_, i) => `c${i}`);
    const sheet = text(readZip(buildWorkbook([wide])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).toContain('r="Z1"');
    expect(sheet).toContain('r="AA1"');
    expect(sheet).toContain('r="AC1"');
  });
  it('skips empty cells', () => {
    const sheet = text(readZip(buildWorkbook([['', 'x']])).get('xl/worksheets/sheet1.xml'));
    expect(sheet).not.toContain('r="A1"');
    expect(sheet).toContain('r="B1"');
  });
});
