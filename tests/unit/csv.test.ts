import { describe, expect, it } from 'vitest';
import { buildCsv, csvEscapeCell } from '../../shared/csv';

describe('csvEscapeCell', () => {
  it('passes plain text through unchanged', () => {
    expect(csvEscapeCell('plain')).toBe('plain');
    expect(csvEscapeCell('')).toBe('');
  });

  it('quotes cells containing a comma', () => {
    expect(csvEscapeCell('a,b')).toBe('"a,b"');
  });

  it('quotes cells containing a double quote and doubles it', () => {
    expect(csvEscapeCell('say "hi"')).toBe('"say ""hi"""');
  });

  it('quotes cells containing a newline', () => {
    expect(csvEscapeCell('line1\nline2')).toBe('"line1\nline2"');
  });

  it('quotes cells containing a carriage return', () => {
    expect(csvEscapeCell('line1\rline2')).toBe('"line1\rline2"');
  });

  it('passes Arabic text through unaltered', () => {
    expect(csvEscapeCell('برهومنز')).toBe('برهومنز');
    expect(csvEscapeCell('منتج, عربي')).toBe('"منتج, عربي"');
  });

  it('renders null/undefined as an empty cell', () => {
    expect(csvEscapeCell(null)).toBe('');
    expect(csvEscapeCell(undefined)).toBe('');
  });

  it('renders numbers as-is (no quoting, no formula guard)', () => {
    expect(csvEscapeCell(0)).toBe('0');
    expect(csvEscapeCell(4000)).toBe('4000');
    expect(csvEscapeCell(-2)).toBe('-2');
  });

  it('guards strings that would be read as spreadsheet formulas', () => {
    expect(csvEscapeCell('=cmd')).toBe("'=cmd");
    expect(csvEscapeCell('+1')).toBe("'+1");
    expect(csvEscapeCell('-2')).toBe("'-2");
    expect(csvEscapeCell('@x')).toBe("'@x");
    expect(csvEscapeCell('\tleading-tab')).toBe("'\tleading-tab");
    expect(csvEscapeCell('\rleading-cr')).toBe('"\'\rleading-cr"');
  });

  it('guards then quotes when the formula cell also needs quoting', () => {
    expect(csvEscapeCell('=SUM(A1,A2)')).toBe('"\'=SUM(A1,A2)"');
  });

  it('does not guard a formula lead character that is not first', () => {
    expect(csvEscapeCell('a=b')).toBe('a=b');
  });
});

describe('buildCsv', () => {
  it('writes the header and each row with CRLF line endings', () => {
    expect(
      buildCsv(
        ['sku', 'qty'],
        [
          ['A-1', 2],
          ['A-2', 3],
        ],
      ),
    ).toBe('sku,qty\r\nA-1,2\r\nA-2,3\r\n');
  });

  it('escapes every cell of every row (header included)', () => {
    expect(buildCsv(['a,b', 'c'], [['=cmd', null]])).toBe('"a,b",c\r\n\'=cmd,\r\n');
  });

  it('emits an empty document body as just the header line', () => {
    expect(buildCsv(['a'], [])).toBe('a\r\n');
  });
});
