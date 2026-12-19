/**
 * Reports page (Barhomnz 2.0).
 *
 * Two views:
 * - «نظرة عامة»: Raseed-style overview over `reportsApi.overview(days)` with
 *   display-currency conversion, daily performance chart, top products,
 *   category/payment breakdowns, hourly bars and the period's drawer expenses
 *   (add/void modals respect the open-shift and rate rules).
 * - «تقارير تفصيلية»: the legacy seven read-only report tabs restyled, with
 *   CSV export per tab and PDF summaries for the daily and profit tabs.
 */
import { useEffect, useMemo, useState } from 'react'
import {
  BadgeDollarSign,
  ChartNoAxesColumn,
  Clock,
  Download,
  Percent,
  Plus,
  ReceiptText,
  Trash2,
  TrendingUp,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import type { CurrencyCode } from '../../shared/types'
import {
  exportCsvUrl,
  reportsApi,
  type ExpenseDto,
  type ReportOverviewDto,
} from '../lib/api'
import {
  CURRENCY_META,
  EXPENSE_CATEGORY_LABELS,
  PAYMENT_COLORS,
  SALE_PAYMENT_METHOD_LABELS,
  type Bi,
} from '../lib/constants'
import { useLoad } from '../lib/hooks'
import { cn } from '../lib/cn'
import { convertUsdCentsToCurrencyMinor } from '../lib/rates'
import {
  formatBusinessDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatPercentBp,
  formatQty,
  formatShare,
} from '../lib/format'
import { navigate } from '../lib/router'
import { saveUrl } from '../lib/download'
import { useAppStore } from '../store/useAppStore'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import reportsStrings from '../i18n/v2/reports'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  Segmented,
  Skeleton,
  StatCard,
} from '../components/kit'
import { SalesChart } from '../components/SalesChart'
import { DonutChart } from '../components/DonutChart'
import { AddExpenseModal, VoidExpenseModal } from '../components/reports/ExpenseModals'
import { DetailedReports, type DetailedTab } from '../components/reports/DetailedReports'

type ViewMode = 'overview' | 'detailed'
type RangeDays = 1 | 7 | 30 | 90 | 0

const RANGE_VALUES: readonly RangeDays[] = [1, 7, 30, 90, 0]
const VIEW_CURRENCIES: readonly CurrencyCode[] = ['USD', 'SYP']
const DASH = '—'

function localizedName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: 'ar' | 'en',
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function expenseCategoryLabel(category: string, lang: 'ar' | 'en'): string {
  const pair =
    (EXPENSE_CATEGORY_LABELS as Record<string, Bi | undefined>)[category] ??
    EXPENSE_CATEGORY_LABELS.other
  return tr(pair, lang)
}

function paymentMethodLabel(method: string, lang: 'ar' | 'en'): string {
  const pair = (SALE_PAYMENT_METHOD_LABELS as Record<string, Bi | undefined>)[method]
  return pair ? tr(pair, lang) : method
}

function paymentMethodColor(method: string): string | undefined {
  return (PAYMENT_COLORS as Record<string, string | undefined>)[method]
}

export default function ReportsPage({ params }: { params?: Record<string, string> }) {
  const { lang } = useI18n()
  const strings = tr(reportsStrings, lang)
  const p = strings.page
  const s = strings.overview

  const rates = useAppStore((state) => state.rates)
  const bumpData = useAppStore((state) => state.bumpData)

  // Deep link `#/reports?view=detailed&tab=inventory-statement` (e.g. from
  // the Inventory page shortcut) opens the detailed view on that tab.
  const deepLinkTab: DetailedTab | undefined =
    params?.tab === 'inventory-statement' ? 'inventory-statement' : undefined

  const [view, setView] = useState<ViewMode>(
    params?.view === 'detailed' || deepLinkTab ? 'detailed' : 'overview',
  )
  const [days, setDays] = useState<RangeDays>(7)
  const [viewCurrency, setViewCurrency] = useState<CurrencyCode>('USD')
  const [refreshKey, setRefreshKey] = useState(0)
  const [expenseOpen, setExpenseOpen] = useState(false)
  const [voidTarget, setVoidTarget] = useState<ExpenseDto | null>(null)
  const [exporting, setExporting] = useState(false)

  const { data, loading, error, reload } = useLoad<ReportOverviewDto>(
    () => reportsApi.overview(days),
    [days, refreshKey],
  )

  // Deep link `#/reports?action=expense` opens the add-expense modal and
  // clears the param so a refresh does not reopen it.
  useEffect(() => {
    if (params?.action === 'expense') {
      setView('overview')
      setExpenseOpen(true)
      navigate('reports')
    }
  }, [params?.action])

  // Keep view/tab in sync when the deep link arrives while already mounted.
  useEffect(() => {
    if (params?.view === 'detailed' || deepLinkTab) setView('detailed')
  }, [params?.view, deepLinkTab])

  const viewRate = viewCurrency === 'SYP' ? (rates?.SYP ?? null) : null
  const rateAvailable =
    viewCurrency === 'USD' || (viewRate !== null && viewRate.unitsPerUsd.trim() !== '')
  const displayCurrency: CurrencyCode = rateAvailable ? viewCurrency : 'USD'

  // Display-only conversion from the USD base into the selected view currency.
  const conv = (usdCents: number): number => {
    if (displayCurrency === 'USD') return usdCents
    try {
      return convertUsdCentsToCurrencyMinor(
        usdCents,
        displayCurrency,
        viewRate?.unitsPerUsd ?? null,
      )
    } catch {
      return 0
    }
  }
  const fm = (usdCents: number): string => formatMoney(conv(usdCents), displayCurrency, lang)

  function rangeLabel(value: RangeDays): string {
    switch (value) {
      case 1:
        return s.rangeToday
      case 7:
        return s.range7
      case 30:
        return s.range30
      case 90:
        return s.range90
      case 0:
        return s.rangeAll
    }
  }

  const paymentSlices = useMemo(() => {
    if (!data) return []
    return data.paymentBreakdown
      .filter((entry) => entry.amount > 0)
      .map((entry) => ({
        label: paymentMethodLabel(entry.method, lang),
        value: entry.amount,
        color: paymentMethodColor(entry.method),
      }))
  }, [data, lang])

  const paymentTotal = useMemo(
    () =>
      (data?.paymentBreakdown ?? []).reduce(
        (sum, entry) => sum + Math.max(0, entry.amount),
        0,
      ),
    [data],
  )

  const hourly = useMemo(() => {
    const byHour = new Map<number, { hour: number; orders: number; revenue: number }>()
    for (const entry of data?.hourly ?? []) {
      const hour = Math.trunc(entry.hour)
      if (hour < 0 || hour > 23) continue
      const prev = byHour.get(hour)
      byHour.set(hour, {
        hour,
        orders: (prev?.orders ?? 0) + entry.orders,
        revenue: (prev?.revenue ?? 0) + entry.revenue,
      })
    }
    return Array.from({ length: 24 }, (_, hour) => byHour.get(hour) ?? { hour, orders: 0, revenue: 0 })
  }, [data])

  const maxHour = useMemo(
    () => Math.max(1, ...hourly.map((entry) => Math.max(0, entry.revenue))),
    [hourly],
  )

  const peakHour = useMemo(() => {
    let best: { hour: number; orders: number; revenue: number } | null = null
    for (const entry of hourly) {
      if (entry.orders <= 0) continue
      if (
        !best ||
        entry.orders > best.orders ||
        (entry.orders === best.orders && entry.revenue > best.revenue)
      ) {
        best = entry
      }
    }
    return best
  }, [hourly])

  const maxTop = useMemo(
    () => Math.max(1, ...(data?.topProducts ?? []).map((product) => product.revenue)),
    [data],
  )

  const activeExpenses = useMemo(
    () => (data?.expenses ?? []).filter((expense) => expense.voidedAt === null),
    [data],
  )

  const expensesTotalUsd = useMemo(
    () => activeExpenses.reduce((sum, expense) => sum + expense.amountUsdCents, 0),
    [activeExpenses],
  )

  const retryOverview = () => setRefreshKey((key) => key + 1)

  async function handleExportSales() {
    if (exporting) return
    setExporting(true)
    try {
      const saved = await saveUrl(
        exportCsvUrl('sales'),
        `sales-${new Date().toISOString().slice(0, 10)}.csv`,
      )
      if (saved) toast.success(p.exportSalesSuccess)
    } catch (err) {
      toast.error(p.exportFailed, {
        description: err instanceof Error && err.message ? err.message : undefined,
      })
    } finally {
      setExporting(false)
    }
  }

  const handleExpenseSaved = async () => {
    await reload()
    bumpData()
  }

  const handleExpenseVoided = async () => {
    await reload()
    bumpData()
  }

  const currencyControl = (
    <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-1.5 shadow-soft">
      <span className="ps-2 text-[11px] font-medium text-muted">{p.currencyViewLabel}</span>
      <Segmented
        size="sm"
        value={viewCurrency}
        onChange={(next) => setViewCurrency(next)}
        options={VIEW_CURRENCIES.map((code) => ({
          value: code,
          label: <span dir="ltr">{code}</span>,
          title: tr(CURRENCY_META[code].name, lang),
        }))}
      />
    </div>
  )

  function renderOverview() {
    if (loading && !data) {
      return (
        <div>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <Skeleton className="h-9 w-72 rounded-xl" />
            <Skeleton className="h-5 w-40" />
          </div>
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
            {[0, 1, 2, 3].map((index) => (
              <Skeleton key={index} className="h-32 rounded-[20px]" />
            ))}
          </div>
          <Skeleton className="mt-4 h-20 rounded-[20px]" />
          <Skeleton className="mt-4 h-80 rounded-[20px]" />
          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Skeleton className="h-72 rounded-[20px]" />
            <Skeleton className="h-72 rounded-[20px]" />
            <Skeleton className="h-72 rounded-[20px]" />
          </div>
        </div>
      )
    }

    if (error && !data) {
      return (
        <Card>
          <EmptyState
            icon={<TriangleAlert className="size-6" />}
            title={s.loadErrorTitle}
            description={error}
            action={
              <Button variant="secondary" onClick={retryOverview} loading={loading}>
                {s.retry}
              </Button>
            }
          />
        </Card>
      )
    }

    if (!data) return null

    const summary = data.summary
    const breakdown = [
      { label: s.breakdownGross, value: fm(summary.grossSales), tone: '' },
      {
        label: s.breakdownRefunds,
        value: formatMoney(-conv(summary.refunds), displayCurrency, lang),
        tone: 'text-danger',
      },
      { label: s.breakdownCogs, value: fm(summary.cogs), tone: '' },
      { label: s.breakdownTax, value: fm(summary.tax), tone: '' },
      { label: s.breakdownDiscounts, value: fm(summary.discounts), tone: '' },
      {
        label: s.breakdownExpenses,
        value: formatMoney(-conv(summary.expenses), displayCurrency, lang),
        tone: 'text-danger',
      },
    ]

    return (
      <div>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <Segmented
            value={days}
            onChange={(next) => setDays(next)}
            options={RANGE_VALUES.map((value) => ({ value, label: rangeLabel(value) }))}
          />
          <span className="text-[11.5px] text-muted">
            {loading
              ? s.updating
              : fill(s.periodCaption, {
                  period: rangeLabel(days),
                  days: formatNumber(data.salesSeries.length, 0, 0, lang),
                })}
          </span>
        </div>

        {!rateAvailable ? (
          <p
            role="status"
            className="mb-4 rounded-2xl border border-warning/30 bg-warning-soft px-4 py-2.5 text-[12px] text-warning"
          >
            {fill(s.rateMissing, { currency: viewCurrency })}
          </p>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/30 bg-danger-soft px-4 py-3 text-[12.5px] leading-5 text-danger"
          >
            <p className="flex items-center gap-2">
              <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
              {error}
            </p>
            <Button size="sm" variant="secondary" onClick={retryOverview} loading={loading}>
              {s.retry}
            </Button>
          </div>
        ) : null}

        <div className={loading ? 'opacity-70 transition-opacity' : 'transition-opacity'}>
          <div className="stagger-children grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
            <StatCard
              label={s.statNetRevenue}
              value={fm(summary.revenue)}
              icon={<BadgeDollarSign className="size-5" />}
              tone="brand"
              hint={s.statNetRevenueHint}
            />
            <StatCard
              label={s.statNetProfit}
              value={fm(summary.profit)}
              icon={<TrendingUp className="size-5" />}
              tone="success"
              hint={s.statNetProfitHint}
            />
            <StatCard
              label={s.statMargin}
              value={formatPercentBp(summary.marginBp, 1, lang)}
              icon={<Percent className="size-5" />}
              tone="accent"
              hint={s.statMarginHint}
            />
            <StatCard
              label={s.statAvgOrder}
              value={fm(summary.avgOrder)}
              icon={<ChartNoAxesColumn className="size-5" />}
              tone="info"
              hint={fill(s.statAvgOrderHint, {
                orders: formatNumber(summary.orders, 0, 0, lang),
              })}
            />
          </div>

          <Card className="mt-4 p-4 sm:p-5">
            <div className="grid grid-cols-2 gap-x-4 gap-y-4 sm:grid-cols-3 xl:grid-cols-6">
              {breakdown.map((item) => (
                <div key={item.label} className="min-w-0">
                  <p className="text-[11px] text-muted">{item.label}</p>
                  <p
                    className={cn(
                      'num mt-0.5 truncate font-display text-[15px] font-semibold text-ink',
                      item.tone,
                    )}
                  >
                    {item.value}
                  </p>
                </div>
              ))}
            </div>
          </Card>

          <Card className="mt-4 p-5">
            <CardHeader
              title={s.chartTitle}
              subtitle={fill(s.chartSubtitle, { range: rangeLabel(days) })}
              icon={<ChartNoAxesColumn className="size-5" />}
            />
            <div className="mt-3">
              <SalesChart
                data={data.salesSeries}
                currency={displayCurrency}
                rate={displayCurrency === 'USD' ? null : viewRate}
                height={270}
                lang={lang}
              />
            </div>
          </Card>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <Card className="p-5">
              <CardHeader
                title={s.topTitle}
                subtitle={s.topSubtitle}
                icon={<TrendingUp className="size-5" />}
              />
              <div className="mt-4 space-y-3.5">
                {data.topProducts.length === 0 ? (
                  <EmptyState compact icon={<TrendingUp className="size-5" />} title={s.topEmpty} />
                ) : (
                  data.topProducts.map((product, index) => {
                    const name = localizedName(product, lang, product.sku || DASH)
                    return (
                      <div
                        key={`${product.productId ?? 'x'}-${product.sku || name}-${index}`}
                        className="flex items-start gap-2.5"
                      >
                        <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-[10.5px] font-semibold text-muted">
                          {index + 1}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-baseline justify-between gap-2">
                            <p className="truncate text-[12.5px] font-medium text-ink">{name}</p>
                            <span className="num shrink-0 text-[12px] font-semibold text-ink">
                              {fm(product.revenue)}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-2">
                            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
                              <div
                                className="h-full rounded-full bg-brand transition-[width] duration-500"
                                style={{
                                  width: `${Math.min(
                                    100,
                                    Math.max(4, (product.revenue / maxTop) * 100),
                                  )}%`,
                                }}
                              />
                            </div>
                            <span className="num shrink-0 text-[10.5px] text-muted">
                              {fill(s.qtyLabel, { qty: formatQty(product.qty, lang) })}
                            </span>
                          </div>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </Card>

            <Card className="p-5">
              <CardHeader
                title={s.categoryTitle}
                subtitle={s.categorySubtitle}
                icon={<Wallet className="size-5" />}
              />
              <div className="mt-4 space-y-3.5">
                {data.categoryBreakdown.length === 0 ? (
                  <EmptyState compact icon={<Wallet className="size-5" />} title={s.categoryEmpty} />
                ) : (
                  data.categoryBreakdown.map((category, index) => {
                    const name = localizedName(category, lang, category.nameEn || DASH)
                    return (
                      <div key={`${category.categoryId ?? 'none'}-${name}-${index}`}>
                        <div className="flex items-center justify-between gap-2 text-[12px]">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className="size-2.5 shrink-0 rounded-full"
                              style={{ backgroundColor: category.color }}
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium text-ink">{name}</span>
                          </span>
                          <span className="num shrink-0 text-muted">
                            {formatShare(category.share, lang)} · {fm(category.revenue)}
                          </span>
                        </div>
                        <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-surface-2">
                          <div
                            className="h-full rounded-full transition-[width] duration-500"
                            style={{
                              width: `${Math.min(100, Math.max(3, category.share * 100))}%`,
                              backgroundColor: category.color,
                            }}
                          />
                        </div>
                      </div>
                    )
                  })
                )}
              </div>
            </Card>

            <Card className="p-5">
              <CardHeader
                title={s.paymentsTitle}
                subtitle={s.paymentsSubtitle}
                icon={<Wallet className="size-5" />}
              />
              <div className="mt-4">
                {paymentSlices.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<Wallet className="size-5" />}
                    title={s.paymentsEmpty}
                  />
                ) : (
                  <DonutChart
                    slices={paymentSlices}
                    formatValue={fm}
                    centerLabel={s.paymentsCenter}
                    centerValue={fm(paymentTotal)}
                    size={144}
                    lang={lang}
                  />
                )}
              </div>
            </Card>
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-2">
            <Card className="p-5">
              <CardHeader
                title={s.hoursTitle}
                subtitle={
                  peakHour
                    ? fill(s.peakSubtitle, {
                        hour: `${String(peakHour.hour).padStart(2, '0')}:00`,
                        orders: formatNumber(peakHour.orders, 0, 0, lang),
                      })
                    : s.hoursSubtitle
                }
                icon={<Clock className="size-5" />}
              />
              <div
                className="mt-5 flex h-[150px] items-end gap-[3px]"
                role="group"
                aria-label={s.hoursTitle}
              >
                {hourly.map((entry) => {
                  const pct =
                    entry.revenue > 0
                      ? Math.max(4, Math.min(100, (entry.revenue / maxHour) * 100))
                      : 2
                  const tooltip = fill(s.hoursTooltip, {
                    hour: `${String(entry.hour).padStart(2, '0')}:00`,
                    orders: formatNumber(entry.orders, 0, 0, lang),
                    revenue: fm(entry.revenue),
                  })
                  return (
                    <div
                      key={entry.hour}
                      title={tooltip}
                      className="group flex h-full flex-1 flex-col items-center justify-end"
                    >
                      <div
                        className={`w-full max-w-[16px] rounded-t-[5px] transition-colors ${
                          entry.revenue > 0
                            ? 'bg-brand/75 group-hover:bg-brand'
                            : 'bg-surface-2'
                        }`}
                        style={{ height: `${pct}%` }}
                      />
                    </div>
                  )
                })}
              </div>
              <div
                className="num mt-1.5 flex justify-between text-[10px] text-muted"
                aria-hidden="true"
              >
                <span>00</span>
                <span>06</span>
                <span>12</span>
                <span>18</span>
                <span>23</span>
              </div>
              <p className="mt-3 text-[11.5px] text-muted">{s.hoursHint}</p>
            </Card>

            <Card className="flex flex-col p-5">
              <CardHeader
                title={s.expensesTitle}
                subtitle={fill(s.expensesSubtitle, {
                  count: formatNumber(activeExpenses.length, 0, 0, lang),
                })}
                icon={<ReceiptText className="size-5" />}
                action={
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Plus className="size-4" />}
                    onClick={() => setExpenseOpen(true)}
                  >
                    {s.addExpense}
                  </Button>
                }
              />
              <div className="thin-scroll mt-3 max-h-[300px] min-h-0 flex-1 space-y-1 overflow-y-auto pe-1">
                {activeExpenses.length === 0 ? (
                  <EmptyState
                    compact
                    icon={<ReceiptText className="size-5" />}
                    title={s.expensesEmpty}
                    description={s.expensesEmptyDesc}
                  />
                ) : (
                  activeExpenses.map((expense) => {
                    const categoryLabel = expenseCategoryLabel(expense.category, lang)
                    const title = expense.note ?? categoryLabel
                    const when =
                      formatDateTime(expense.createdAt, lang) ||
                      formatBusinessDate(expense.businessDate, lang)
                    return (
                      <div
                        key={expense.id}
                        className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-surface-2"
                      >
                        <span
                          className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent"
                          aria-hidden="true"
                        >
                          <ReceiptText className="size-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="truncate text-[12.5px] font-medium text-ink">{title}</p>
                            <Badge tone="neutral">{categoryLabel}</Badge>
                          </div>
                          <p className="mt-0.5 text-[10.5px] text-muted">{when}</p>
                        </div>
                        <span className="num shrink-0 text-[12.5px] font-semibold text-ink">
                          {fm(expense.amountUsdCents)}
                        </span>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={fill(s.voidAria, { label: title })}
                          title={s.voidButton}
                          className="shrink-0 text-muted hover:bg-danger-soft hover:text-danger"
                          onClick={() => setVoidTarget(expense)}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                    )
                  })
                )}
              </div>
              {activeExpenses.length > 0 ? (
                <div className="mt-3 flex items-center justify-between border-t border-line pt-3 text-[12.5px]">
                  <span className="text-muted">{s.expensesTotal}</span>
                  <span className="num font-display font-semibold text-ink">
                    {formatMoney(expensesTotalUsd, 'USD', lang)}
                  </span>
                </div>
              ) : null}
            </Card>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2/60 px-4 py-3 text-[11px] text-muted">
            <span>{s.footerNote}</span>
            <span className="num">
              {fill(s.footerPeriod, {
                from: formatBusinessDate(data.from, lang),
                to: formatBusinessDate(data.to, lang),
              })}
            </span>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="thin-scroll view-enter h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={p.title}
          description={p.description}
          actions={
            view === 'overview' ? (
              <>
                {currencyControl}
                <Button
                  variant="secondary"
                  icon={<Download className="size-4" />}
                  loading={exporting}
                  onClick={() => void handleExportSales()}
                >
                  {p.exportSales}
                </Button>
              </>
            ) : undefined
          }
        />

        <div role="group" aria-label={p.viewLabel} className="mb-4">
          <Segmented
            value={view}
            onChange={(next) => setView(next)}
            options={[
              {
                value: 'overview',
                label: p.viewOverview,
                icon: <ChartNoAxesColumn className="size-4" />,
              },
              {
                value: 'detailed',
                label: p.viewDetailed,
                icon: <ReceiptText className="size-4" />,
              },
            ]}
          />
        </div>

        {view === 'overview' ? renderOverview() : <DetailedReports initialTab={deepLinkTab} />}
      </div>

      <AddExpenseModal
        open={expenseOpen}
        onClose={() => setExpenseOpen(false)}
        onSaved={handleExpenseSaved}
      />
      <VoidExpenseModal
        expense={voidTarget}
        onClose={() => setVoidTarget(null)}
        onVoided={handleExpenseVoided}
      />
    </div>
  )
}
