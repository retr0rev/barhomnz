/**
 * CSV assembly for report exports (Task 15, spec §8.5).
 *
 * Two guarantees, both pinned by `tests/unit/csv.test.ts`:
 *
 * 1. **RFC 4180 quoting.** A cell containing a comma, a double quote or a
 *    line break (CR/LF) is wrapped in double quotes, and embedded double
 *    quotes are doubled. Every record — including the header row and the
 *    last row — ends with CRLF (`\r\n`).
 * 2. **Spreadsheet formula-injection guard.** Excel/Sheets treat a cell
 *    whose text starts with `=`, `+`, `-`, `@`, TAB or CR as a formula.
 *    A *string* cell with one of those leading characters is prefixed with
 *    a single quote (`'=cmd`), so it is always imported as literal text.
 *    Numbers are emitted verbatim (a negative amount is data, not a
 *    formula) and `null`/`undefined` become an empty cell.
 */

/** Characters that would make a spreadsheet treat the cell as a formula. */
const FORMULA_LEAD_CHARS = new Set(['=', '+', '-', '@', '\t', '\r']);

/** Cells that force RFC 4180 quoting. */
const NEEDS_QUOTING = /[",\r\n]/;

/**
 * Escape one CSV cell: formula guard first, then RFC 4180 quoting.
 *
 * `null`/`undefined` → empty string. Numbers are emitted as-is (finite
 * integers only — report money is always integer minor units); a
 * non-finite number is a programming error and throws.
 */
export function csvEscapeCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`CSV cells cannot hold non-finite numbers: ${value}`);
    }
    return String(value);
  }

  let text = value;
  if (text.length > 0 && FORMULA_LEAD_CHARS.has(text.charAt(0))) {
    text = `'${text}`;
  }
  if (NEEDS_QUOTING.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Build a complete CSV document: header row plus data rows, CRLF
 * terminated on every line. Row widths are the caller's contract; cells
 * are escaped independently so a short/long row never corrupts a
 * neighbour.
 */
export function buildCsv(
  headers: readonly string[],
  rows: readonly (readonly (string | number | null | undefined)[])[],
): string {
  const lines: string[] = [headers.map(csvEscapeCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(csvEscapeCell).join(','));
  }
  return lines.map((line) => `${line}\r\n`).join('');
}
