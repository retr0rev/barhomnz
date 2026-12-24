/**
 * Minimal dependency-free XLSX writer.
 *
 * Produces a valid Office Open XML workbook (stored/uncompressed ZIP) with
 * inline UTF-8 strings (Arabic-safe), a navy header style, frozen header row,
 * RTL sheet views, column widths and numeric cells for plain numbers.
 *
 * It is deliberately small (no shared strings, no compression) and suitable
 * for exports of a few thousand rows per sheet.
 */

export interface XlsxSheet {
  /** Sheet tab name (sanitized, max 31 chars). */
  name: string
  headers?: ReadonlyArray<string | number | null | undefined>
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>
  /** Right-to-left sheet view (Arabic). */
  rtl?: boolean
}

const encoder = new TextEncoder()

function xmlEscape(value: string): string {
  return value
    // XML 1.0 forbids most control characters.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function sanitizeSheetName(name: string, used: Set<string>, index: number): string {
  let clean = (name || `Sheet${index + 1}`).replace(/[\\/?*[\]:]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) clean = `Sheet${index + 1}`
  clean = clean.slice(0, 31)
  let candidate = clean
  let n = 2
  while (used.has(candidate.toLowerCase())) {
    const suffix = ` (${n})`
    candidate = `${clean.slice(0, 31 - suffix.length)}${suffix}`
    n += 1
  }
  used.add(candidate.toLowerCase())
  return candidate
}

function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

const NUMERIC_RE = /^-?(?:0|[1-9]\d{0,11})(?:\.\d+)?$/

function numericValue(value: string | number): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const trimmed = value.trim()
  if (!NUMERIC_RE.test(trimmed)) return null
  // Preserve zero-padded IDs/codes as text.
  if (/^-?0\d/.test(trimmed)) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function cellXml(
  value: string | number | null | undefined,
  ref: string,
  style: number,
): string {
  if (value === null || value === undefined || value === '') {
    return `<c r="${ref}" s="${style}"/>`
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `<c r="${ref}" s="${style}"><v>${value}</v></c>`
  }
  const text = String(value)
  const num = numericValue(typeof value === 'number' ? value : text)
  if (num !== null) {
    return `<c r="${ref}" s="${style}"><v>${num}</v></c>`
  }
  const preserve = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : ''
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t${preserve}>${xmlEscape(text)}</t></is></c>`
}

function sheetXml(sheet: XlsxSheet): string {
  const headers = sheet.headers ?? []
  const columns = Math.max(headers.length, ...sheet.rows.map((row) => row.length), 1)
  // Column widths from the longest visible text (capped for readability).
  const widths = Array.from({ length: columns }, () => 10)
  const measure = (row: ReadonlyArray<string | number | null | undefined>) => {
    row.forEach((value, index) => {
      if (index >= columns) return
      const text = value === null || value === undefined ? '' : String(value)
      const length = Math.min(50, Math.max(8, text.length + 2))
      if (length > widths[index]) widths[index] = length
    })
  }
  measure(headers)
  for (const row of sheet.rows) measure(row)

  const cols = widths
    .map((width, index) => `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`)
    .join('')

  const rowsXml: string[] = []
  let rowNumber = 1
  if (headers.length > 0) {
    const cells = headers
      .map((value, index) => cellXml(value, `${columnLetter(index)}${rowNumber}`, 1))
      .join('')
    rowsXml.push(`<row r="${rowNumber}" ht="22" customHeight="1">${cells}</row>`)
    rowNumber += 1
  }
  for (const row of sheet.rows) {
    const cells = Array.from({ length: columns }, (_, index) =>
      cellXml(row[index], `${columnLetter(index)}${rowNumber}`, 2),
    ).join('')
    rowsXml.push(`<row r="${rowNumber}" ht="18" customHeight="1">${cells}</row>`)
    rowNumber += 1
  }

  const lastCol = columnLetter(columns - 1)
  const lastRow = Math.max(1, rowNumber - 1)
  const autoFilter = headers.length > 0 ? `<autoFilter ref="A1:${lastCol}${lastRow}"/>` : ''
  const frozen = headers.length > 0 ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' : ''
  const viewAttrs = sheet.rtl ? ' rightToLeft="1"' : ''

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetViews><sheetView workbookViewId="0"${viewAttrs}>${frozen}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="18"/>' +
    `<cols>${cols}</cols>` +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    autoFilter +
    '</worksheet>'
  )
}

function stylesXml(): string {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2">' +
    '<font><sz val="11"/><name val="Arial"/><family val="2"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Arial"/><family val="2"/></font>' +
    '</fonts>' +
    '<fills count="3">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF001B2E"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="2">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFE1E6EC"/></bottom><diagonal/></border>' +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="3">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>'
  )
}

function workbookFiles(sheets: XlsxSheet[]): Array<{ name: string; text: string }> {
  const used = new Set<string>()
  const names = sheets.map((sheet, index) => sanitizeSheetName(sheet.name, used, index))
  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    sheets
      .map(
        (_, index) =>
          `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>'

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    names
      .map((name, index) => `<sheet name="${xmlEscape(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`)
      .join('') +
    '</sheets></workbook>'

  const workbookRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    names
      .map(
        (_, index) =>
          `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
      )
      .join('') +
    `<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    '</Relationships>'

  return [
    { name: '[Content_Types].xml', text: contentTypes },
    { name: '_rels/.rels', text: rootRels },
    { name: 'xl/workbook.xml', text: workbook },
    { name: 'xl/_rels/workbook.xml.rels', text: workbookRels },
    { name: 'xl/styles.xml', text: stylesXml() },
    ...sheets.map((sheet, index) => ({
      name: `xl/worksheets/sheet${index + 1}.xml`,
      text: sheetXml(sheet),
    })),
  ]
}

/* ------------------------------- ZIP store ------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i += 1) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pushU16(list: number[], value: number): void {
  list.push(value & 0xff, (value >>> 8) & 0xff)
}
function pushU32(list: number[], value: number): void {
  list.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff)
}

function zipStore(files: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const chunks: Uint8Array[] = []
  const central: number[] = []
  let offset = 0
  const dosTime = 0
  const dosDate = 0x0021 // 1980-01-01

  for (const file of files) {
    const nameBytes = encoder.encode(file.name)
    const crc = crc32(file.data)
    const local: number[] = []
    pushU32(local, 0x04034b50)
    pushU16(local, 20)
    pushU16(local, 0x0800) // UTF-8 names
    pushU16(local, 0) // stored
    pushU16(local, dosTime)
    pushU16(local, dosDate)
    pushU32(local, crc)
    pushU32(local, file.data.length)
    pushU32(local, file.data.length)
    pushU16(local, nameBytes.length)
    pushU16(local, 0)
    const localBytes = new Uint8Array(local.length + nameBytes.length)
    localBytes.set(local, 0)
    localBytes.set(nameBytes, local.length)
    chunks.push(localBytes, file.data)

    pushU32(central, 0x02014b50)
    pushU16(central, 20)
    pushU16(central, 20)
    pushU16(central, 0x0800)
    pushU16(central, 0)
    pushU16(central, dosTime)
    pushU16(central, dosDate)
    pushU32(central, crc)
    pushU32(central, file.data.length)
    pushU32(central, file.data.length)
    pushU16(central, nameBytes.length)
    pushU16(central, 0)
    pushU16(central, 0)
    pushU16(central, 0)
    pushU16(central, 0)
    pushU32(central, 0)
    pushU32(central, offset)
    central.push(...nameBytes)
    offset += localBytes.length + file.data.length
  }

  const centralStart = offset
  const centralBytes = new Uint8Array(central)
  const eocd: number[] = []
  pushU32(eocd, 0x06054b50)
  pushU16(eocd, 0)
  pushU16(eocd, 0)
  pushU16(eocd, files.length)
  pushU16(eocd, files.length)
  pushU32(eocd, centralBytes.length)
  pushU32(eocd, centralStart)
  pushU16(eocd, 0)
  const eocdBytes = new Uint8Array(eocd)

  const total = offset + centralBytes.length + eocdBytes.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const chunk of chunks) {
    out.set(chunk, pos)
    pos += chunk.length
  }
  out.set(centralBytes, pos)
  pos += centralBytes.length
  out.set(eocdBytes, pos)
  return out
}

export const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

/** Build an XLSX workbook Blob from one or more sheets. */
export function buildXlsxBlob(sheets: XlsxSheet[]): Blob {
  const safeSheets = sheets.length > 0 ? sheets : [{ name: 'Sheet1', rows: [] }]
  const files = workbookFiles(safeSheets).map((file) => ({
    name: file.name,
    data: encoder.encode(file.text),
  }))
  const zip = zipStore(files)
  const copy = new Uint8Array(zip.length)
  copy.set(zip)
  return new Blob([copy.buffer], { type: XLSX_MIME })
}

/** Convenience: single-sheet workbook from headers + rows. */
export function buildTableXlsxBlob(options: {
  sheetName: string
  headers?: ReadonlyArray<string | number | null | undefined>
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>
  rtl?: boolean
}): Blob {
  return buildXlsxBlob([
    { name: options.sheetName, headers: options.headers, rows: options.rows, rtl: options.rtl },
  ])
}
