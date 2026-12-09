/**
 * Reports page (Task 15 UI): seven read-only reports + CSV downloads.
 *
 * Every report is fetched from `functions/api/reports.ts` through
 * `reportsApi`, and the CSV link points at `GET /api/reports/export.csv`
 * with the SAME applied params, so screen and file can never disagree.
 *
 * Fetching is explicit: editing the per-tab controls only changes the draft
 * filters, and the request fires on "Apply" or when the tab changes (the
 * effect is keyed by `tab` + the applied `filters` snapshot). Stock and
 * low-stock take no params and therefore only refetch on tab switch.
 *
 * All UI text comes from the shared `reports` catalog namespace (`t.reports`)
 * plus shared catalog keys; money is display-only formatting.
 */
import { useEffect, useState } from 'react'
import type { CurrencyCode } from '../../shared/types'
import {
  ApiRequestError,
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
} from '../lib/api'
import { formatMoneyMinor, formatUsdCents } from '../lib/format'
import {
  PROFIT_DAY_ROW_LIMIT,
  generateDailyPdf,
  generateProfitPdf,
} from '../lib/reportPdf'
import { useI18n } from '../i18n'
import type { Lang, Messages } from '../i18n/en'

type ReportsStrings = Messages['reports']
import { Badge, Button, type BadgeTone } from '../components/ui'

const INPUT_CLASS =
  'w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

/** Matches the `secondary` Button variant so the CSV anchor looks native. */
const DOWNLOAD_CLASS =
  'inline-flex items-center justify-center gap-2 rounded-lg border border-border bg-card px-3.5 py-2 text-sm font-semibold text-ink transition-colors hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40'

const DASH = '—'

const DATE_LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-SY-u-nu-latn',
}

type Tab = 'daily' | 'profit' | 'top' | 'stock' | 'low' | 'recon' | 'purchases'

const TABS: readonly Tab[] = ['daily', 'profit', 'top', 'stock', 'low', 'recon', 'purchases']

const TAB_LABEL_KEYS: Record<Tab, keyof ReportsStrings> = {
  daily: 'tabDaily',
  profit: 'tabProfit',
  top: 'tabTop',
  stock: 'tabStock',
  low: 'tabLow',
  recon: 'tabRecon',
  purchases: 'tabPurchases',
}

const EXPORT_TYPES: Record<Tab, ReportExportType> = {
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

const STOCK_LABEL_KEYS: Record<StockStatus, 'inStock' | 'lowStock' | 'outOfStock'> = {
  in: 'inStock',
  low: 'lowStock',
  out: 'outOfStock',
}

const LIMIT_OPTIONS = [10, 25, 50] as const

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
function csvParams(tab: Tab, filters: Filters): ReportParams {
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

/** Product name with cross-language fallback (spec §5). */
function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

/** Backend units are `piece|box|set`; unknown values render verbatim. */
function unitLabel(unit: string, units: Messages['units']): string {
  if (unit === 'piece' || unit === 'box' || unit === 'set') return units[unit]
  return unit
}

/** Localized UTC timestamp for the reconciliation summary. */
function formatTimestamp(value: string, lang: Lang): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(DATE_LOCALES[lang], {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

interface LoadingBlockProps {
  label: string
}

function LoadingBlock({ label }: LoadingBlockProps) {
  return (
    <div role="status" aria-label={label} className="space-y-2 p-4">
      <span className="sr-only">{label}</span>
      {Array.from({ length: 4 }, (_, index) => (
        <div key={index} className="h-10 animate-pulse rounded-md bg-slate-100" />
      ))}
    </div>
  )
}

export default function ReportsPage() {
  const { t, lang } = useI18n()
  const s = t.reports

  const [tab, setTab] = useState<Tab>('daily')
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS)
  const [applied, setApplied] = useState<Filters>(EMPTY_FILTERS)
  const [refreshKey, setRefreshKey] = useState(0)
  const [data, setData] = useState<ReportData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [pdfBusy, setPdfBusy] = useState(false)
  const [pdfError, setPdfError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setErrorCode(null)
    setData(null)
    setPdfError(null)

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
      } catch (err) {
        if (cancelled) return
        setError(s.loadError)
        setErrorCode(err instanceof ApiRequestError ? err.code : null)
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void run()
    return () => {
      cancelled = true
    }
  }, [tab, applied, refreshKey, s])

  function selectTab(next: Tab) {
    if (next === tab) return
    setTab(next)
    // Tab switches fetch with whatever is currently typed (reports are
    // read-only, so there is no unsaved-data risk in doing so).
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
  const csvHref = reportsApi.exportCsvUrl(EXPORT_TYPES[tab], csvParams(tab, applied))

  function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    URL.revokeObjectURL(url)
  }

  /**
   * PDF summaries exist for the Daily and Profit tabs only (spec §8.5:
   * PDF for summaries, CSV-first for detail). The lib is string-agnostic,
   * so the page passes its localized labels and pre-computed note.
   */
  async function handleDownloadPdf(): Promise<void> {
    if (!data || pdfBusy) return
    setPdfBusy(true)
    setPdfError(null)
    try {
      if (data.tab === 'daily') {
        const blob = await generateDailyPdf(data.daily, data.daily.date, {
          title: s.tabDaily,
          dateLabel: s.date,
          totalsHeading: s.pdfTotals,
          receiptsLabel: s.receipts,
          grossLabel: s.gross,
          discountLabel: s.discount,
          refundsLabel: s.refunds,
          netLabel: s.net,
          bucketsHeading: s.pdfBuckets,
          bucketHeader: [
            s.method,
            s.currency,
            s.gross,
            s.discount,
            s.refunds,
            s.net,
            s.netUsd,
            s.count,
          ],
          methodCash: t.history.methodCash,
          methodShamcash: t.history.methodShamcash,
        })
        downloadBlob(blob, `report-daily-${data.daily.date}.pdf`)
      } else if (data.tab === 'profit') {
        const extraDays = Math.max(0, data.profit.byDay.length - PROFIT_DAY_ROW_LIMIT)
        const blob = await generateProfitPdf(
          data.profit,
          {
            title: s.tabProfit,
            rangeLabel: s.pdfRange,
            netRevenueLabel: s.netRevenue,
            costLabel: s.cost,
            profitLabel: s.profit,
            marginLabel: s.margin,
            byDayHeading: s.pdfByDay,
            byDayHeader: [s.day, s.netRevenue, s.cost, s.profit],
          },
          extraDays > 0 ? { note: `+${extraDays} · ${s.pdfMoreDays}` } : {},
        )
        downloadBlob(blob, `report-profit-${data.profit.from}-${data.profit.to}.pdf`)
      }
    } catch {
      setPdfError(s.pdfError)
    } finally {
      setPdfBusy(false)
    }
  }

  const pdfTab = tab === 'daily' || tab === 'profit'
  const pdfDisabled = loading || pdfBusy || !data || data.tab !== tab

  function moneyCell(minor: number | null, currency: CurrencyCode): string {
    return minor === null ? DASH : formatMoneyMinor(minor, currency, lang)
  }

  function varianceCell(minor: number | null, currency: CurrencyCode) {
    if (minor === null) return <span className="text-slate-400">{DASH}</span>
    return (
      <span className={`font-medium ${minor !== 0 ? 'text-rose-600' : 'text-slate-600'}`}>
        {formatMoneyMinor(minor, currency, lang)}
      </span>
    )
  }

  function emptyState() {
    return <p className="px-6 py-14 text-center text-sm text-slate-500">{s.noData}</p>
  }

  function renderControls() {
    switch (tab) {
      case 'daily':
        return (
          <>
            <label
              htmlFor="report-date"
              className="flex w-full flex-col gap-1 text-xs font-medium text-slate-600 sm:w-44"
            >
              {s.date}
              <input
                id="report-date"
                type="date"
                value={dailyShownDate}
                onChange={(event) => updateFilters({ date: event.target.value })}
                className={INPUT_CLASS}
              />
            </label>
            <Button onClick={applyFilters}>{s.apply}</Button>
          </>
        )
      case 'profit':
      case 'top':
      case 'purchases': {
        return (
          <>
            <label
              htmlFor="report-from"
              className="flex w-full flex-col gap-1 text-xs font-medium text-slate-600 sm:w-44"
            >
              {s.from}
              <input
                id="report-from"
                type="date"
                value={filters.from}
                onChange={(event) => updateFilters({ from: event.target.value })}
                className={INPUT_CLASS}
              />
            </label>
            <label
              htmlFor="report-to"
              className="flex w-full flex-col gap-1 text-xs font-medium text-slate-600 sm:w-44"
            >
              {s.to}
              <input
                id="report-to"
                type="date"
                value={filters.to}
                onChange={(event) => updateFilters({ to: event.target.value })}
                className={INPUT_CLASS}
              />
            </label>
            {tab === 'top' ? (
              <label
                htmlFor="report-limit"
                className="flex w-full flex-col gap-1 text-xs font-medium text-slate-600 sm:w-32"
              >
                {s.limit}
                <select
                  id="report-limit"
                  value={filters.limit}
                  onChange={(event) => updateFilters({ limit: Number(event.target.value) })}
                  className={INPUT_CLASS}
                >
                  {LIMIT_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <Button onClick={applyFilters}>{s.apply}</Button>
          </>
        )
      }
      case 'recon':
        return (
          <>
            <label
              htmlFor="report-shift"
              className="flex w-full flex-col gap-1 text-xs font-medium text-slate-600 sm:w-52"
            >
              {s.shiftId}
              <input
                id="report-shift"
                inputMode="numeric"
                autoComplete="off"
                placeholder={s.shiftIdPlaceholder}
                value={filters.shiftId}
                onChange={(event) =>
                  updateFilters({ shiftId: event.target.value.replace(/[^\d]/g, '') })
                }
                className={INPUT_CLASS}
              />
            </label>
            <Button onClick={applyFilters}>{s.apply}</Button>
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
    const cards: Array<{ label: string; value: string }> = [
      { label: s.receipts, value: String(report.receiptCount) },
      { label: s.gross, value: formatUsdCents(report.totalsUsd.grossUsdCents, lang) },
      { label: s.discount, value: formatUsdCents(report.totalsUsd.discountUsdCents, lang) },
      { label: s.refunds, value: formatUsdCents(report.totalsUsd.refundsUsdCents, lang) },
      { label: s.net, value: formatUsdCents(report.totalsUsd.netUsdCents, lang) },
    ]

    return (
      <div>
        <div className="grid grid-cols-2 gap-3 border-b border-border p-4 md:grid-cols-5">
          {cards.map((card) => (
            <div key={card.label}>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                {card.label}
              </p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-ink">{card.value}</p>
            </div>
          ))}
        </div>

        {report.buckets.length === 0 ? (
          emptyState()
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] text-start text-sm">
              <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                    {s.method}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                    {s.currency}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.gross}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.discount}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.refunds}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.net}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.netUsd}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.count}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {report.buckets.map((bucket) => (
                  <tr key={`${bucket.paymentMethod}-${bucket.paymentCurrency}`}>
                    <td className="px-4 py-2.5 font-medium text-ink">
                      {bucket.paymentMethod === 'cash'
                        ? t.history.methodCash
                        : t.history.methodShamcash}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600">{bucket.paymentCurrency}</td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatMoneyMinor(bucket.grossDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatMoneyMinor(bucket.discountPaymentMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatMoneyMinor(bucket.refundsDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums font-medium text-ink">
                      {formatMoneyMinor(bucket.netDueMinor, bucket.paymentCurrency, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatUsdCents(bucket.netUsdCents, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {bucket.count}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  function renderProfit(report: ProfitReport) {
    const cards: Array<{ label: string; value: string }> = [
      { label: s.netRevenue, value: formatUsdCents(report.netRevenueUsdCents, lang) },
      { label: s.cost, value: formatUsdCents(report.costUsdCents, lang) },
      { label: s.profit, value: formatUsdCents(report.profitUsdCents, lang) },
      {
        label: s.margin,
        value: `${(report.marginBps / 100).toFixed(2)}%`,
      },
    ]

    return (
      <div>
        <div className="grid grid-cols-2 gap-3 border-b border-border p-4 lg:grid-cols-4">
          {cards.map((card) => (
            <div key={card.label}>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                {card.label}
              </p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-ink">{card.value}</p>
            </div>
          ))}
        </div>

        {report.byDay.length === 0 ? (
          emptyState()
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-start text-sm">
              <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                <tr>
                  <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                    {s.day}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.netRevenue}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.cost}
                  </th>
                  <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                    {s.profit}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {report.byDay.map((row) => (
                  <tr key={row.date}>
                    <td className="px-4 py-2.5 tabular-nums text-slate-600">{row.date}</td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatUsdCents(row.netRevenueUsdCents, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                      {formatUsdCents(row.costUsdCents, lang)}
                    </td>
                    <td className="px-4 py-2.5 text-end tabular-nums font-medium text-ink">
                      {formatUsdCents(row.profitUsdCents, lang)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    )
  }

  function renderTop(rows: TopSellerRow[]) {
    if (rows.length === 0) return emptyState()
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-start text-sm">
          <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.product}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.sku}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.qtySold}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.netUsd}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.profit}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.productId}>
                <td className="px-4 py-2.5 font-medium text-ink">
                  {displayName(row, lang, row.sku)}
                </td>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">{row.sku}</td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">{row.qtySold}</td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {formatUsdCents(row.netUsdCents, lang)}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums font-medium text-ink">
                  {formatUsdCents(row.profitUsdCents, lang)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  function renderStock(rows: StockRow[]) {
    if (rows.length === 0) return emptyState()
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[920px] text-start text-sm">
          <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.sku}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.product}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.bin}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.onHand}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.cost}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.price}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.stockValue}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.status}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.productId}>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">{row.sku}</td>
                <td className="px-4 py-2.5 font-medium text-ink">
                  {displayName(row, lang, row.sku)}
                </td>
                <td className="px-4 py-2.5 text-slate-600">{row.binLabel ?? DASH}</td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {row.onHand} {unitLabel(row.unit, t.units)}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {formatUsdCents(row.costUsdCents, lang)}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {formatUsdCents(row.priceUsdCents, lang)}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {formatUsdCents(row.stockValueUsdCents, lang)}
                </td>
                <td className="px-4 py-2.5">
                  <Badge tone={STOCK_BADGE_TONES[row.status]}>
                    {t.stock[STOCK_LABEL_KEYS[row.status]]}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  }

  function renderLowStock(rows: LowStockRow[]) {
    if (rows.length === 0) return emptyState()
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[980px] text-start text-sm">
          <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.sku}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.product}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.bin}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.onHand}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.reorderPoint}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.qtyToReorder}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.status}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => {
              const qtyToReorder = Math.max(0, row.reorderPoint - row.onHand)
              return (
                <tr key={row.productId}>
                  <td className="px-4 py-2.5 tabular-nums text-slate-600">{row.sku}</td>
                  <td className="px-4 py-2.5 font-medium text-ink">
                    {displayName(row, lang, row.sku)}
                  </td>
                  <td className="px-4 py-2.5 text-slate-600">{row.binLabel ?? DASH}</td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {row.onHand} {unitLabel(row.unit, t.units)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {row.reorderPoint}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums font-medium text-ink">
                    {qtyToReorder}
                  </td>
                  <td className="px-4 py-2.5">
                    <Badge tone={STOCK_BADGE_TONES[row.status]}>
                      {t.stock[STOCK_LABEL_KEYS[row.status]]}
                    </Badge>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    )
  }

  function renderRecon(report: ReconciliationReport) {
    const summary: Array<{ label: string; value: string }> = [
      { label: s.shift, value: String(report.shiftId) },
      { label: s.businessDate, value: report.businessDate },
      { label: s.status, value: report.status === 'open' ? s.statusOpen : s.statusClosed },
      { label: s.openedAt, value: formatTimestamp(report.openedAt, lang) },
      { label: s.closedAt, value: report.closedAt ? formatTimestamp(report.closedAt, lang) : DASH },
    ]

    return (
      <div>
        <div className="grid grid-cols-2 gap-3 border-b border-border p-4 md:grid-cols-5">
          {summary.map((item) => (
            <div key={item.label}>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                {item.label}
              </p>
              <p className="mt-1 text-sm font-semibold tabular-nums text-ink">{item.value}</p>
            </div>
          ))}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full min-w-[1040px] text-start text-sm">
            <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                  {s.currency}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.openingFloat}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.expected} · {t.shift.cashLabel}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.counted} · {t.shift.cashLabel}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.variance} · {t.shift.cashLabel}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.expected} · {t.shift.shamcashLabel}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.counted} · {t.shift.shamcashLabel}
                </th>
                <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                  {s.variance} · {t.shift.shamcashLabel}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {report.currencyTotals.map((total) => (
                <tr key={total.currency}>
                  <td className="px-4 py-2.5 font-medium text-ink">{total.currency}</td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {formatMoneyMinor(total.openingFloatMinor, total.currency, lang)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {moneyCell(total.expectedCashMinor, total.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {moneyCell(total.countedCashMinor, total.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums">
                    {varianceCell(total.varianceCashMinor, total.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {moneyCell(total.expectedShamCashMinor, total.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                    {moneyCell(total.countedShamCashMinor, total.currency)}
                  </td>
                  <td className="px-4 py-2.5 text-end tabular-nums">
                    {varianceCell(total.varianceShamCashMinor, total.currency)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  function renderPurchases(rows: PurchaseReportRow[]) {
    if (rows.length === 0) return emptyState()
    return (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-start text-sm">
          <thead className="border-b border-border bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.receivedAt}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.supplier}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.invoiceRef}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.lines}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.qty}
              </th>
              <th scope="col" className="px-4 py-2.5 text-end font-semibold">
                {s.totalCost}
              </th>
              <th scope="col" className="px-4 py-2.5 text-start font-semibold">
                {s.actor}
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="px-4 py-2.5 tabular-nums text-slate-600">
                  {row.receivedAt.slice(0, 10)}
                </td>
                <td className="px-4 py-2.5 font-medium text-ink">{row.supplierName}</td>
                <td className="px-4 py-2.5 text-slate-600">{row.invoiceRef ?? DASH}</td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {row.lineCount}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {row.totalQty}
                </td>
                <td className="px-4 py-2.5 text-end tabular-nums text-slate-600">
                  {formatUsdCents(row.totalCostUsdCents, lang)}
                </td>
                <td className="px-4 py-2.5 text-slate-600">{row.actor ?? DASH}</td>
              </tr>
            ))}
          </tbody>
        </table>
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

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <header>
        <h1 className="text-lg font-semibold text-ink">{s.title}</h1>
      </header>

      <div
        role="tablist"
        aria-label={s.title}
        className="flex flex-wrap gap-1 rounded-xl border border-border bg-card p-1 shadow-sm"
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
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                active
                  ? 'bg-primary text-white shadow-sm'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-ink'
              }`}
            >
              {s[TAB_LABEL_KEYS[id]]}
            </button>
          )
        })}
      </div>

      <section className="rounded-xl border border-border bg-card p-3 shadow-sm">
        <div className="flex flex-wrap items-end gap-3">
          {renderControls()}
          <div className="ms-auto flex items-center gap-2">
            {pdfTab ? (
              <Button
                variant="secondary"
                onClick={() => void handleDownloadPdf()}
                disabled={pdfDisabled}
              >
                {s.downloadPdf}
              </Button>
            ) : null}
            <a href={csvHref} download className={DOWNLOAD_CLASS}>
              {s.downloadCsv}
            </a>
          </div>
        </div>
        {hint ? <p className="mt-2 text-xs text-slate-500">{hint}</p> : null}
        {pdfError ? (
          <p role="alert" className="mt-2 text-xs text-rose-600">
            {pdfError}
          </p>
        ) : null}
      </section>

      {error ? (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          <p className="font-medium">{error}</p>
          {errorCode ? (
            <p className="mt-1 text-xs font-semibold tabular-nums text-rose-500">{errorCode}</p>
          ) : null}
        </div>
      ) : null}

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-sm">
        {loading ? <LoadingBlock label={s.loading} /> : error ? null : renderReport()}
      </section>
    </div>
  )
}
