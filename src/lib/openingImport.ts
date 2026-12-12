/**
 * Parser for the "opening stock" paste table (فواتير أول المدة).
 *
 * The shop keeps its opening inventory in Excel, so the fastest entry path is
 * copy → paste → preview. This module is pure (no React, no DOM) so the exact
 * same rules run in the unit tests.
 *
 * Accepted shapes:
 *  - Tab-separated (a real Excel copy) or `;`/`,` CSV.
 *  - With a header row (Arabic or English aliases) or bare columns in the
 *    canonical order below.
 *  - Arabic-Indic digits, `٬`/`,` thousands separators, `٫` decimal comma.
 */

export const OPENING_COLUMNS = [
  'supplier',
  'category',
  'sku',
  'nameAr',
  'nameEn',
  'unit',
  'qty',
  'cost',
  'price',
] as const

export type OpeningColumn = (typeof OPENING_COLUMNS)[number]

export type OpeningError = 'supplier' | 'name' | 'qty' | 'cost' | 'price'

export interface ParsedOpeningRow {
  /** 1-based line number in the pasted text (header excluded). */
  line: number
  supplier: string
  category: string | null
  sku: string | null
  nameAr: string | null
  nameEn: string | null
  unit: 'piece' | 'box' | 'set'
  qty: number | null
  unitCostUsdCents: number | null
  priceUsdCents: number | null
  errors: OpeningError[]
}

export interface ParsedOpeningTable {
  rows: ParsedOpeningRow[]
  /** True when the first pasted line was read as a header, not as data. */
  hasHeader: boolean
  /** Column order actually used (`column → index in the split line`). */
  columns: OpeningColumn[]
  /** Raw non-empty lines that had more cells than the mapped columns. */
  extraCells: number
}

const HEADER_ALIASES: Record<OpeningColumn, readonly string[]> = {
  supplier: ['supplier', 'vendor', 'المورد', 'مورد', 'اسم المورد'],
  category: ['category', 'group', 'الفئة', 'فئة', 'التصنيف', 'تصنيف', 'المجموعة'],
  sku: ['sku', 'code', 'barcode', 'الرمز', 'رمز', 'الكود', 'كود', 'باركود', 'الباركود'],
  nameAr: ['name ar', 'arabic name', 'الاسم العربي', 'الاسم بالعربية', 'الاسم', 'الصنف', 'اسم الصنف'],
  nameEn: ['name en', 'english name', 'name', 'الاسم الإنجليزي', 'الاسم الانكليزي'],
  unit: ['unit', 'الوحدة', 'وحدة القياس'],
  qty: ['qty', 'quantity', 'count', 'الكمية', 'كمية', 'العدد'],
  cost: ['cost', 'unit cost', 'buy price', 'purchase price', 'الكلفة', 'التكلفة', 'سعر الشراء', 'سعر الكلفة'],
  price: ['price', 'sale price', 'selling price', 'سعر البيع', 'السعر', 'سعر المبيع'],
}

const UNIT_ALIASES: Record<string, 'piece' | 'box' | 'set'> = {
  piece: 'piece',
  pieces: 'piece',
  pc: 'piece',
  pcs: 'piece',
  حبة: 'piece',
  حبات: 'piece',
  قطعة: 'piece',
  قطع: 'piece',
  box: 'box',
  boxes: 'box',
  صندوق: 'box',
  صناديق: 'box',
  علبة: 'box',
  علب: 'box',
  كيس: 'box',
  أكياس: 'box',
  كرتون: 'box',
  كرتونة: 'box',
  باكيت: 'box',
  set: 'set',
  sets: 'set',
  طقم: 'set',
  أطقم: 'set',
  دستة: 'set',
  دزينة: 'set',
}

const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩'
const EXTENDED_INDIC = '۰۱۲۳۴۵۶۷۸۹'

/** Normalise digits and separators so the numeric regexes stay strict. */
function normalizeNumberText(raw: string): string {
  let text = raw.trim()
  text = text.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d)))
  text = text.replace(/[۰-۹]/g, (d) => String(EXTENDED_INDIC.indexOf(d)))
  text = text.replace(/٫/g, '.').replace(/٬/g, '')
  text = text.replace(/[, ]/g, '')
  return text
}

function parseQty(raw: string): number | null {
  const value = normalizeNumberText(raw)
  if (!/^\d+$/.test(value)) return null
  const qty = Number(value)
  return Number.isSafeInteger(qty) && qty > 0 ? qty : null
}

function parseCents(raw: string): number | null {
  const value = normalizeNumberText(raw)
  if (!value) return null
  if (!/^\d+(?:\.\d{0,2})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : null
}

function detectDelimiter(line: string): string {
  if (line.includes('\t')) return '\t'
  if (line.includes(';')) return ';'
  return ','
}

/** Split one CSV line, honouring double quotes around cells. */
function splitLine(line: string, delimiter: string): string[] {
  if (delimiter === '\t') return line.split('\t').map((cell) => cell.trim())
  const cells: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i]
    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        current += '"'
        i += 1
      } else {
        quoted = !quoted
      }
      continue
    }
    if (char === delimiter && !quoted) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

function matchHeader(cell: string): OpeningColumn | null {
  const value = cell.trim().toLowerCase().replace(/\s+/g, ' ')
  if (!value) return null
  for (const column of OPENING_COLUMNS) {
    if (HEADER_ALIASES[column].some((alias) => alias === value)) return column
  }
  // Fallback: a cell that starts with an alias ("الكمية (حبة)").
  for (const column of OPENING_COLUMNS) {
    if (HEADER_ALIASES[column].some((alias) => value.startsWith(alias))) return column
  }
  return null
}

function mapUnit(raw: string | undefined): 'piece' | 'box' | 'set' {
  if (!raw) return 'piece'
  return UNIT_ALIASES[raw.trim().toLowerCase()] ?? 'piece'
}

export function parseOpeningTable(text: string): ParsedOpeningTable {
  const lines = text
    .split(/\r?\n/)
    .map((line, index) => ({ index, raw: line }))
    .filter((entry) => entry.raw.trim() !== '')

  if (lines.length === 0) {
    return { rows: [], hasHeader: false, columns: [...OPENING_COLUMNS], extraCells: 0 }
  }

  const delimiter = detectDelimiter(lines[0].raw)
  const firstCells = splitLine(lines[0].raw, delimiter)
  const headerMap = new Map<OpeningColumn, number>()
  firstCells.forEach((cell, index) => {
    const column = matchHeader(cell)
    if (column && !headerMap.has(column)) headerMap.set(column, index)
  })

  const hasHeader = headerMap.size >= 2
  const columns: OpeningColumn[] = hasHeader
    ? [...headerMap.keys()]
    : [...OPENING_COLUMNS]
  const indexOf = (column: OpeningColumn): number =>
    hasHeader ? headerMap.get(column) ?? -1 : OPENING_COLUMNS.indexOf(column)

  const body = hasHeader ? lines.slice(1) : lines
  let extraCells = 0
  const rows: ParsedOpeningRow[] = []

  for (const entry of body) {
    const cells = splitLine(entry.raw, delimiter)
    const maxIndex = Math.max(indexOf('supplier'), ...OPENING_COLUMNS.map(indexOf))
    if (maxIndex >= 0 && cells.length > maxIndex + 1 && cells.slice(maxIndex + 1).some((c) => c)) {
      extraCells += 1
    }
    const cell = (column: OpeningColumn): string => {
      const index = indexOf(column)
      return index >= 0 ? (cells[index] ?? '').trim() : ''
    }

    const supplier = cell('supplier')
    const nameAr = cell('nameAr') || null
    const nameEn = cell('nameEn') || null
    const qtyRaw = cell('qty')
    const costRaw = cell('cost')
    const priceRaw = cell('price')

    const qty = parseQty(qtyRaw)
    const cost = parseCents(costRaw)
    const price = priceRaw === '' ? null : parseCents(priceRaw)

    const errors: OpeningError[] = []
    if (!supplier) errors.push('supplier')
    if (!nameAr && !nameEn) errors.push('name')
    if (qty === null) errors.push('qty')
    if (cost === null) errors.push('cost')
    if (priceRaw !== '' && price === null) errors.push('price')

    rows.push({
      line: entry.index + 1,
      supplier,
      category: cell('category') || null,
      sku: cell('sku') || null,
      nameAr,
      nameEn,
      unit: mapUnit(cell('unit') || undefined),
      qty,
      unitCostUsdCents: cost,
      priceUsdCents: price,
      errors,
    })
  }

  return { rows, hasHeader, columns, extraCells }
}

/** The header line to copy back into Excel (canonical column order). */
export const OPENING_TEMPLATE_HEADER =
  'المورد\tالفئة\tالرمز\tالاسم العربي\tالاسم الإنجليزي\tالوحدة\tالكمية\tالتكلفة\tسعر البيع'
