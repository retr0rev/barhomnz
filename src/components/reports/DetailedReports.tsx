/**
 * Detailed legacy reports (seven read-only tabs) restyled for Barhomnz 2.0.
 *
 * Every report is fetched through `reportsApi` with the applied filters and
 * the CSV export points at `exportCsvUrl` with the SAME params, so screen and
 * file can never disagree. PDF summaries exist for the daily and profit tabs.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Archive,
  BadgeDollarSign,
  Check,
  Download,
  FileSpreadsheet,
  History,
  Hourglass,
  Package,
  Percent,
  Printer,
  ReceiptText,
  RefreshCw,
  ShoppingCart,
  TrendingUp,
  TriangleAlert,
  Truck,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import type { CurrencyCode, ProductUnit } from '../../../shared/types'
import {
  exportCsvUrl,
  reportsApi,
  type CategorySummary,
  type DailyReport,
  type DeadStockReportDto,
  type InventoryAgeBucketKey,
  type InventoryAgeReportDto,
  type InventoryStatementDto,
  type InventoryStatementMovementsDto,
  type LowStockRow,
  type ProfitReport,
  type PurchaseReportRow,
  type ReconciliationReport,
  type ReorderReportDto,
  type ReportExportType,
  type ReportParams,
  type StockRow,
  type StockStatus,
  type TopSellerRow,
} from '../../lib/api'
import { UNIT_LABELS } from '../../lib/constants'
import {
  formatBusinessDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatPercentBp,
  formatQty,
} from '../../lib/format'
import {
  PROFIT_DAY_ROW_LIMIT,
  generateDailyPdf,
  generateProfitPdf,
} from '../../lib/reportPdf'
import { saveBlob, saveUrl } from '../../lib/download'
import {
  fetchCsvTable,
  saveCsvTable,
  saveTablePdf,
  saveXlsxTable,
  type TableData,
} from '../../lib/exporting'
import { printDocumentHtml } from '../../lib/printHtml'
import { navigate } from '../../lib/router'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import reportsStrings from '../../i18n/v2/reports'
import {
  InventoryStatementView,
  buildInventoryStatementPrintHtml,
} from './InventoryStatementView'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  StatCard,
  type BadgeTone,
} from '../kit'

export type DetailedTab =
  | 'daily'
  | 'profit'
  | 'top'
  | 'stock'
  | 'low'
  | 'recon'
  | 'purchases'
  | 'reorder'
  | 'dead'
  | 'aging'
  | 'inventory-statement'

const TABS: readonly DetailedTab[] = [
  'daily',
  'profit',
  'top',
  'stock',
  'low',
  'recon',
  'purchases',
  'reorder',
  'dead',
  'aging',
  'inventory-statement',
]

/** CSV export types; the detailed inventory statement has no CSV endpoint. */
const EXPORT_TYPES: Partial<Record<DetailedTab, ReportExportType>> = {
  daily: 'daily',
  profit: 'profit',
  top: 'top-sellers',
  stock: 'stock',
  low: 'low-stock',
  recon: 'reconciliation',
  purchases: 'purchases',
  reorder: 'reorder',
  dead: 'dead-stock',
  aging: 'inventory-age',
}

/** Inventory-age buckets in display order (backend may omit empty buckets). */
const AGE_BUCKETS: readonly InventoryAgeBucketKey[] = ['0_30', '31_60', '61_90', '90_plus']

const AGE_BUCKET_TONES: Record<InventoryAgeBucketKey, BadgeTone> = {
  '0_30': 'accent',
  '31_60': 'info',
  '61_90': 'warning',
  '90_plus': 'danger',
}

const STOCK_BADGE_TONES: Record<StockStatus, BadgeTone> = {
  in: 'success',
  low: 'warning',
  out: 'danger',
}

const LIMIT_OPTIONS = [10, 25, 50] as const

const DASH = '—'
const KNOWN_UNITS: readonly string[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

/** Draft / applied control values. Reports ignore the fields they do not use. */
interface Filters {
  date: string
  from: string
  to: string
  limit: number
  shiftId: string
  inventoryCategoryId: string
  inventoryQ: string
  includeZero: boolean
}

const EMPTY_FILTERS: Filters = {
  date: '',
  from: '',
  to: '',
  limit: 10,
  shiftId: '',
  inventoryCategoryId: '',
  inventoryQ: '',
  includeZero: false,
}

/** Flatten categories in parent→child order with depth for indentation. */
function categoryTreeOptions(
  list: readonly CategorySummary[],
  lang: 'ar' | 'en',
): Array<{ cat: CategorySummary; depth: number }> {
  const byId = new Map<number, CategorySummary>()
  for (const cat of list) byId.set(cat.id, cat)
  const children = new Map<number, CategorySummary[]>()
  const roots: CategorySummary[] = []
  for (const cat of list) {
    const pid = cat.parentId ?? null
    if (pid !== null && pid !== cat.id && byId.has(pid)) {
      const siblings = children.get(pid) ?? []
      siblings.push(cat)
      children.set(pid, siblings)
    } else {
      roots.push(cat)
    }
  }
  const cmp = (a: CategorySummary, b: CategorySummary): number =>
    (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
    displayName(a, lang, `#${a.id}`).localeCompare(
      displayName(b, lang, `#${b.id}`),
      lang === 'ar' ? 'ar' : 'en',
    )
  roots.sort(cmp)
  for (const siblings of children.values()) siblings.sort(cmp)
  const out: Array<{ cat: CategorySummary; depth: number }> = []
  const seen = new Set<number>()
  const walk = (cat: CategorySummary, depth: number): void => {
    if (seen.has(cat.id)) return
    seen.add(cat.id)
    out.push({ cat, depth })
    for (const child of children.get(cat.id) ?? []) walk(child, depth + 1)
  }
  for (const root of roots) walk(root, 0)
  // Cycles/orphans that were never reached become roots so nothing is hidden.
  for (const cat of list) if (!seen.has(cat.id)) walk(cat, 0)
  return out
}

/** Response of the active tab; the tag drives the render switch. */
type ReportData =
  | { tab: 'daily'; daily: DailyReport }
  | { tab: 'profit'; profit: ProfitReport }
  | { tab: 'top'; top: TopSellerRow[] }
  | { tab: 'stock'; stock: StockRow[] }
  | { tab: 'low'; low: LowStockRow[] }
  | { tab: 'recon'; recon: ReconciliationReport }
  | { tab: 'purchases'; purchases: PurchaseReportRow[] }
  | { tab: 'reorder'; reorder: ReorderReportDto }
  | { tab: 'dead'; dead: DeadStockReportDto }
  | { tab: 'aging'; aging: InventoryAgeReportDto }
  | { tab: 'inventory-statement'; inventoryStatement: InventoryStatementDto }

/** Only the params the current report understands, empty values omitted. */
function csvParams(tab: DetailedTab, filters: Filters, deadDays: number): ReportParams {
  const range: ReportParams = {}
  if (filters.from) range.from = filters.from
  if (filters.to) range.to = filters.to

  switch (tab) {
    case 'daily':
      return filters.date ? { date: filters.date } : {}
    case 'profit':
    case 'purchases':
      return range
    case 'top':
      return { ...range, limit: filters.limit }
    case 'recon':
      return filters.shiftId ? { shiftId: Number(filters.shiftId) } : {}
    case 'dead':
      return { days: deadDays }
    default:
      return {}
  }
}

/** Product name with cross-language fallback. */
function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: 'ar' | 'en',
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function unitLabel(unit: string, lang: 'ar' | 'en'): string {
  if (KNOWN_UNITS.includes(unit)) {
    return tr(UNIT_LABELS[unit as ProductUnit], lang)
  }
  return unit
}

function formatTimestamp(value: string | null, lang: 'ar' | 'en'): string {
  if (!value) return DASH
  const ms = Date.parse(value)
  if (!Number.isFinite(ms)) return value
  return formatDateTime(value, lang) || value
}

const TH = 'whitespace-nowrap px-4 py-3 text-start text-xs font-medium text-muted'
const TH_END = 'whitespace-nowrap px-4 py-3 text-end text-xs font-medium text-muted'
const TD_MUTED = 'num whitespace-nowrap px-4 py-3 text-xs text-muted'
const TD_END = 'num whitespace-nowrap px-4 py-3 text-end text-xs text-ink'
const TD_END_MUTED = 'num whitespace-nowrap px-4 py-3 text-end text-xs text-muted'
const TD_END_STRONG =
  'num whitespace-nowrap px-4 py-3 text-end text-xs font-semibold text-ink'

function ReportTable({
  minWidthClass,
  children,
}: {
  minWidthClass: string
  children: ReactNode
}) {
  return (
    <div className="thin-scroll overflow-x-auto">
      <table className={`w-full ${minWidthClass} text-start text-xs`}>{children}</table>
    </div>
  )
}

export function DetailedReports({ initialTab }: { initialTab?: DetailedTab } = {}) {
  const { lang } = useI18n()
  const strings = tr(reportsStrings, lang)
  const s = strings.detailed

  const [tab, setTab] = useState<DetailedTab>(initialTab ?? 'daily')
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS)
  const [refreshKey, setRefreshKey] = useState(0)
  const [data, setData] = useState<ReportData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [csvBusy, setCsvBusy] = useState(false)
  const [xlsxBusy, setXlsxBusy] = useState(false)
  const [pdfBusy, setPdfBusy] = useState(false)
  const [printBusy, setPrintBusy] = useState(false)

  const settings = useAppStore((state) => state.settings)
  const categories = useAppStore((state) => state.categories)
  const categoryOptions = useMemo(
    () => categoryTreeOptions(categories, lang),
    [categories, lang],
  )

  // Follow deep-link tab changes while the page stays mounted.
  useEffect(() => {
    if (!initialTab) return
    setTab((current) => (current === initialTab ? current : initialTab))
  }, [initialTab])
  const defaultDeadDays = settings?.deadStockDays ?? 60
  const [deadDaysInput, setDeadDaysInput] = useState(() => String(defaultDeadDays))
  const [deadDays, setDeadDays] = useState(defaultDeadDays)
  const [deadDaysInvalid, setDeadDaysInvalid] = useState(false)
  const deadTouched = useRef(false)

  // Adopt the saved setting once it arrives, unless the user already edited it.
  useEffect(() => {
    if (deadTouched.current || settings?.deadStockDays === undefined) return
    setDeadDaysInput(String(settings.deadStockDays))
    setDeadDays(settings.deadStockDays)
  }, [settings?.deadStockDays])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setData(null)
    setFileError(null)

    const run = async () => {
      try {
        switch (tab) {
          case 'daily': {
            const daily = await reportsApi.daily(applied.date || undefined)
            if (!cancelled) setData({ tab: 'daily', daily })
            break
          }
          case 'profit': {
            const profit = await reportsApi.profit(
              applied.from || undefined,
              applied.to || undefined,
            )
            if (!cancelled) setData({ tab: 'profit', profit })
            break
          }
          case 'top': {
            const top = await reportsApi.topSellers(
              applied.from || undefined,
              applied.to || undefined,
              applied.limit,
            )
            if (!cancelled) setData({ tab: 'top', top })
            break
          }
          case 'stock': {
            const stock = await reportsApi.stock()
            if (!cancelled) setData({ tab: 'stock', stock })
            break
          }
          case 'low': {
            const low = await reportsApi.lowStock()
            if (!cancelled) setData({ tab: 'low', low })
            break
          }
          case 'recon': {
            const recon = await reportsApi.reconciliation(
              applied.shiftId ? Number(applied.shiftId) : undefined,
            )
            if (!cancelled) setData({ tab: 'recon', recon })
            break
          }
          case 'purchases': {
            const purchases = await reportsApi.purchases(
              applied.from || undefined,
              applied.to || undefined,
            )
            if (!cancelled) setData({ tab: 'purchases', purchases })
            break
          }
          case 'reorder': {
            const reorder = await reportsApi.reorder()
            if (!cancelled) setData({ tab: 'reorder', reorder })
            break
          }
          case 'dead': {
            const dead = await reportsApi.deadStock(deadDays)
            if (!cancelled) setData({ tab: 'dead', dead })
            break
          }
          case 'aging': {
            const aging = await reportsApi.inventoryAge()
            if (!cancelled) setData({ tab: 'aging', aging })
            break
          }
          case 'inventory-statement': {
            const categoryId = applied.inventoryCategoryId
              ? Number(applied.inventoryCategoryId)
              : undefined
            const statement = await reportsApi.inventoryStatement({
              from: applied.from || undefined,
              to: applied.to || undefined,
              categoryId:
                categoryId !== undefined && Number.isFinite(categoryId)
                  ? categoryId
                  : undefined,
              q: applied.inventoryQ.trim() || undefined,
              includeZero: applied.includeZero,
            })
            if (!cancelled) setData({ tab: 'inventory-statement', inventoryStatement: statement })
            break
          }
        }
      } catch {
        if (cancelled) return
        setError(s.loadError)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [tab, applied, refreshKey, deadDays, s])

  function selectTab(next: DetailedTab) {
    if (next === tab) return
    setTab(next)
    // Tab switches fetch with whatever is currently typed (reports are read-only).
    setApplied({ ...filters })
  }

  function applyFilters() {
    setApplied({ ...filters })
    // Same values still deserve a refetch (e.g. after a shift closed).
    setRefreshKey((key) => key + 1)
  }

  function updateFilters(patch: Partial<Filters>) {
    setFilters((current) => ({ ...current, ...patch }))
  }

  function applyDeadDays() {
    const raw = deadDaysInput.trim()
    const parsed = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 1 || parsed > 3650) {
      setDeadDaysInvalid(true)
      return
    }
    setDeadDaysInvalid(false)
    deadTouched.current = true
    if (parsed === deadDays) {
      setRefreshKey((key) => key + 1)
    } else {
      setDeadDays(parsed)
    }
  }

  const dailyShownDate = filters.date || (data?.tab === 'daily' ? data.daily.date : '')
  const exportType = EXPORT_TYPES[tab]
  const csvHref = exportType
    ? exportCsvUrl(exportType, csvParams(tab, applied, deadDays))
    : null

  const tabLabel = tab === 'inventory-statement' ? s.tabs.inventoryStatement : s.tabs[tab]
  const stamp = new Date().toISOString().slice(0, 10)

  function inventoryTable(report: InventoryStatementDto): TableData {
    const c = s.inventory.columns
    const headers = [
      c.sku,
      c.product,
      c.category,
      c.unit,
      c.openingQty,
      c.inQty,
      c.outQty,
      c.closingQty,
      c.unitCost,
      c.openingValue,
      c.closingValue,
    ]
    const rows = report.rows.map((row) => {
      const name = lang === 'ar' ? row.nameAr || row.nameEn || row.sku : row.nameEn || row.nameAr || row.sku
      const category =
        lang === 'ar'
          ? row.categoryNameAr || row.categoryNameEn || ''
          : row.categoryNameEn || row.categoryNameAr || ''
      return [
        row.sku,
        name,
        category,
        UNIT_LABELS[row.unit as ProductUnit]?.[lang] ?? row.unit,
        formatQty(row.openingQty, lang),
        formatQty(row.inQty, lang),
        formatQty(row.outQty, lang),
        formatQty(row.closingQty, lang),
        formatMoney(row.costUsdCents, 'USD', lang),
        formatMoney(row.openingValueUsdCents, 'USD', lang),
        formatMoney(row.closingValueUsdCents, 'USD', lang),
      ]
    })
    rows.push([
      s.inventory.totals,
      '',
      '',
      '',
      formatQty(report.totals.openingQty, lang),
      formatQty(report.totals.inQty, lang),
      formatQty(report.totals.outQty, lang),
      formatQty(report.totals.closingQty, lang),
      '',
      formatMoney(report.totals.openingValueUsdCents, 'USD', lang),
      formatMoney(report.totals.closingValueUsdCents, 'USD', lang),
    ])
    return { headers, rows }
  }

  async function currentTable(): Promise<TableData | null> {
    if (tab === 'inventory-statement') {
      return data?.tab === 'inventory-statement' ? inventoryTable(data.inventoryStatement) : null
    }
    if (!csvHref) return null
    const table = await fetchCsvTable(csvHref)
    return { headers: table.headers, rows: table.rows }
  }

  async function handleDownloadCsv(): Promise<void> {
    if (csvBusy) return
    setCsvBusy(true)
    setFileError(null)
    try {
      let saved = false
      if (tab === 'inventory-statement') {
        const table = await currentTable()
        if (table) saved = await saveCsvTable(`report-${tab}-${stamp}.csv`, table)
      } else if (csvHref) {
        saved = await saveUrl(csvHref, `report-${tab}-${stamp}.csv`)
      }
      if (saved) toast.success(s.csvSaved)
    } catch {
      setFileError(s.errDownload)
      toast.error(s.errDownload)
    } finally {
      setCsvBusy(false)
    }
  }

  async function handleDownloadXlsx(): Promise<void> {
    if (xlsxBusy) return
    setXlsxBusy(true)
    setFileError(null)
    try {
      const table = await currentTable()
      if (!table) return
      const saved = await saveXlsxTable(`report-${tab}-${stamp}.xlsx`, {
        sheetName: tabLabel,
        headers: table.headers,
        rows: table.rows,
        rtl: lang === 'ar',
      })
      if (saved) toast.success(s.xlsxSaved)
    } catch {
      setFileError(s.xlsxError)
      toast.error(s.xlsxError)
    } finally {
      setXlsxBusy(false)
    }
  }

  async function handleDownloadPdf(): Promise<void> {
    if (!data || pdfBusy) return
    setPdfBusy(true)
    setFileError(null)
    try {
      if (data.tab === 'daily') {
        const blob = await generateDailyPdf(
          data.daily,
          data.daily.date,
          {
            title: s.tabs.daily,
            dateLabel: s.date,
            totalsHeading: s.pdf.totals,
            receiptsLabel: s.receipts,
            grossLabel: s.gross,
            refundsLabel: s.refunds,
            netLabel: s.net,
            bucketsHeading: s.pdf.buckets,
            bucketHeader: [
              s.method,
              s.currency,
              s.gross,
              s.refunds,
              s.net,
              s.netUsd,
              s.count,
            ],
            methodCash: s.methodCash,
            methodShamcash: s.methodShamcash,
          },
          { rtl: lang === 'ar' },
        )
        const saved = await saveBlob(blob, `report-daily-${data.daily.date}.pdf`)
        if (saved) toast.success(s.pdfSaved)
      } else if (data.tab === 'profit') {
        const extraDays = Math.max(0, data.profit.byDay.length - PROFIT_DAY_ROW_LIMIT)
        const blob = await generateProfitPdf(
          data.profit,
          {
            title: s.tabs.profit,
            rangeLabel: s.pdf.range,
            netRevenueLabel: s.netRevenue,
            costLabel: s.cost,
            expensesLabel: s.expenses,
            profitLabel: s.profit,
            marginLabel: s.margin,
            byDayHeading: s.pdf.byDay,
            byDayHeader: [s.day, s.netRevenue, s.cost, s.expenses, s.profit],
          },
          extraDays > 0
            ? { note: `+${extraDays} — ${s.pdf.moreDays}`, rtl: lang === 'ar' }
            : { rtl: lang === 'ar' },
        )
        const saved = await saveBlob(blob, `report-profit-${data.profit.from}-${data.profit.to}.pdf`)
        if (saved) toast.success(s.pdfSaved)
      } else {
        const table = await currentTable()
        if (!table) return
        const subtitle =
          data.tab === 'inventory-statement'
            ? `${data.inventoryStatement.from} — ${data.inventoryStatement.to}`
            : applied.from || applied.to
              ? `${applied.from ?? '…'} — ${applied.to ?? '…'}`
              : undefined
        const saved = await saveTablePdf(`report-${tab}-${stamp}.pdf`, table, {
          title: tabLabel,
          subtitle,
          rtl: lang === 'ar',
          maxRows: 600,
          moreNote: s.pdfMoreRows,
        })
        if (saved) toast.success(s.pdfSaved)
      }
    } catch {
      setFileError(s.pdfError)
      toast.error(s.pdfError)
    } finally {
      setPdfBusy(false)
    }
  }

  async function handlePrintInventory(report: InventoryStatementDto): Promise<void> {
    if (printBusy) return
    setPrintBusy(true)
    setFileError(null)
    try {
      // Fetch the movement ledger for every shown product so the printed
      // statement matches the screen (totals + per-product details).
      const entries = await Promise.all(
        report.rows.map(async (row) => {
          const movements = await reportsApi.inventoryStatementMovements({
            productId: row.productId,
            from: report.from,
            to: report.to,
          })
          return [row.productId, movements] as const
        }),
      )
      const movementsByProduct = new Map<number, InventoryStatementMovementsDto>(entries)
      const selectedCategory = applied.inventoryCategoryId
        ? categories.find((c) => String(c.id) === applied.inventoryCategoryId)
        : undefined
      const categoryName = applied.inventoryCategoryId
        ? selectedCategory
          ? displayName(selectedCategory, lang, `#${selectedCategory.id}`)
          : `#${applied.inventoryCategoryId}`
        : undefined
      const html = buildInventoryStatementPrintHtml({
        report,
        movementsByProduct,
        lang,
        s,
        shopName:
          lang === 'ar' ? (settings?.shopNameAr ?? '') : (settings?.shopNameEn ?? ''),
        categoryName,
        search: applied.inventoryQ,
        includeZero: applied.includeZero,
      })
      printDocumentHtml(html, {
        title: s.tabs.inventoryStatement,
        pageCss: 'size: A4 landscape; margin: 10mm;',
      })
    } catch {
      setFileError(s.inventory.printError)
      toast.error(s.inventory.printError)
    } finally {
      setPrintBusy(false)
    }
  }

  const money = (cents: number): string => formatMoney(cents, 'USD', lang)
  const moneyCell = (minor: number | null, currency: CurrencyCode): string =>
    minor === null ? DASH : formatMoney(minor, currency, lang)

  function varianceCell(minor: number | null, currency: CurrencyCode) {
    if (minor === null) return <span className="text-muted">{DASH}</span>
    return (
      <span className={minor !== 0 ? 'font-medium text-danger' : 'text-muted'}>
        {formatMoney(minor, currency, lang)}
      </span>
    )
  }

  function EmptyReport() {
    return <EmptyState compact icon={<ReceiptText className="size-4" />} title={s.noData} />
  }

  function LoadingBlock() {
    return (
      <div role="status" aria-label={s.loading} className="space-y-4">
        <span className="sr-only">{s.loading}</span>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-28 rounded-card" />
          ))}
        </div>
        <Card className="space-y-3 p-4">
          {[0, 1, 2, 3, 4].map((index) => (
            <Skeleton key={index} className="h-10" />
          ))}
        </Card>
      </div>
    )
  }

  function renderControls() {
    switch (tab) {
      case 'daily':
        return (
          <>
            <Field label={s.date} htmlFor="report-date" className="w-full sm:w-44">
              <Input
                id="report-date"
                type="date"
                value={dailyShownDate}
                onChange={(event) => updateFilters({ date: event.target.value })}
                className="num"
              />
            </Field>
            <Button icon={<Check className="size-4" />} onClick={applyFilters}>
              {s.apply}
            </Button>
          </>
        )
      case 'profit':
      case 'top':
      case 'purchases':
        return (
          <>
            <Field label={s.from} htmlFor="report-from" className="w-full sm:w-44">
              <Input
                id="report-from"
                type="date"
                value={filters.from}
                onChange={(event) => updateFilters({ from: event.target.value })}
                className="num"
              />
            </Field>
            <Field label={s.to} htmlFor="report-to" className="w-full sm:w-44">
              <Input
                id="report-to"
                type="date"
                value={filters.to}
                onChange={(event) => updateFilters({ to: event.target.value })}
                className="num"
              />
            </Field>
            {tab === 'top' ? (
              <Field label={s.limit} htmlFor="report-limit" className="w-full sm:w-32">
                <Select
                  id="report-limit"
                  value={filters.limit}
                  onChange={(event) => updateFilters({ limit: Number(event.target.value) })}
                >
                  {LIMIT_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
            <Button icon={<Check className="size-4" />} onClick={applyFilters}>
              {s.apply}
            </Button>
          </>
        )
      case 'recon':
        return (
          <>
            <Field label={s.shiftId} htmlFor="report-shift" className="w-full sm:w-52">
              <Input
                id="report-shift"
                inputMode="numeric"
                autoComplete="off"
                placeholder={s.shiftIdPlaceholder}
                value={filters.shiftId}
                onChange={(event) =>
                  updateFilters({ shiftId: event.target.value.replace(/[^\d]/g, '') })
                }
                className="num"
              />
            </Field>
            <Button icon={<Check className="size-4" />} onClick={applyFilters}>
              {s.apply}
            </Button>
          </>
        )
      case 'inventory-statement':
        return (
          <>
            <Field label={s.from} htmlFor="report-from" className="w-full sm:w-44">
              <Input
                id="report-from"
                type="date"
                value={filters.from}
                onChange={(event) => updateFilters({ from: event.target.value })}
                className="num"
              />
            </Field>
            <Field label={s.to} htmlFor="report-to" className="w-full sm:w-44">
              <Input
                id="report-to"
                type="date"
                value={filters.to}
                onChange={(event) => updateFilters({ to: event.target.value })}
                className="num"
              />
            </Field>
            <Field
              label={s.inventory.category}
              htmlFor="report-inventory-category"
              className="w-full sm:w-52"
            >
              <Select
                id="report-inventory-category"
                value={filters.inventoryCategoryId}
                onChange={(event) =>
                  updateFilters({ inventoryCategoryId: event.target.value })
                }
              >
                <option value="">{s.inventory.categoryAll}</option>
                {categoryOptions.map(({ cat, depth }) => (
                  <option key={cat.id} value={String(cat.id)}>
                    {`${'— '.repeat(depth)}${displayName(cat, lang, `#${cat.id}`)}`}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={s.inventory.search}
              htmlFor="report-inventory-search"
              className="w-full sm:w-52"
            >
              <Input
                id="report-inventory-search"
                type="search"
                value={filters.inventoryQ}
                onChange={(event) => updateFilters({ inventoryQ: event.target.value })}
                placeholder={s.inventory.searchPlaceholder}
                autoComplete="off"
              />
            </Field>
            <label
              htmlFor="report-include-zero"
              className="inline-flex h-10 cursor-pointer select-none items-center gap-2 self-end text-xs text-ink"
            >
              <input
                id="report-include-zero"
                type="checkbox"
                checked={filters.includeZero}
                onChange={(event) => updateFilters({ includeZero: event.target.checked })}
                className="size-4 accent-[var(--accent)]"
              />
              {s.inventory.includeZero}
            </label>
            <Button icon={<Check className="size-4" />} onClick={applyFilters}>
              {s.inventory.apply}
            </Button>
          </>
        )
      case 'dead':
        return (
          <>
            <Field
              label={s.dead.daysLabel}
              htmlFor="report-dead-days"
              className="w-full sm:w-52"
              error={deadDaysInvalid ? s.dead.daysInvalid : null}
            >
              <Input
                id="report-dead-days"
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={deadDaysInput}
                invalid={deadDaysInvalid}
                onChange={(event) => {
                  deadTouched.current = true
                  setDeadDaysInput(event.target.value.replace(/[^\d]/g, ''))
                  if (deadDaysInvalid) setDeadDaysInvalid(false)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') applyDeadDays()
                }}
                className="num"
              />
            </Field>
            <Button icon={<Check className="size-4" />} onClick={applyDeadDays}>
              {s.apply}
            </Button>
          </>
        )
      default:
        return null
    }
  }

  const hint =
    tab === 'daily'
      ? s.todayHint
      : tab === 'profit' || tab === 'top' || tab === 'purchases'
        ? s.rangeHint
        : tab === 'dead'
          ? s.dead.daysHint
          : tab === 'inventory-statement'
            ? s.inventory.hint
            : null

  function renderDaily(report: DailyReport) {
    const cards = [
      {
        label: s.receipts,
        value: formatNumber(report.receiptCount, 0, 0, lang),
        icon: <ReceiptText className="size-4" />,
        tone: 'accent' as const,
      },
      {
        label: s.gross,
        value: money(report.totalsUsd.grossUsdCents),
        icon: <BadgeDollarSign className="size-4" />,
        tone: 'info' as const,
      },
      {
        label: s.refunds,
        value: money(report.totalsUsd.refundsUsdCents),
        icon: <History className="size-4" />,
        tone: 'danger' as const,
      },
      {
        label: s.net,
        value: money(report.totalsUsd.netUsdCents),
        icon: <Wallet className="size-4" />,
        tone: 'success' as const,
      },
    ]

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-2 gap-3 md:grid-cols-4">
          {cards.map((card) => (
            <StatCard
              key={card.label}
              label={card.label}
              value={card.value}
              icon={card.icon}
              tone={card.tone}
            />
          ))}
        </div>

        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
            <span>
              {s.date}:{' '}
              <span className="num font-medium text-ink">
                {formatBusinessDate(report.date, lang)}
              </span>
            </span>
            <span className="num">
              {formatNumber(report.receiptCount, 0, 0, lang)} · {s.receipts}
            </span>
          </div>

          {report.buckets.length === 0 ? (
            <EmptyReport />
          ) : (
            <ReportTable minWidthClass="min-w-[840px]">
              <thead>
                <tr>
                  <th scope="col" className={TH}>
                    {s.method}
                  </th>
                  <th scope="col" className={TH}>
                    {s.currency}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.gross}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.refunds}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.net}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.netUsd}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.count}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.buckets.map((bucket) => (
                  <tr
                    key={`${bucket.paymentMethod}-${bucket.paymentCurrency}`}
                   
                  >
                    <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                      {bucket.paymentMethod === 'cash' ? s.methodCash : s.methodShamcash}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                      <span dir="ltr">{bucket.paymentCurrency}</span>
                    </td>
                    <td className={TD_END_MUTED}>
                      {formatMoney(bucket.grossDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {formatMoney(bucket.refundsDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className={TD_END_STRONG}>
                      {formatMoney(bucket.netDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className={TD_END_MUTED}>{money(bucket.netUsdCents)}</td>
                    <td className={TD_END_MUTED}>
                      {formatNumber(bucket.count, 0, 0, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          )}
        </Card>
      </div>
    )
  }

  function renderProfit(report: ProfitReport) {
    const cards = [
      {
        label: s.netRevenue,
        value: money(report.netRevenueUsdCents),
        icon: <BadgeDollarSign className="size-4" />,
        tone: 'accent' as const,
      },
      {
        label: s.cost,
        value: money(report.costUsdCents),
        icon: <Package className="size-4" />,
        tone: 'info' as const,
      },
      {
        label: s.expenses,
        value: money(report.expensesUsdCents),
        icon: <ReceiptText className="size-4" />,
        tone: 'warning' as const,
      },
      {
        label: s.profit,
        value: money(report.profitUsdCents),
        icon: <TrendingUp className="size-4" />,
        tone: 'success' as const,
      },
      {
        label: s.margin,
        value: formatPercentBp(report.marginBps, 2, lang),
        icon: <Percent className="size-4" />,
        tone: 'accent' as const,
      },
    ]

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
          {cards.map((card) => (
            <StatCard
              key={card.label}
              label={card.label}
              value={card.value}
              icon={card.icon}
              tone={card.tone}
            />
          ))}
        </div>

        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
            <span>
              {s.pdf.range}:{' '}
              <span className="num font-medium text-ink">
                {formatBusinessDate(report.from, lang)} —{' '}
                {formatBusinessDate(report.to, lang)}
              </span>
            </span>
          </div>

          {report.byDay.length === 0 ? (
            <EmptyReport />
          ) : (
            <ReportTable minWidthClass="min-w-[640px]">
              <thead>
                <tr>
                  <th scope="col" className={TH}>
                    {s.day}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.netRevenue}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.cost}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.expenses}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.profit}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.byDay.map((row) => (
                  <tr key={row.date}>
                    <td className={TD_MUTED}>{formatBusinessDate(row.date, lang)}</td>
                    <td className={TD_END_MUTED}>{money(row.netRevenueUsdCents)}</td>
                    <td className={TD_END_MUTED}>{money(row.costUsdCents)}</td>
                    <td className={TD_END_MUTED}>{money(row.expensesUsdCents)}</td>
                    <td className={TD_END_STRONG}>{money(row.profitUsdCents)}</td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          )}
        </Card>
      </div>
    )
  }

  function renderTop(rows: TopSellerRow[]) {
    if (rows.length === 0) {
      return (
        <Card>
          <EmptyReport />
        </Card>
      )
    }

    const totalQty = rows.reduce((sum, row) => sum + row.qtySold, 0)
    const totalNet = rows.reduce((sum, row) => sum + row.netUsdCents, 0)
    const totalProfit = rows.reduce((sum, row) => sum + row.profitUsdCents, 0)

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            label={s.qtySold}
            value={formatQty(totalQty, lang)}
            icon={<Package className="size-4" />}
            tone="accent"
          />
          <StatCard
            label={s.netUsd}
            value={money(totalNet)}
            icon={<BadgeDollarSign className="size-4" />}
            tone="info"
          />
          <StatCard
            label={s.profit}
            value={money(totalProfit)}
            icon={<TrendingUp className="size-4" />}
            tone="success"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[720px]">
            <thead>
              <tr>
                <th scope="col" className={TH}>
                  {s.product}
                </th>
                <th scope="col" className={TH}>
                  {s.sku}
                </th>
                <th scope="col" className={TH_END}>
                  {s.qtySold}
                </th>
                <th scope="col" className={TH_END}>
                  {s.netUsd}
                </th>
                <th scope="col" className={TH_END}>
                  {s.profit}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  key={`${row.productId}-${row.sku}`}
                 
                >
                  <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                    {displayName(row, lang, row.sku || DASH)}
                  </td>
                  <td className={TD_MUTED}>
                    <span dir="ltr">{row.sku || DASH}</span>
                  </td>
                  <td className={TD_END_MUTED}>{formatQty(row.qtySold, lang)}</td>
                  <td className={TD_END_MUTED}>{money(row.netUsdCents)}</td>
                  <td className={TD_END_STRONG}>{money(row.profitUsdCents)}</td>
                </tr>
              ))}
            </tbody>
          </ReportTable>
        </Card>
      </div>
    )
  }

  function renderStock(rows: StockRow[]) {
    if (rows.length === 0) {
      return (
        <Card>
          <EmptyReport />
        </Card>
      )
    }

    const totalValue = rows.reduce((sum, row) => sum + row.stockValueUsdCents, 0)
    const alertCount = rows.filter((row) => row.status !== 'in').length

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            label={s.skuCount}
            value={formatNumber(rows.length, 0, 0, lang)}
            icon={<Package className="size-4" />}
            tone="accent"
          />
          <StatCard
            label={s.totalStockValue}
            value={money(totalValue)}
            icon={<Wallet className="size-4" />}
            tone="info"
          />
          <StatCard
            label={s.stockAlerts}
            value={formatNumber(alertCount, 0, 0, lang)}
            icon={<TriangleAlert className="size-4" />}
            tone={alertCount > 0 ? 'warning' : 'success'}
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[920px]">
            <thead>
              <tr>
                <th scope="col" className={TH}>
                  {s.sku}
                </th>
                <th scope="col" className={TH}>
                  {s.product}
                </th>
                <th scope="col" className={TH}>
                  {s.bin}
                </th>
                <th scope="col" className={TH_END}>
                  {s.onHand}
                </th>
                <th scope="col" className={TH_END}>
                  {s.cost}
                </th>
                <th scope="col" className={TH_END}>
                  {s.stockValue}
                </th>
                <th scope="col" className={TH}>
                  {s.status}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.productId}>
                  <td className={TD_MUTED}>
                    <span dir="ltr">{row.sku || DASH}</span>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                    {displayName(row, lang, row.sku || DASH)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                    {row.binLabel ?? DASH}
                  </td>
                  <td className={TD_END}>
                    {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                  </td>
                  <td className={TD_END_MUTED}>{money(row.costUsdCents)}</td>
                  <td className={TD_END_MUTED}>{money(row.stockValueUsdCents)}</td>
                  <td className="whitespace-nowrap px-4 py-3">
                    <Badge tone={STOCK_BADGE_TONES[row.status]}>
                      {row.status === 'in'
                        ? s.inStock
                        : row.status === 'low'
                          ? s.lowStock
                          : s.outOfStock}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </ReportTable>
        </Card>
      </div>
    )
  }

  function renderLowStock(rows: LowStockRow[]) {
    if (rows.length === 0) {
      return (
        <Card>
          <EmptyReport />
        </Card>
      )
    }

    const outCount = rows.filter((row) => row.status === 'out').length
    const lowCount = rows.length - outCount
    const reorderTotal = rows.reduce(
      (sum, row) => sum + Math.max(0, row.reorderPoint - row.onHand),
      0,
    )

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            label={s.lowCount}
            value={formatNumber(lowCount, 0, 0, lang)}
            icon={<TriangleAlert className="size-4" />}
            tone="warning"
          />
          <StatCard
            label={s.outCount}
            value={formatNumber(outCount, 0, 0, lang)}
            icon={<Package className="size-4" />}
            tone={outCount > 0 ? 'danger' : 'success'}
          />
          <StatCard
            label={s.reorderTotal}
            value={formatQty(reorderTotal, lang)}
            icon={<History className="size-4" />}
            tone="accent"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[980px]">
            <thead>
              <tr>
                <th scope="col" className={TH}>
                  {s.sku}
                </th>
                <th scope="col" className={TH}>
                  {s.product}
                </th>
                <th scope="col" className={TH}>
                  {s.bin}
                </th>
                <th scope="col" className={TH_END}>
                  {s.onHand}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorderPoint}
                </th>
                <th scope="col" className={TH_END}>
                  {s.qtyToReorder}
                </th>
                <th scope="col" className={TH}>
                  {s.status}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const qtyToReorder = Math.max(0, row.reorderPoint - row.onHand)
                return (
                  <tr key={row.productId}>
                    <td className={TD_MUTED}>
                      <span dir="ltr">{row.sku || DASH}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                      {displayName(row, lang, row.sku || DASH)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                      {row.binLabel ?? DASH}
                    </td>
                    <td className={TD_END}>
                      {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {formatQty(row.reorderPoint, lang)}
                    </td>
                    <td className={TD_END_STRONG}>{formatQty(qtyToReorder, lang)}</td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <Badge tone={STOCK_BADGE_TONES[row.status]}>
                        {row.status === 'in'
                          ? s.inStock
                          : row.status === 'low'
                            ? s.lowStock
                            : s.outOfStock}
                      </Badge>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </ReportTable>
        </Card>
      </div>
    )
  }

  function renderRecon(report: ReconciliationReport) {
    return (
      <div className="space-y-4">
        <Card className="p-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            <div className="min-w-0">
              <p className="text-xs text-muted">{s.shift}</p>
              <p className="num mt-1 text-sm font-semibold text-ink">{report.shiftId}</p>
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted">{s.businessDate}</p>
              <p className="num mt-1 text-sm font-semibold text-ink">
                {formatBusinessDate(report.businessDate, lang)}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted">{s.status}</p>
              <div className="mt-1">
                <Badge tone={report.status === 'open' ? 'info' : 'neutral'}>
                  {report.status === 'open' ? s.statusOpen : s.statusClosed}
                </Badge>
              </div>
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted">{s.openedAt}</p>
              <p className="num mt-1 text-xs font-semibold text-ink">
                {formatTimestamp(report.openedAt, lang)}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-xs text-muted">{s.closedAt}</p>
              <p className="num mt-1 text-xs font-semibold text-ink">
                {formatTimestamp(report.closedAt, lang)}
              </p>
            </div>
          </div>
        </Card>

        <Card className="overflow-hidden">
          {report.currencyTotals.length === 0 ? (
            <EmptyReport />
          ) : (
            <ReportTable minWidthClass="min-w-[1040px]">
              <thead>
                <tr>
                  <th scope="col" className={TH}>
                    {s.currency}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.openingFloat}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.expected} ({s.methodCash})
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.counted} ({s.methodCash})
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.variance} ({s.methodCash})
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.expected} ({s.methodShamcash})
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.counted} ({s.methodShamcash})
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.variance} ({s.methodShamcash})
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.currencyTotals.map((total) => (
                  <tr key={total.currency}>
                    <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                      <span dir="ltr">{total.currency}</span>
                    </td>
                    <td className={TD_END_MUTED}>
                      {formatMoney(total.openingFloatMinor, total.currency, lang)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {moneyCell(total.expectedCashMinor, total.currency)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {moneyCell(total.countedCashMinor, total.currency)}
                    </td>
                    <td className={TD_END}>
                      {varianceCell(total.varianceCashMinor, total.currency)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {moneyCell(total.expectedShamCashMinor, total.currency)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {moneyCell(total.countedShamCashMinor, total.currency)}
                    </td>
                    <td className={TD_END}>
                      {varianceCell(total.varianceShamCashMinor, total.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          )}
        </Card>
      </div>
    )
  }

  function renderPurchases(rows: PurchaseReportRow[]) {
    if (rows.length === 0) {
      return (
        <Card>
          <EmptyReport />
        </Card>
      )
    }

    const totalQty = rows.reduce((sum, row) => sum + row.totalQty, 0)
    const totalCost = rows.reduce((sum, row) => sum + row.totalCostUsdCents, 0)

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3">
          <StatCard
            label={s.invoicesCount}
            value={formatNumber(rows.length, 0, 0, lang)}
            icon={<Truck className="size-4" />}
            tone="accent"
          />
          <StatCard
            label={s.totalQty}
            value={formatQty(totalQty, lang)}
            icon={<Package className="size-4" />}
            tone="info"
          />
          <StatCard
            label={s.totalCost}
            value={money(totalCost)}
            icon={<BadgeDollarSign className="size-4" />}
            tone="success"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[900px]">
            <thead>
              <tr>
                <th scope="col" className={TH}>
                  {s.receivedAt}
                </th>
                <th scope="col" className={TH}>
                  {s.supplier}
                </th>
                <th scope="col" className={TH}>
                  {s.invoiceRef}
                </th>
                <th scope="col" className={TH_END}>
                  {s.lines}
                </th>
                <th scope="col" className={TH_END}>
                  {s.qty}
                </th>
                <th scope="col" className={TH_END}>
                  {s.totalCost}
                </th>
                <th scope="col" className={TH}>
                  {s.actor}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className={TD_MUTED}>
                    {formatBusinessDate(row.receivedAt.slice(0, 10), lang)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs font-medium text-ink">
                    {row.supplierName || DASH}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                    {row.invoiceRef ?? DASH}
                  </td>
                  <td className={TD_END_MUTED}>{formatNumber(row.lineCount, 0, 0, lang)}</td>
                  <td className={TD_END_MUTED}>{formatQty(row.totalQty, lang)}</td>
                  <td className={TD_END_STRONG}>{money(row.totalCostUsdCents)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                    {row.actor ?? DASH}
                  </td>
                </tr>
              ))}
            </tbody>
          </ReportTable>
        </Card>
      </div>
    )
  }

  function ProductCell({
    row,
  }: {
    row: { nameEn: string | null; nameAr: string | null; sku: string }
  }) {
    return (
      <td className="whitespace-nowrap px-4 py-3">
        <p className="text-xs font-medium text-ink">
          {displayName(row, lang, row.sku || DASH)}
        </p>
        <p className="num mt-1 text-xs text-muted">
          <span dir="ltr">{row.sku || DASH}</span>
        </p>
      </td>
    )
  }

  function renderReorder(report: ReorderReportDto) {
    return (
      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
          <span className="flex items-center gap-2">
            <ShoppingCart className="size-4 shrink-0 text-accent" aria-hidden="true" />
            {fill(s.reorder.summary, {
              lead: formatNumber(report.leadDays, 0, 0, lang),
              cover: formatNumber(report.coverDays, 0, 0, lang),
            })}
          </span>
          <span className="num">
            {fill(s.reorder.rowsCount, {
              count: formatNumber(report.rows.length, 0, 0, lang),
            })}
          </span>
        </div>

        {report.rows.length === 0 ? (
          <EmptyState
            compact
            icon={<ShoppingCart className="size-4" />}
            title={s.reorder.emptyTitle}
            description={s.reorder.emptyDesc}
          />
        ) : (
          <ReportTable minWidthClass="min-w-[1320px]">
            <thead>
              <tr>
                <th scope="col" className={TH}>
                  {s.product}
                </th>
                <th scope="col" className={TH_END}>
                  {s.onHand}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.sold30}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.avgDaily}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.daysLeft}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.onOrder}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.suggestedQty}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.unitCost}
                </th>
                <th scope="col" className={TH_END}>
                  {s.reorder.estimatedCost}
                </th>
                <th scope="col" className={TH}>
                  {s.supplier}
                </th>
                <th scope="col" className={TH_END}>
                  <span className="sr-only">{s.reorder.createPo}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((row) => (
                <tr key={row.productId}>
                  <ProductCell row={row} />
                  <td className={TD_END}>
                    {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                  </td>
                  <td className={TD_END_MUTED}>{formatQty(row.sold30, lang)}</td>
                  <td className={TD_END_MUTED}>
                    {formatNumber(row.avgDaily, 1, 1, lang)}
                  </td>
                  <td className={TD_END_MUTED}>
                    {row.daysLeft === null ? DASH : formatNumber(row.daysLeft, 1, 0, lang)}
                  </td>
                  <td className={TD_END_MUTED}>{formatQty(row.onOrder, lang)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-end">
                    <Badge tone="accent" className="num">
                      {formatQty(row.suggestedQty, lang)}
                    </Badge>
                  </td>
                  <td className={TD_END_MUTED}>{money(row.unitCostUsdCents)}</td>
                  <td className={TD_END_STRONG}>{money(row.estimatedCostUsdCents)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                    {row.supplierName || DASH}
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 text-end">
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={<ShoppingCart className="size-4" />}
                      onClick={() =>
                        navigate('purchases', {
                          newPoProduct: String(row.productId),
                          newPoQty: String(row.suggestedQty),
                        })
                      }
                    >
                      {s.reorder.createPo}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </ReportTable>
        )}
      </Card>
    )
  }

  function renderDeadStock(report: DeadStockReportDto) {
    const cards = [
      {
        label: s.dead.countLabel,
        value: formatNumber(report.totals.count, 0, 0, lang),
        icon: <Archive className="size-4" />,
        tone: 'warning' as const,
      },
      {
        label: s.dead.stockValueLabel,
        value: money(report.totals.stockValueUsdCents),
        icon: <Wallet className="size-4" />,
        tone: 'info' as const,
      },
      {
        label: s.dead.retailValueLabel,
        value: money(report.totals.retailValueUsdCents),
        icon: <BadgeDollarSign className="size-4" />,
        tone: 'success' as const,
      },
    ]

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-3">
          {cards.map((card) => (
            <StatCard
              key={card.label}
              label={card.label}
              value={card.value}
              icon={card.icon}
              tone={card.tone}
            />
          ))}
        </div>

        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
            <span className="flex items-center gap-2">
              <Archive className="size-4 shrink-0 text-accent" aria-hidden="true" />
              {fill(s.dead.windowLabel, { days: formatNumber(report.days, 0, 0, lang) })}
            </span>
          </div>

          {report.rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Archive className="size-4" />}
              title={s.dead.emptyTitle}
              description={fill(s.dead.emptyDesc, {
                days: formatNumber(report.days, 0, 0, lang),
              })}
            />
          ) : (
            <ReportTable minWidthClass="min-w-[1080px]">
              <thead>
                <tr>
                  <th scope="col" className={TH}>
                    {s.product}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.onHand}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.cost}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.stockValue}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.dead.retailValue}
                  </th>
                  <th scope="col" className={TH}>
                    {s.dead.lastSold}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.dead.daysSinceLastSale}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.productId}>
                    <ProductCell row={row} />
                    <td className={TD_END}>
                      {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                    </td>
                    <td className={TD_END_MUTED}>{money(row.unitCostUsdCents)}</td>
                    <td className={TD_END_STRONG}>{money(row.stockValueUsdCents)}</td>
                    <td className={TD_END_MUTED}>{money(row.retailValueUsdCents)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                      {row.lastSoldDate
                        ? formatBusinessDate(row.lastSoldDate, lang)
                        : s.dead.neverSold}
                    </td>
                    <td className={TD_END_MUTED}>
                      {row.daysSinceLastSale === null
                        ? DASH
                        : formatNumber(row.daysSinceLastSale, 0, 0, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          )}
        </Card>
      </div>
    )
  }

  function renderInventoryAge(report: InventoryAgeReportDto) {
    const bucketCards = AGE_BUCKETS.map((key, index) => {
      const bucket = report.buckets.find((entry) => entry.key === key)
      const icons = [
        <Package key="0" className="size-4" />,
        <Hourglass key="1" className="size-4" />,
        <Hourglass key="2" className="size-4" />,
        <Archive key="3" className="size-4" />,
      ]
      const tones = ['accent', 'info', 'warning', 'danger'] as const
      return {
        key,
        label: s.aging.buckets[key],
        value: money(bucket?.stockValueUsdCents ?? 0),
        hint: `${fill(s.aging.bucketUnits, {
          units: formatNumber(bucket?.units ?? 0, 0, 0, lang),
        })} · ${fill(s.aging.bucketProducts, {
          count: formatNumber(bucket?.productsCount ?? 0, 0, 0, lang),
        })}`,
        icon: icons[index],
        tone: tones[index],
      }
    })

    return (
      <div className="space-y-4">
        <div className="stagger-children grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {bucketCards.map((card) => (
            <StatCard
              key={card.key}
              label={card.label}
              value={card.value}
              hint={card.hint}
              icon={card.icon}
              tone={card.tone}
            />
          ))}
        </div>

        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-xs text-muted">
            <span className="flex items-center gap-2">
              <Hourglass className="size-4 shrink-0 text-accent" aria-hidden="true" />
              {s.aging.heading}
            </span>
            <span className="num">
              {fill(s.aging.rowsCount, {
                count: formatNumber(report.rows.length, 0, 0, lang),
              })}
            </span>
          </div>

          {report.rows.length === 0 ? (
            <EmptyState
              compact
              icon={<Hourglass className="size-4" />}
              title={s.aging.emptyTitle}
              description={s.aging.emptyDesc}
            />
          ) : (
            <ReportTable minWidthClass="min-w-[1040px]">
              <thead>
                <tr>
                  <th scope="col" className={TH}>
                    {s.product}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.onHand}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.stockValue}
                  </th>
                  <th scope="col" className={TH}>
                    {s.dead.lastSold}
                  </th>
                  <th scope="col" className={TH_END}>
                    {s.aging.ageDaysCol}
                  </th>
                  <th scope="col" className={TH}>
                    {s.aging.bucketCol}
                  </th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((row) => (
                  <tr key={row.productId}>
                    <ProductCell row={row} />
                    <td className={TD_END}>
                      {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                    </td>
                    <td className={TD_END_STRONG}>{money(row.stockValueUsdCents)}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-xs text-muted">
                      {row.lastSoldDate
                        ? formatBusinessDate(row.lastSoldDate, lang)
                        : s.dead.neverSold}
                    </td>
                    <td className={TD_END_MUTED}>
                      {fill(s.aging.ageDays, {
                        days: formatNumber(row.ageDays, 0, 0, lang),
                      })}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">
                      <Badge tone={AGE_BUCKET_TONES[row.bucket]}>
                        {s.aging.buckets[row.bucket]}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </ReportTable>
          )}
        </Card>
      </div>
    )
  }

  function renderReport() {
    if (!data) return null
    switch (data.tab) {
      case 'daily':
        return renderDaily(data.daily)
      case 'profit':
        return renderProfit(data.profit)
      case 'top':
        return renderTop(data.top)
      case 'stock':
        return renderStock(data.stock)
      case 'low':
        return renderLowStock(data.low)
      case 'recon':
        return renderRecon(data.recon)
      case 'purchases':
        return renderPurchases(data.purchases)
      case 'reorder':
        return renderReorder(data.reorder)
      case 'dead':
        return renderDeadStock(data.dead)
      case 'aging':
        return renderInventoryAge(data.aging)
      case 'inventory-statement':
        return (
          <InventoryStatementView
            key={`${applied.from}|${applied.to}|${applied.inventoryCategoryId}|${applied.inventoryQ}|${applied.includeZero ? 1 : 0}|${refreshKey}`}
            report={data.inventoryStatement}
            lang={lang}
            s={s}
          />
        )
    }
  }

  const exportable = Boolean(exportType) || tab === 'inventory-statement'
  const pdfDisabled = loading || pdfBusy || !data || data.tab !== tab

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label={s.tabsAria}
        className="flex flex-wrap gap-2"
      >
        {TABS.map((id) => {
          const active = id === tab
          const label = id === 'inventory-statement' ? s.tabs.inventoryStatement : s.tabs[id]
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(id)}
              className={`h-8 shrink-0 whitespace-nowrap rounded-control border px-4 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg ${
                active
                  ? 'border-accent bg-accent text-accent-ink'
                  : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink'
              }`}
            >
              {label}
            </button>
          )
        })}
      </div>

      <Card className="p-4">
        <div className="flex flex-wrap items-end gap-3">
          {renderControls()}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              icon={<RefreshCw className="size-4" />}
              onClick={() => setRefreshKey((key) => key + 1)}
              loading={loading}
              title={s.refresh}
              aria-label={s.refresh}
            >
              {s.refresh}
            </Button>
            {tab === 'inventory-statement' ? (
              <Button
                variant="secondary"
                icon={<Printer className="size-4" />}
                onClick={() => {
                  if (data?.tab === 'inventory-statement') {
                    void handlePrintInventory(data.inventoryStatement)
                  }
                }}
                loading={printBusy}
                disabled={loading || !data || data.tab !== 'inventory-statement'}
              >
                {printBusy ? s.inventory.printing : s.inventory.printButton}
              </Button>
            ) : null}
            {exportable ? (
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                onClick={() => void handleDownloadCsv()}
                loading={csvBusy}
                disabled={loading}
              >
                {s.downloadCsv}
              </Button>
            ) : null}
            {exportable ? (
              <Button
                variant="secondary"
                icon={<FileSpreadsheet className="size-4" />}
                onClick={() => void handleDownloadXlsx()}
                loading={xlsxBusy}
                disabled={loading}
              >
                {s.downloadXlsx}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              icon={<Download className="size-4" />}
              onClick={() => void handleDownloadPdf()}
              loading={pdfBusy}
              disabled={pdfDisabled}
            >
              {s.downloadPdf}
            </Button>
          </div>
        </div>
        {hint ? <p className="mt-2 text-xs text-muted">{hint}</p> : null}
        {fileError ? (
          <p role="alert" className="mt-2 text-xs text-danger">
            {fileError}
          </p>
        ) : null}
      </Card>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/30 bg-danger-soft px-4 py-3 text-xs text-danger"
        >
          <p className="flex items-center gap-2">
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setRefreshKey((key) => key + 1)}
            loading={loading}
          >
            {s.retry}
          </Button>
        </div>
      ) : null}

      {loading ? <LoadingBlock /> : error ? null : renderReport()}
    </div>
  )
}
