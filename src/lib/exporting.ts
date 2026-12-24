/**
 * Unified table export: CSV (UTF-8 BOM), Excel (.xlsx) and PDF (Arabic-shaped).
 *
 * Any server CSV endpoint can be fetched once and re-emitted as Excel or PDF,
 * so screen, CSV, Excel and PDF always carry the same rows.
 */
import { buildCsvDocument, csvBlob, parseCsv } from './csv'
import { saveBlob } from './download'
import { buildTableXlsxBlob, buildXlsxBlob, type XlsxSheet } from './xlsx'

export interface TableData {
  headers: string[]
  rows: string[][]
}

export interface CsvTable extends TableData {
  /** Raw CSV text (without BOM). */
  text: string
}

/** Fetch a same-origin CSV export and parse it (BOM-safe). */
export async function fetchCsvTable(url: string): Promise<CsvTable> {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(`Export failed (${response.status})`)
  const raw = await response.text()
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  const parsed = parseCsv(text)
  return { ...parsed, text }
}

/** Save a table as CSV with UTF-8 BOM + CRLF (Arabic-safe in Excel). */
export async function saveCsvTable(
  filename: string,
  table: TableData | { headers: readonly string[]; rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>> },
): Promise<boolean> {
  return saveBlob(csvBlob(table.headers, table.rows as ReadonlyArray<ReadonlyArray<string | number | null | undefined>>), filename)
}

/** Save a CSV text payload (already server-formatted) after ensuring a BOM. */
export async function saveCsvText(filename: string, text: string): Promise<boolean> {
  const clean = text.charCodeAt(0) === 0xfeff ? text : `\uFEFF${text}`
  const normalized = clean.replace(/(?<!\r)\n/g, '\r\n')
  return saveBlob(new Blob([normalized], { type: 'text/csv;charset=utf-8' }), filename)
}

/** Save a single table as an Excel workbook. */
export async function saveXlsxTable(
  filename: string,
  sheet: { sheetName: string; headers?: readonly string[]; rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>; rtl?: boolean },
): Promise<boolean> {
  return saveBlob(
    buildTableXlsxBlob({
      sheetName: sheet.sheetName,
      headers: sheet.headers,
      rows: sheet.rows,
      rtl: sheet.rtl,
    }),
    filename,
  )
}

/** Save a multi-sheet Excel workbook. */
export async function saveXlsxWorkbook(filename: string, sheets: XlsxSheet[]): Promise<boolean> {
  return saveBlob(buildXlsxBlob(sheets), filename)
}

export interface TablePdfOptions {
  title: string
  subtitle?: string
  rtl?: boolean
  /** Cap rows rendered in the PDF (all rows remain in CSV/Excel). */
  maxRows?: number
  /** Localized note shown when rows are capped; `{count}` is replaced. */
  moreNote?: string
  sheetName?: string
}

/** Save a table as an A4 PDF (Arabic shaping + bidi via the shared report PDF pipeline). */
export async function saveTablePdf(
  filename: string,
  table: TableData,
  options: TablePdfOptions,
): Promise<boolean> {
  const { generateReportPdf } = await import('./reportPdf')
  const limit = options.maxRows ?? table.rows.length
  const shown = table.rows.slice(0, limit)
  const extra = table.rows.length - shown.length
  const note =
    extra > 0
      ? (options.moreNote ?? '{count} more rows — see the CSV/Excel export').replace(
          '{count}',
          String(extra),
        )
      : undefined
  const blob = await generateReportPdf({
    title: options.title,
    subtitle: options.subtitle,
    rtl: options.rtl,
    tables: [{ header: table.headers, rows: shown }],
    note,
  })
  return saveBlob(blob, filename)
}

export interface PdfSection {
  title: string
  headers: string[]
  rows: string[][]
  /** Optional per-section row cap (defaults to `maxRows`). */
  maxRows?: number
}

/** Save several tables as one PDF document (Arabic shaping + bidi aware). */
export async function saveTablesPdf(
  filename: string,
  sections: PdfSection[],
  options: { title: string; subtitle?: string; rtl?: boolean; maxRows?: number; moreNote?: string },
): Promise<boolean> {
  const { generateReportPdf } = await import('./reportPdf')
  let extraTotal = 0
  const tables = sections.map((section) => {
    const limit = section.maxRows ?? options.maxRows ?? section.rows.length
    const shown = section.rows.slice(0, limit)
    extraTotal += section.rows.length - shown.length
    return { heading: section.title, header: section.headers, rows: shown }
  })
  const note =
    extraTotal > 0
      ? (options.moreNote ?? '{count} more rows — see the CSV/Excel export').replace(
          '{count}',
          String(extraTotal),
        )
      : undefined
  const blob = await generateReportPdf({
    title: options.title,
    subtitle: options.subtitle,
    rtl: options.rtl,
    tables,
    note,
  })
  return saveBlob(blob, filename)
}

export function csvForTable(headers: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>): string {
  return buildCsvDocument(headers, rows, { bom: false })
}
