/**
 * Client-side CSV helpers: RFC 4180 parsing and Excel-friendly UTF-8 export.
 *
 * Server CSV responses now carry a UTF-8 BOM; these helpers strip it while
 * parsing and add it when writing so Excel on Windows opens Arabic correctly.
 */

const BOM = '\uFEFF'

interface ParsedCsv {
  headers: string[]
  rows: string[][]
}

/** Parse a CSV document (RFC 4180 quoting, CRLF/LF, optional BOM). */
export function parseCsv(input: string): ParsedCsv {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const records: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        cell += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(cell)
      cell = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(cell)
      records.push(row)
      row = []
      cell = ''
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0 || inQuotes) {
    row.push(cell)
    records.push(row)
  }
  // Drop a trailing blank line produced by a final newline.
  while (records.length > 0 && records[records.length - 1].every((value) => value === '')) {
    records.pop()
  }
  const [headers = [], ...rows] = records
  return { headers, rows }
}

function escapeCsvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  let text = value
  if (text.length > 0) {
    const first = text.charAt(0)
    if (first === '=' || first === '+' || first === '-' || first === '@' || first === '\t' || first === '\r') {
      text = `'${text}`
    }
  }
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

/** Build CSV text (CRLF, optional leading UTF-8 BOM for Excel). */
export function buildCsvDocument(
  headers: readonly (string | number | null | undefined)[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
  options: { bom?: boolean } = {},
): string {
  const lines = [headers.map(escapeCsvCell).join(',')]
  for (const row of rows) lines.push(row.map(escapeCsvCell).join(','))
  const body = lines.map((line) => `${line}\r\n`).join('')
  return options.bom === false ? body : BOM + body
}

/** UTF-8 CSV Blob with BOM, ready to save or open in Excel. */
export function csvBlob(
  headers: readonly (string | number | null | undefined)[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
): Blob {
  return new Blob([buildCsvDocument(headers, rows)], { type: 'text/csv;charset=utf-8' })
}
