/**
 * Bilingual (AR/EN) formatter for tabular exports (Excel & PDF).
 *
 * Server CSV endpoints intentionally emit stable camelCase keys, raw minor
 * unit integers, ISO timestamps, and English enums for machine compatibility.
 * Before rendering user-facing Excel workbooks or printable PDFs, this module:
 *  - Translates raw schema headers into clean Arabic or English titles.
 *  - Formats minor-unit currencies (USD 2dp, SYP 0dp), USD cents, booleans,
 *    ISO timestamps, and localized payment/status/unit enums.
 *  - For PDFs only, merges redundant columns (`nameAr`+`nameEn`, `status`+
 *    `refundState`, `businessDate`+`createdAt` time) and hides all-empty
 *    optional columns so wide exports stay spacious and scannable on A4.
 */

export type ExportLang = 'ar' | 'en'
export type ExportTarget = 'pdf' | 'xlsx'

export interface ExportTableInput {
  headers: ReadonlyArray<string | number | null | undefined>
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>
}

export interface FormattedExportTable {
  headers: string[]
  rows: string[][]
  /** True for columns that hold numeric/monetary values (used for alignment). */
  numericColumns: boolean[]
}

const HEADER_LABELS: Record<string, { ar: string; en: string }> = {
  id: { ar: '#', en: '#' },
  productId: { ar: 'رقم المنتج', en: 'Product #' },
  product: { ar: 'رقم المنتج', en: 'Product #' },
  saleId: { ar: 'رقم البيع', en: 'Sale #' },
  shiftId: { ar: 'رقم الوردية', en: 'Shift #' },
  supplierId: { ar: 'رقم المورد', en: 'Supplier #' },
  categoryId: { ar: 'التصنيف', en: 'Category' },
  sku: { ar: 'الرمز', en: 'SKU' },
  barcode: { ar: 'الباركود', en: 'Barcode' },
  name: { ar: 'الاسم', en: 'Name' },
  nameAr: { ar: 'الاسم (عربي)', en: 'Arabic Name' },
  nameEn: { ar: 'الاسم (إنجليزي)', en: 'English Name' },
  category: { ar: 'التصنيف', en: 'Category' },
  binLabel: { ar: 'الرف', en: 'Bin' },
  unit: { ar: 'الوحدة', en: 'Unit' },
  baseUnit: { ar: 'الوحدة الأساس', en: 'Base Unit' },
  onHand: { ar: 'الكمية', en: 'On Hand' },
  costUsd: { ar: 'التكلفة ($)', en: 'Cost ($)' },
  costUsdCents: { ar: 'التكلفة ($)', en: 'Cost ($)' },
  unitCost: { ar: 'تكلفة الوحدة ($)', en: 'Unit Cost ($)' },
  salePriceUsd: { ar: 'سعر البيع ($)', en: 'Price ($)' },
  stockValue: { ar: 'قيمة المخزون ($)', en: 'Stock Value ($)' },
  stockValueUsdCents: { ar: 'قيمة المخزون ($)', en: 'Stock Value ($)' },
  retailValue: { ar: 'القيمة البيعية ($)', en: 'Retail Value ($)' },
  reorderPoint: { ar: 'حد الطلب', en: 'Reorder' },
  lowStockThreshold: { ar: 'حد التنبيه', en: 'Low Stock' },
  active: { ar: 'فعّال', en: 'Active' },
  receiptNo: { ar: 'رقم الإيصال', en: 'Receipt #' },
  businessDate: { ar: 'التاريخ', en: 'Date' },
  date: { ar: 'التاريخ', en: 'Date' },
  createdAt: { ar: 'وقت الإنشاء', en: 'Created At' },
  openedAt: { ar: 'وقت الفتح', en: 'Opened At' },
  closedAt: { ar: 'وقت الإغلاق', en: 'Closed At' },
  receivedAt: { ar: 'تاريخ الاستلام', en: 'Received At' },
  status: { ar: 'الحالة', en: 'Status' },
  refundState: { ar: 'حالة الاسترداد', en: 'Refund State' },
  customerName: { ar: 'العميل', en: 'Customer' },
  cashier: { ar: 'المستخدم', en: 'Cashier' },
  actor: { ar: 'المستخدم', en: 'User' },
  username: { ar: 'المستخدم', en: 'User' },
  role: { ar: 'الصلاحية', en: 'Role' },
  paymentMethods: { ar: 'طريقة الدفع', en: 'Payment' },
  paymentMethod: { ar: 'طريقة الدفع', en: 'Payment' },
  refundMethod: { ar: 'طريقة الاسترداد', en: 'Refund Method' },
  currency: { ar: 'العملة', en: 'Currency' },
  paymentCurrency: { ar: 'العملة', en: 'Currency' },
  netUsd: { ar: 'الصافي ($)', en: 'Net ($)' },
  netUsdCents: { ar: 'الصافي ($)', en: 'Net ($)' },
  grossUsdCents: { ar: 'الإجمالي ($)', en: 'Gross ($)' },
  refundsUsdCents: { ar: 'المرتجعات ($)', en: 'Refunds ($)' },
  netRevenueUsdCents: { ar: 'صافي المبيعات ($)', en: 'Net Revenue ($)' },
  grossProfitUsdCents: { ar: 'مجمل الربح ($)', en: 'Gross Profit ($)' },
  expensesUsdCents: { ar: 'المصاريف ($)', en: 'Expenses ($)' },
  profitUsdCents: { ar: 'الربح ($)', en: 'Profit ($)' },
  totalCostUsdCents: { ar: 'إجمالي التكلفة ($)', en: 'Total Cost ($)' },
  amountUsdCents: { ar: 'المبلغ ($)', en: 'Amount ($)' },
  totalDueMinor: { ar: 'المطلوب', en: 'Total Due' },
  paid: { ar: 'المدفوع', en: 'Paid' },
  tendered: { ar: 'المستلم', en: 'Tendered' },
  change: { ar: 'الباقي', en: 'Change' },
  amountMinor: { ar: 'المبلغ', en: 'Amount' },
  grossDueMinor: { ar: 'الإجمالي', en: 'Gross' },
  refundsDueMinor: { ar: 'المرتجعات', en: 'Refunds' },
  netDueMinor: { ar: 'الصافي', en: 'Net' },
  openingFloatMinor: { ar: 'الافتتاحي', en: 'Opening' },
  expectedCashMinor: { ar: 'النقد المتوقع', en: 'Expected Cash' },
  countedCashMinor: { ar: 'النقد المعدود', en: 'Counted Cash' },
  varianceCashMinor: { ar: 'فرق النقد', en: 'Cash Variance' },
  expectedShamCashMinor: { ar: 'شام كاش المتوقع', en: 'Expected ShamCash' },
  countedShamCashMinor: { ar: 'شام كاش المعدود', en: 'Counted ShamCash' },
  varianceShamCashMinor: { ar: 'فرق شام كاش', en: 'ShamCash Variance' },
  phone: { ar: 'الهاتف', en: 'Phone' },
  email: { ar: 'البريد', en: 'Email' },
  address: { ar: 'العنوان', en: 'Address' },
  notes: { ar: 'ملاحظات', en: 'Notes' },
  note: { ar: 'ملاحظة', en: 'Note' },
  visits: { ar: 'الزيارات', en: 'Visits' },
  totalSpentUsd: { ar: 'إجمالي المشتريات ($)', en: 'Total Spent ($)' },
  loyaltyPoints: { ar: 'النقاط', en: 'Points' },
  creditBalanceUsd: { ar: 'الذمم ($)', en: 'Credit ($)' },
  reasonText: { ar: 'السبب', en: 'Reason' },
  restockLines: { ar: 'المُعاد للمخزون', en: 'Restocked' },
  sold30: { ar: 'مبيعات 30 يوم', en: 'Sold 30d' },
  avgDaily: { ar: 'المعدل اليومي', en: 'Avg/Day' },
  daysLeft: { ar: 'أيام متبقية', en: 'Days Left' },
  onOrder: { ar: 'قيد الطلب', en: 'On Order' },
  suggestedQty: { ar: 'الكمية المقترحة', en: 'Suggested Qty' },
  estimatedCost: { ar: 'التكلفة التقديرية ($)', en: 'Est. Cost ($)' },
  supplier: { ar: 'المورد', en: 'Supplier' },
  supplierName: { ar: 'المورد', en: 'Supplier' },
  invoiceRef: { ar: 'رقم الفاتورة', en: 'Invoice Ref' },
  lineCount: { ar: 'الأصناف', en: 'Lines' },
  totalQty: { ar: 'الكمية', en: 'Total Qty' },
  lastSoldDate: { ar: 'آخر بيع', en: 'Last Sold' },
  daysSinceLastSale: { ar: 'أيام الركود', en: 'Idle Days' },
  ageDays: { ar: 'العمر (يوم)', en: 'Age (d)' },
  bucket: { ar: 'الفئة العمرية', en: 'Age Bucket' },
  voided: { ar: 'ملغى', en: 'Voided' },
  count: { ar: 'العدد', en: 'Count' },
  qtySold: { ar: 'الكمية المباعة', en: 'Qty Sold' },
  action: { ar: 'الإجراء', en: 'Action' },
  entityType: { ar: 'السجل', en: 'Entity' },
  entityId: { ar: 'رقم السجل', en: 'Entity #' },
  summary: { ar: 'الملخص', en: 'Summary' },
  details: { ar: 'التفاصيل', en: 'Details' },
}

const USD_CENTS_KEYS = new Set([
  'costUsdCents',
  'stockValueUsdCents',
  'netUsdCents',
  'grossUsdCents',
  'refundsUsdCents',
  'netRevenueUsdCents',
  'grossProfitUsdCents',
  'expensesUsdCents',
  'profitUsdCents',
  'totalCostUsdCents',
  'amountUsdCents',
])

const USD_DECIMAL_KEYS = new Set([
  'costUsd',
  'salePriceUsd',
  'netUsd',
  'totalSpentUsd',
  'creditBalanceUsd',
  'unitCost',
  'stockValue',
  'retailValue',
  'estimatedCost',
])

const CURRENCY_MINOR_KEYS = new Set([
  'totalDueMinor',
  'paid',
  'tendered',
  'change',
  'amountMinor',
  'grossDueMinor',
  'refundsDueMinor',
  'netDueMinor',
  'openingFloatMinor',
  'expectedCashMinor',
  'countedCashMinor',
  'varianceCashMinor',
  'expectedShamCashMinor',
  'countedShamCashMinor',
  'varianceShamCashMinor',
])

const BOOLEAN_KEYS = new Set(['active', 'voided'])

const TIMESTAMP_KEYS = new Set(['createdAt', 'openedAt', 'closedAt', 'receivedAt'])

const PAYMENT_KEYS = new Set(['paymentMethods', 'paymentMethod', 'refundMethod'])

const STATUS_KEYS = new Set(['status', 'refundState'])

const UNIT_KEYS = new Set(['unit', 'baseUnit'])

const NUMERIC_KEYS = new Set([
  'id',
  'productId',
  'product',
  'saleId',
  'shiftId',
  'supplierId',
  'onHand',
  'reorderPoint',
  'lowStockThreshold',
  'visits',
  'loyaltyPoints',
  'restockLines',
  'sold30',
  'avgDaily',
  'daysLeft',
  'onOrder',
  'suggestedQty',
  'lineCount',
  'totalQty',
  'daysSinceLastSale',
  'ageDays',
  'count',
  'qtySold',
  ...USD_CENTS_KEYS,
  ...USD_DECIMAL_KEYS,
  ...CURRENCY_MINOR_KEYS,
])

const OPTIONAL_EMPTY_PDF_KEYS = new Set([
  'barcode',
  'category',
  'categoryId',
  'binLabel',
  'email',
  'address',
  'notes',
  'note',
  'lowStockThreshold',
  'reorderPoint',
  'customerName',
  'reasonText',
  'details',
  'invoiceRef',
  'supplierId',
])

const PAYMENT_LABELS: Record<string, { ar: string; en: string }> = {
  cash: { ar: 'نقداً', en: 'Cash' },
  shamcash: { ar: 'شام كاش', en: 'ShamCash' },
  credit: { ar: 'آجل', en: 'Credit' },
  wallet: { ar: 'محفظة', en: 'Wallet' },
  card: { ar: 'بطاقة', en: 'Card' },
  points: { ar: 'نقاط', en: 'Points' },
  supplier_offset: { ar: 'مقاصة مورد', en: 'Supplier Offset' },
  bank: { ar: 'حوالة', en: 'Bank' },
  transfer: { ar: 'حوالة', en: 'Transfer' },
}

const STATUS_LABELS: Record<string, { ar: string; en: string }> = {
  completed: { ar: 'مكتمل', en: 'Completed' },
  refunded: { ar: 'مسترد', en: 'Refunded' },
  partial: { ar: 'مسترد جزئياً', en: 'Partial Refund' },
  partial_refund: { ar: 'مسترد جزئياً', en: 'Partial Refund' },
  partially_refunded: { ar: 'مسترد جزئياً', en: 'Partial Refund' },
  voided: { ar: 'ملغى', en: 'Voided' },
  cancelled: { ar: 'ملغى', en: 'Cancelled' },
  open: { ar: 'مفتوحة', en: 'Open' },
  closed: { ar: 'مغلقة', en: 'Closed' },
  in: { ar: 'متوفر', en: 'In Stock' },
  low: { ar: 'منخفض', en: 'Low Stock' },
  out: { ar: 'نفد', en: 'Out of Stock' },
  none: { ar: '—', en: '—' },
}

const UNIT_LABELS: Record<string, { ar: string; en: string }> = {
  piece: { ar: 'قطعة', en: 'Piece' },
  dozen: { ar: 'دستة', en: 'Dozen' },
  set: { ar: 'طقم', en: 'Set' },
  pack: { ar: 'سيريه', en: 'Pack' },
  kg: { ar: 'كغ', en: 'Kg' },
  carton: { ar: 'كرت', en: 'Carton' },
}

const BUCKET_LABELS: Record<string, { ar: string; en: string }> = {
  '0_30': { ar: '0–30 يوم', en: '0–30d' },
  '31_60': { ar: '31–60 يوم', en: '31–60d' },
  '61_90': { ar: '61–90 يوم', en: '61–90d' },
  '90_plus': { ar: '+90 يوم', en: '90+ d' },
}

const ROLE_LABELS: Record<string, { ar: string; en: string }> = {
  owner: { ar: 'المالك', en: 'Owner' },
  manager: { ar: 'مدير', en: 'Manager' },
  cashier: { ar: 'كاشير', en: 'Cashier' },
}

function groupThousands(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function formatCents(raw: string, forPdf: boolean): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return trimmed
  const rounded = Math.round(num)
  const sign = rounded < 0 ? '-' : ''
  const abs = Math.abs(rounded).toString().padStart(3, '0')
  const intPart = abs.slice(0, -2)
  const fracPart = abs.slice(-2)
  return `${sign}${forPdf ? groupThousands(intPart) : intPart}.${fracPart}`
}

function formatMinorByCurrency(raw: string, currency: string, forPdf: boolean): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return trimmed
  const code = currency.trim().toUpperCase()
  if (code === 'SYP') {
    const rounded = Math.round(num)
    const sign = rounded < 0 ? '-' : ''
    const intPart = Math.abs(rounded).toString()
    return `${sign}${forPdf ? groupThousands(intPart) : intPart}`
  }
  return formatCents(trimmed, forPdf)
}

function formatDecimalUsd(raw: string, forPdf: boolean): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  const num = Number(trimmed)
  if (!Number.isFinite(num)) return trimmed
  const fixed = num.toFixed(2)
  if (!forPdf) return fixed
  const [intRaw, frac] = fixed.split('.')
  const sign = intRaw.startsWith('-') ? '-' : ''
  const digits = sign ? intRaw.slice(1) : intRaw
  return `${sign}${groupThousands(digits)}.${frac}`
}

function formatIsoTimestamp(raw: string): string {
  const trimmed = raw.trim()
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(trimmed)
  return match ? `${match[1]} ${match[2]}` : trimmed
}

function extractTimeHm(raw: string): string | null {
  const match = /^\d{4}-\d{2}-\d{2}[T ](\d{2}:\d{2})/.exec(raw.trim())
  return match ? match[1] : null
}

function humanizeUnknownHeader(key: string): string {
  if (!key) return ''
  // Already human-readable (contains spaces, Arabic, or punctuation).
  if (/[\s\u0600-\u06FF()#$%]/.test(key)) return key
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (ch) => ch.toUpperCase())
}

function translateHeader(rawKey: string, lang: ExportLang): string {
  const known = HEADER_LABELS[rawKey]
  if (known) return known[lang]
  return humanizeUnknownHeader(rawKey)
}

function localizeList(
  raw: string,
  dict: Record<string, { ar: string; en: string }>,
  lang: ExportLang,
): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  const parts = trimmed
    .split(',')
    .map((part) => {
      const key = part.trim().toLowerCase()
      return dict[key]?.[lang] ?? part.trim()
    })
    .filter((part) => part.length > 0)
  return parts.join(lang === 'ar' ? '، ' : ', ')
}

function formatCellValue(
  key: string,
  rawVal: string,
  rowCurrency: string,
  lang: ExportLang,
  mode: ExportTarget,
): string {
  const trimmed = rawVal.trim()
  if (trimmed === '') return ''
  const forPdf = mode === 'pdf'

  if (USD_CENTS_KEYS.has(key)) {
    return formatCents(trimmed, forPdf)
  }
  if (USD_DECIMAL_KEYS.has(key)) {
    return formatDecimalUsd(trimmed, forPdf)
  }
  if (CURRENCY_MINOR_KEYS.has(key)) {
    return formatMinorByCurrency(trimmed, rowCurrency, forPdf)
  }
  if (BOOLEAN_KEYS.has(key)) {
    const truthy = trimmed === '1' || trimmed.toLowerCase() === 'true'
    return lang === 'ar' ? (truthy ? 'نعم' : 'لا') : truthy ? 'Yes' : 'No'
  }
  if (TIMESTAMP_KEYS.has(key)) {
    return formatIsoTimestamp(trimmed)
  }
  if (PAYMENT_KEYS.has(key)) {
    return localizeList(trimmed, PAYMENT_LABELS, lang)
  }
  if (STATUS_KEYS.has(key)) {
    const mapped = STATUS_LABELS[trimmed.toLowerCase()]
    return mapped ? mapped[lang] : trimmed
  }
  if (UNIT_KEYS.has(key)) {
    const mapped = UNIT_LABELS[trimmed.toLowerCase()]
    return mapped ? mapped[lang] : trimmed
  }
  if (key === 'bucket') {
    const mapped = BUCKET_LABELS[trimmed.toLowerCase()]
    return mapped ? mapped[lang] : trimmed
  }
  if (key === 'role') {
    const mapped = ROLE_LABELS[trimmed.toLowerCase()]
    return mapped ? mapped[lang] : trimmed
  }
  // Fallback ISO timestamp formatting on generic/unknown date columns.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(trimmed)) {
    return formatIsoTimestamp(trimmed)
  }
  return trimmed
}

/**
 * Format a raw table (from a CSV endpoint or UI screen) into a clean,
 * bilingual Arabic/English table ready for Excel or PDF output.
 */
export function formatExportTable(
  input: ExportTableInput,
  options: { lang: ExportLang; mode: ExportTarget },
): FormattedExportTable {
  const { lang, mode } = options
  const rawHeaders = input.headers.map((h) => (h === null || h === undefined ? '' : String(h).trim()))
  const rawRows = input.rows.map((row) =>
    Array.from({ length: rawHeaders.length }, (_, i) => {
      const val = row[i]
      return val === null || val === undefined ? '' : String(val)
    }),
  )

  const indexOf = (name: string): number => rawHeaders.indexOf(name)
  const currencyIdx = indexOf('currency') >= 0 ? indexOf('currency') : indexOf('paymentCurrency')
  const netUsdIdx = indexOf('netUsd')
  const totalDueIdx = indexOf('totalDueMinor')

  const rowCurrencyAt = (row: string[]): string => {
    if (currencyIdx >= 0 && row[currencyIdx]?.trim()) {
      return row[currencyIdx].trim().toUpperCase()
    }
    // Heuristic for exports like `returns` that include `netUsd` + `totalDueMinor` without `currency`.
    if (netUsdIdx >= 0 && totalDueIdx >= 0) {
      const usd = Number(row[netUsdIdx])
      const minor = Number(row[totalDueIdx])
      if (Number.isFinite(usd) && Number.isFinite(minor) && usd > 0) {
        if (Math.abs(minor - Math.round(usd * 100)) <= 1) return 'USD'
        return 'SYP'
      }
    }
    return 'USD'
  }

  // Track which columns are active after PDF curation.
  type ColumnPlan = {
    key: string
    label: string
    numeric: boolean
    extract: (row: string[], rowCurrency: string) => string
  }

  const nameEnIdx = indexOf('nameEn')
  const nameArIdx = indexOf('nameAr')
  const hasBothNames = mode === 'pdf' && nameEnIdx >= 0 && nameArIdx >= 0

  const statusIdx = indexOf('status')
  const refundStateIdx = indexOf('refundState')
  const mergeStatus = mode === 'pdf' && statusIdx >= 0 && refundStateIdx >= 0

  const businessDateIdx = indexOf('businessDate')
  const createdAtIdx = indexOf('createdAt')
  const mergeDateTime = mode === 'pdf' && businessDateIdx >= 0 && createdAtIdx >= 0

  const unitIdx = indexOf('unit')
  const baseUnitIdx = indexOf('baseUnit')
  const dropRedundantBaseUnit =
    mode === 'pdf' &&
    unitIdx >= 0 &&
    baseUnitIdx >= 0 &&
    rawRows.every((r) => !r[baseUnitIdx]?.trim() || r[baseUnitIdx]?.trim() === r[unitIdx]?.trim())

  const dropRedundantPaid = mode === 'pdf' && indexOf('paid') >= 0 && totalDueIdx >= 0

  const hasBusinessId = indexOf('receiptNo') >= 0 || indexOf('sku') >= 0

  let plans: ColumnPlan[] = []

  rawHeaders.forEach((key, idx) => {
    // Skip merged/redundant partner columns in PDF mode.
    if (hasBothNames && idx === nameArIdx) return
    if (mergeStatus && idx === refundStateIdx) return
    if (mergeDateTime && idx === createdAtIdx) return
    if (dropRedundantBaseUnit && idx === baseUnitIdx) return
    if (dropRedundantPaid && key === 'paid') return

    if (hasBothNames && idx === nameEnIdx) {
      plans.push({
        key: 'name',
        label: HEADER_LABELS.name[lang],
        numeric: false,
        extract: (row) => {
          const ar = row[nameArIdx]?.trim() ?? ''
          const en = row[nameEnIdx]?.trim() ?? ''
          return lang === 'ar' ? ar || en : en || ar
        },
      })
      return
    }

    if (mergeStatus && idx === statusIdx) {
      plans.push({
        key: 'status',
        label: HEADER_LABELS.status[lang],
        numeric: false,
        extract: (row) => {
          const refundVal = row[refundStateIdx]?.trim() ?? ''
          const statusVal = row[statusIdx]?.trim() ?? ''
          const chosen =
            refundVal && refundVal.toLowerCase() !== 'none' && refundVal.toLowerCase() !== 'completed'
              ? refundVal
              : statusVal || refundVal
          return formatCellValue('status', chosen, 'USD', lang, mode)
        },
      })
      return
    }

    if (mergeDateTime && idx === businessDateIdx) {
      plans.push({
        key: 'businessDate',
        label: HEADER_LABELS.businessDate[lang],
        numeric: false,
        extract: (row) => {
          const dateVal = row[businessDateIdx]?.trim() ?? ''
          const timeHm = extractTimeHm(row[createdAtIdx] ?? '')
          return dateVal && timeHm ? `${dateVal} ${timeHm}` : dateVal || formatIsoTimestamp(row[createdAtIdx] ?? '')
        },
      })
      return
    }

    plans.push({
      key,
      label: translateHeader(key, lang),
      numeric: NUMERIC_KEYS.has(key),
      extract: (row, rowCurrency) => formatCellValue(key, row[idx] ?? '', rowCurrency, lang, mode),
    })
  })

  // For PDFs with many columns, drop optional columns that are completely blank across all rows,
  // and drop the raw numeric `id` if a receipt # or SKU is already present.
  if (mode === 'pdf' && rawRows.length > 0 && plans.length > 7) {
    plans = plans.filter((plan) => {
      if (hasBusinessId && plan.key === 'id' && plans.length > 9) return false
      if (!OPTIONAL_EMPTY_PDF_KEYS.has(plan.key)) return true
      return rawRows.some((row) => {
        const val = plan.extract(row, rowCurrencyAt(row)).trim()
        return val.length > 0 && val !== '—'
      })
    })
  }

  const formattedRows = rawRows.map((row) => {
    const currency = rowCurrencyAt(row)
    return plans.map((plan) => plan.extract(row, currency))
  })

  return {
    headers: plans.map((p) => p.label),
    rows: formattedRows,
    numericColumns: plans.map((p) => p.numeric),
  }
}
