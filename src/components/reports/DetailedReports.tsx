/**
 * Detailed legacy reports (seven read-only tabs) restyled for Barhomnz 2.0.
 *
 * Every report is fetched through `reportsApi` with the applied filters and
 * the CSV export points at `exportCsvUrl` with the SAME params, so screen and
 * file can never disagree. PDF summaries exist for the daily and profit tabs.
 */
import { useEffect, useState, type ReactNode } from 'react'
import {
  BadgeDollarSign,
  Check,
  Download,
  History,
  Package,
  Percent,
  ReceiptText,
  RefreshCw,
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
  type DailyReport,
  type LowStockRow,
  type ProfitReport,
  type PurchaseReportRow,
  type ReconciliationReport,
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
import { useI18n } from '../../i18n'
import { tr } from '../../i18n/v2/tr'
import reportsStrings from '../../i18n/v2/reports'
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

type DetailedTab = 'daily' | 'profit' | 'top' | 'stock' | 'low' | 'recon' | 'purchases'

const TABS: readonly DetailedTab[] = [
  'daily',
  'profit',
  'top',
  'stock',
  'low',
  'recon',
  'purchases',
]

const EXPORT_TYPES: Record<DetailedTab, ReportExportType> = {
  daily: 'daily',
  profit: 'profit',
  top: 'top-sellers',
  stock: 'stock',
  low: 'low-stock',
  recon: 'reconciliation',
  purchases: 'purchases',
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
}

const EMPTY_FILTERS: Filters = { date: '', from: '', to: '', limit: 10, shiftId: '' }

/** Response of the active tab; the tag drives the render switch. */
type ReportData =
  | { tab: 'daily'; daily: DailyReport }
  | { tab: 'profit'; profit: ProfitReport }
  | { tab: 'top'; top: TopSellerRow[] }
  | { tab: 'stock'; stock: StockRow[] }
  | { tab: 'low'; low: LowStockRow[] }
  | { tab: 'recon'; recon: ReconciliationReport }
  | { tab: 'purchases'; purchases: PurchaseReportRow[] }

/** Only the params the current report understands, empty values omitted. */
function csvParams(tab: DetailedTab, filters: Filters): ReportParams {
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

const TH = 'whitespace-nowrap px-4 py-2.5 text-start text-[11px] font-medium text-muted'
const TH_END = 'whitespace-nowrap px-4 py-2.5 text-end text-[11px] font-medium text-muted'
const TD_MUTED = 'num whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted'
const TD_END = 'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] text-ink'
const TD_END_MUTED = 'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] text-muted'
const TD_END_STRONG =
  'num whitespace-nowrap px-4 py-2.5 text-end text-[12.5px] font-semibold text-ink'

function ReportTable({
  minWidthClass,
  children,
}: {
  minWidthClass: string
  children: ReactNode
}) {
  return (
    <div className="thin-scroll overflow-x-auto">
      <table className={`w-full ${minWidthClass} text-start text-[12.5px]`}>{children}</table>
    </div>
  )
}

export function DetailedReports() {
  const { lang } = useI18n()
  const strings = tr(reportsStrings, lang)
  const s = strings.detailed

  const [tab, setTab] = useState<DetailedTab>('daily')
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS)
  const [refreshKey, setRefreshKey] = useState(0)
  const [data, setData] = useState<ReportData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [csvBusy, setCsvBusy] = useState(false)
  const [pdfBusy, setPdfBusy] = useState(false)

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
  }, [tab, applied, refreshKey, s])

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

  const dailyShownDate = filters.date || (data?.tab === 'daily' ? data.daily.date : '')
  const csvHref = exportCsvUrl(EXPORT_TYPES[tab], csvParams(tab, applied))

  async function handleDownloadCsv(): Promise<void> {
    if (csvBusy) return
    setCsvBusy(true)
    setFileError(null)
    try {
      const saved = await saveUrl(
        csvHref,
        `report-${tab}-${new Date().toISOString().slice(0, 10)}.csv`,
      )
      if (saved) toast.success(s.csvSaved)
    } catch {
      setFileError(s.errDownload)
      toast.error(s.errDownload)
    } finally {
      setCsvBusy(false)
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
      }
    } catch {
      setFileError(s.pdfError)
      toast.error(s.pdfError)
    } finally {
      setPdfBusy(false)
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
    return <EmptyState compact icon={<ReceiptText className="size-5" />} title={s.noData} />
  }

  function LoadingBlock() {
    return (
      <div role="status" aria-label={s.loading} className="space-y-4">
        <span className="sr-only">{s.loading}</span>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="h-28 rounded-[20px]" />
          ))}
        </div>
        <Card className="space-y-3 p-5">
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
      default:
        return null
    }
  }

  const hint =
    tab === 'daily'
      ? s.todayHint
      : tab === 'profit' || tab === 'top' || tab === 'purchases'
        ? s.rangeHint
        : null

  function renderDaily(report: DailyReport) {
    const cards = [
      {
        label: s.receipts,
        value: formatNumber(report.receiptCount, 0, 0, lang),
        icon: <ReceiptText className="size-5" />,
        tone: 'brand' as const,
      },
      {
        label: s.gross,
        value: money(report.totalsUsd.grossUsdCents),
        icon: <BadgeDollarSign className="size-5" />,
        tone: 'info' as const,
      },
      {
        label: s.refunds,
        value: money(report.totalsUsd.refundsUsdCents),
        icon: <History className="size-5" />,
        tone: 'danger' as const,
      },
      {
        label: s.net,
        value: money(report.totalsUsd.netUsdCents),
        icon: <Wallet className="size-5" />,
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-[12px] text-muted">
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
              <thead className="border-b border-line bg-surface-2/60">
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
              <tbody className="divide-y divide-line">
                {report.buckets.map((bucket) => (
                  <tr
                    key={`${bucket.paymentMethod}-${bucket.paymentCurrency}`}
                    className="transition-colors hover:bg-surface-2/40"
                  >
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                      {bucket.paymentMethod === 'cash' ? s.methodCash : s.methodShamcash}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted">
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
        icon: <BadgeDollarSign className="size-5" />,
        tone: 'brand' as const,
      },
      {
        label: s.cost,
        value: money(report.costUsdCents),
        icon: <Package className="size-5" />,
        tone: 'info' as const,
      },
      {
        label: s.expenses,
        value: money(report.expensesUsdCents),
        icon: <ReceiptText className="size-5" />,
        tone: 'warning' as const,
      },
      {
        label: s.profit,
        value: money(report.profitUsdCents),
        icon: <TrendingUp className="size-5" />,
        tone: 'success' as const,
      },
      {
        label: s.margin,
        value: formatPercentBp(report.marginBps, 2, lang),
        icon: <Percent className="size-5" />,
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
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3 text-[12px] text-muted">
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
              <thead className="border-b border-line bg-surface-2/60">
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
              <tbody className="divide-y divide-line">
                {report.byDay.map((row) => (
                  <tr key={row.date} className="transition-colors hover:bg-surface-2/40">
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
            icon={<Package className="size-5" />}
            tone="brand"
          />
          <StatCard
            label={s.netUsd}
            value={money(totalNet)}
            icon={<BadgeDollarSign className="size-5" />}
            tone="info"
          />
          <StatCard
            label={s.profit}
            value={money(totalProfit)}
            icon={<TrendingUp className="size-5" />}
            tone="success"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[720px]">
            <thead className="border-b border-line bg-surface-2/60">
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
            <tbody className="divide-y divide-line">
              {rows.map((row) => (
                <tr
                  key={`${row.productId}-${row.sku}`}
                  className="transition-colors hover:bg-surface-2/40"
                >
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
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
            icon={<Package className="size-5" />}
            tone="brand"
          />
          <StatCard
            label={s.totalStockValue}
            value={money(totalValue)}
            icon={<Wallet className="size-5" />}
            tone="info"
          />
          <StatCard
            label={s.stockAlerts}
            value={formatNumber(alertCount, 0, 0, lang)}
            icon={<TriangleAlert className="size-5" />}
            tone={alertCount > 0 ? 'warning' : 'success'}
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[920px]">
            <thead className="border-b border-line bg-surface-2/60">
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
            <tbody className="divide-y divide-line">
              {rows.map((row) => (
                <tr key={row.productId} className="transition-colors hover:bg-surface-2/40">
                  <td className={TD_MUTED}>
                    <span dir="ltr">{row.sku || DASH}</span>
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                    {displayName(row, lang, row.sku || DASH)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted">
                    {row.binLabel ?? DASH}
                  </td>
                  <td className={TD_END}>
                    {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                  </td>
                  <td className={TD_END_MUTED}>{money(row.costUsdCents)}</td>
                  <td className={TD_END_MUTED}>{money(row.stockValueUsdCents)}</td>
                  <td className="whitespace-nowrap px-4 py-2.5">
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
            icon={<TriangleAlert className="size-5" />}
            tone="warning"
          />
          <StatCard
            label={s.outCount}
            value={formatNumber(outCount, 0, 0, lang)}
            icon={<Package className="size-5" />}
            tone={outCount > 0 ? 'danger' : 'success'}
          />
          <StatCard
            label={s.reorderTotal}
            value={formatQty(reorderTotal, lang)}
            icon={<History className="size-5" />}
            tone="brand"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[980px]">
            <thead className="border-b border-line bg-surface-2/60">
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
            <tbody className="divide-y divide-line">
              {rows.map((row) => {
                const qtyToReorder = Math.max(0, row.reorderPoint - row.onHand)
                return (
                  <tr key={row.productId} className="transition-colors hover:bg-surface-2/40">
                    <td className={TD_MUTED}>
                      <span dir="ltr">{row.sku || DASH}</span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                      {displayName(row, lang, row.sku || DASH)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted">
                      {row.binLabel ?? DASH}
                    </td>
                    <td className={TD_END}>
                      {formatQty(row.onHand, lang)} {unitLabel(row.unit, lang)}
                    </td>
                    <td className={TD_END_MUTED}>
                      {formatQty(row.reorderPoint, lang)}
                    </td>
                    <td className={TD_END_STRONG}>{formatQty(qtyToReorder, lang)}</td>
                    <td className="whitespace-nowrap px-4 py-2.5">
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
        <Card className="p-4 sm:p-5">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            <div className="min-w-0">
              <p className="text-[11px] text-muted">{s.shift}</p>
              <p className="num mt-0.5 text-[13px] font-semibold text-ink">{report.shiftId}</p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-muted">{s.businessDate}</p>
              <p className="num mt-0.5 text-[13px] font-semibold text-ink">
                {formatBusinessDate(report.businessDate, lang)}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-muted">{s.status}</p>
              <div className="mt-0.5">
                <Badge tone={report.status === 'open' ? 'info' : 'neutral'}>
                  {report.status === 'open' ? s.statusOpen : s.statusClosed}
                </Badge>
              </div>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-muted">{s.openedAt}</p>
              <p className="num mt-0.5 text-[12.5px] font-semibold text-ink">
                {formatTimestamp(report.openedAt, lang)}
              </p>
            </div>
            <div className="min-w-0">
              <p className="text-[11px] text-muted">{s.closedAt}</p>
              <p className="num mt-0.5 text-[12.5px] font-semibold text-ink">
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
              <thead className="border-b border-line bg-surface-2/60">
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
              <tbody className="divide-y divide-line">
                {report.currencyTotals.map((total) => (
                  <tr key={total.currency} className="transition-colors hover:bg-surface-2/40">
                    <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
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
            icon={<Truck className="size-5" />}
            tone="brand"
          />
          <StatCard
            label={s.totalQty}
            value={formatQty(totalQty, lang)}
            icon={<Package className="size-5" />}
            tone="info"
          />
          <StatCard
            label={s.totalCost}
            value={money(totalCost)}
            icon={<BadgeDollarSign className="size-5" />}
            tone="success"
          />
        </div>

        <Card className="overflow-hidden">
          <ReportTable minWidthClass="min-w-[900px]">
            <thead className="border-b border-line bg-surface-2/60">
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
            <tbody className="divide-y divide-line">
              {rows.map((row) => (
                <tr key={row.id} className="transition-colors hover:bg-surface-2/40">
                  <td className={TD_MUTED}>
                    {formatBusinessDate(row.receivedAt.slice(0, 10), lang)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] font-medium text-ink">
                    {row.supplierName || DASH}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted">
                    {row.invoiceRef ?? DASH}
                  </td>
                  <td className={TD_END_MUTED}>{formatNumber(row.lineCount, 0, 0, lang)}</td>
                  <td className={TD_END_MUTED}>{formatQty(row.totalQty, lang)}</td>
                  <td className={TD_END_STRONG}>{money(row.totalCostUsdCents)}</td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-[12.5px] text-muted">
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
    }
  }

  const pdfTab = tab === 'daily' || tab === 'profit'
  const pdfDisabled = loading || pdfBusy || !data || data.tab !== tab

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label={s.tabsAria}
        className="no-scrollbar flex gap-2 overflow-x-auto pb-1"
      >
        {TABS.map((id) => {
          const active = id === tab
          return (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(id)}
              className={`h-9 shrink-0 whitespace-nowrap rounded-xl border px-3.5 text-[12.5px] font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98] ${
                active
                  ? 'border-brand bg-brand text-[color:var(--brand-ink)] shadow-sm'
                  : 'border-line bg-surface text-muted hover:bg-surface-2 hover:text-ink'
              }`}
            >
              {s.tabs[id]}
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
            {pdfTab ? (
              <Button
                variant="secondary"
                icon={<Download className="size-4" />}
                onClick={() => void handleDownloadPdf()}
                loading={pdfBusy}
                disabled={pdfDisabled}
              >
                {s.downloadPdf}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              icon={<Download className="size-4" />}
              onClick={() => void handleDownloadCsv()}
              loading={csvBusy}
            >
              {s.downloadCsv}
            </Button>
          </div>
        </div>
        {hint ? <p className="mt-2 text-[11.5px] text-muted">{hint}</p> : null}
        {fileError ? (
          <p role="alert" className="mt-2 text-[11.5px] text-danger">
            {fileError}
          </p>
        ) : null}
      </Card>

      {error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/30 bg-danger-soft px-4 py-3 text-[12.5px] leading-5 text-danger"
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
