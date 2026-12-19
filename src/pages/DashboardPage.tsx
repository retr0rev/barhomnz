import {
  BadgeDollarSign,
  ChartNoAxesColumn,
  ChevronLeft,
  ChevronRight,
  Clock,
  Package,
  ReceiptText,
  ShoppingCart,
  Star,
  TrendingUp,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import type { CurrencyCode } from '../../shared/types'
import { fetchCurrentShift, reportsApi, type CurrentShiftResponse } from '../lib/api'
import { useLoad } from '../lib/hooks'
import { useAppStore } from '../store/useAppStore'
import { convertUsdCentsToCurrencyMinor } from '../lib/rates'
import { summarizeDrawerCash } from '../lib/drawer'
import { canAccessRoute } from '../lib/permissions'
import {
  CURRENCIES,
  CURRENCY_META,
  PAYMENT_COLORS,
  SALE_PAYMENT_METHOD_LABELS,
  SALE_STATE_LABELS,
  SALE_STATE_TONES,
} from '../lib/constants'
import {
  formatDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatProductCount,
  formatQty,
  formatRelativeTime,
  formatShare,
} from '../lib/format'
import { cn } from '../lib/cn'
import { navigate } from '../lib/router'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { fill, tr } from '../i18n/v2/tr'
import dashboardStrings from '../i18n/v2/dashboard'
import { PageHeader } from '../components/kit/PageHeader'
import { Button } from '../components/kit/Button'
import { Card, CardHeader } from '../components/kit/Card'
import { Badge } from '../components/kit/Badge'
import { StatCard } from '../components/kit/StatCard'
import { PageSkeleton, Skeleton } from '../components/kit/Skeleton'
import { EmptyState } from '../components/kit/EmptyState'
import { Segmented } from '../components/kit/Segmented'
import { SalesChart } from '../components/SalesChart'
import { DonutChart } from '../components/DonutChart'

const strings = dashboardStrings

function localizedProductName(
  lang: Lang,
  nameAr: string | null | undefined,
  nameEn: string | null | undefined,
  fallback: string,
): string {
  const ar = nameAr?.trim() ?? ''
  const en = nameEn?.trim() ?? ''
  return lang === 'ar' ? ar || en || fallback : en || ar || fallback
}

function paymentMethodLabel(method: string, lang: Lang): string {
  if (method in SALE_PAYMENT_METHOD_LABELS) {
    const labels = SALE_PAYMENT_METHOD_LABELS[method as keyof typeof SALE_PAYMENT_METHOD_LABELS]
    return labels[lang]
  }
  return method
}

function paymentMethodColor(method: string): string | undefined {
  if (method in PAYMENT_COLORS) {
    return PAYMENT_COLORS[method as keyof typeof PAYMENT_COLORS]
  }
  return undefined
}

function greetingKey(): 'morning' | 'afternoon' | 'evening' {
  const hour = new Date().getHours()
  if (hour < 12) return 'morning'
  if (hour < 17) return 'afternoon'
  return 'evening'
}

export default function DashboardPage() {
  const { lang } = useI18n()
  const s = tr(strings, lang)
  const settings = useAppStore((state) => state.settings)
  const settingsRaw = useAppStore((state) => state.settingsRaw)
  const rates = useAppStore((state) => state.rates)
  const dataVersion = useAppStore((state) => state.dataVersion)
  const sessionUser = useAppStore((state) => state.sessionUser)
  const canViewShift = sessionUser ? canAccessRoute(sessionUser, 'shifts') : true
  const { data, loading, error, reload } = useLoad(() => reportsApi.dashboard(), [dataVersion])
  const shiftLoad = useLoad<CurrentShiftResponse | null>(
    () => (canViewShift ? fetchCurrentShift().catch(() => null) : Promise.resolve(null)),
    [dataVersion, canViewShift],
  )
  const shiftResponse = shiftLoad.data
  const openShift = shiftResponse?.open ?? null
  const drawer = summarizeDrawerCash(shiftResponse, rates)
  const [viewCurrency, setViewCurrency] = useState<CurrencyCode>('USD')

  const requestedRate = viewCurrency !== 'USD' ? (rates?.SYP ?? null) : null
  const missingRate = viewCurrency !== 'USD' && requestedRate === null
  const activeCurrency: CurrencyCode = missingRate ? 'USD' : viewCurrency
  const activeRate = missingRate ? null : requestedRate

  const conv = (usdCents: number): number => {
    const safe = Number.isFinite(usdCents) ? Math.trunc(usdCents) : 0
    if (activeCurrency === 'USD' || activeRate === null) return safe
    try {
      return convertUsdCentsToCurrencyMinor(safe, activeCurrency, activeRate.unitsPerUsd)
    } catch {
      return 0
    }
  }

  const fm = (usdCents: number): string => formatMoney(conv(usdCents), activeCurrency, lang)
  const fmtMoneyMinor = (minor: number): string => formatMoney(minor, activeCurrency, lang)
  const fmtCount = (value: number): string => formatNumber(value, 0, 0, lang)

  const paymentSlices = useMemo(
    () =>
      (data?.paymentBreakdown ?? [])
        .filter((slice) => slice.amount > 0)
        .map((slice) => ({
          label: paymentMethodLabel(slice.method, lang),
          value: slice.amount,
          color: paymentMethodColor(slice.method),
        })),
    [data, lang],
  )

  const currencyControl = (
    <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface p-1.5 shadow-sm">
      <span className="ps-2 text-[11px] font-medium text-muted">{s.viewCurrencyLabel}</span>
      <Segmented
        size="sm"
        value={viewCurrency}
        onChange={(value) => setViewCurrency(value)}
        options={CURRENCIES.map((code) => ({
          value: code,
          label: <span dir="ltr">{code}</span>,
          title: CURRENCY_META[code].name[lang],
        }))}
      />
    </div>
  )

  if (loading && !data) {
    return (
      <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
        <div className="mx-auto w-full max-w-[1500px]">
          <PageHeader title={s.title} description={s.subtitle} actions={currencyControl} />
          <PageSkeleton />
        </div>
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
        <div className="mx-auto w-full max-w-[1500px]">
          <PageHeader title={s.title} description={s.subtitle} />
          <Card>
            <EmptyState
              icon={<TriangleAlert className="size-6" />}
              title={s.loadError}
              description={error}
              action={
                <Button variant="secondary" onClick={() => void reload()}>
                  {s.retry}
                </Button>
              }
            />
          </Card>
        </div>
      </div>
    )
  }

  if (!data) return null

  const today = data.today
  const lowStock = data.lowStock
  const cashier = settingsRaw?.['cashier_name']?.trim() || s.defaultCashier
  const greeting = s.greetings[greetingKey()]
  const description = fill(s.headerDescription, { greeting, name: cashier })
  const ForwardIcon = lang === 'ar' ? ChevronLeft : ChevronRight
  const lowStockThreshold = settings?.lowStockThreshold ?? 0
  const maxTopRevenue = Math.max(...data.topProducts.map((product) => product.revenue), 1)
  const fallbackName = s.topProducts.unnamed

  return (
    <div className="thin-scroll h-full overflow-y-auto p-5 sm:p-6">
      <div className="mx-auto w-full max-w-[1500px]">
        <PageHeader
          title={s.title}
          description={description}
          actions={
            <>
              {currencyControl}
              <Button icon={<ShoppingCart className="size-4" />} onClick={() => navigate('pos')}>
                {s.startSelling}
              </Button>
            </>
          }
        />

        {error ? (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-danger/25 bg-danger-soft px-4 py-2.5 text-[12px] text-danger"
          >
            <span className="min-w-0 break-words">
              {s.refreshError} {error}
            </span>
            <Button variant="secondary" size="sm" loading={loading} onClick={() => void reload()}>
              {s.retry}
            </Button>
          </div>
        ) : null}

        {missingRate ? (
          <div
            role="status"
            className="mb-4 rounded-2xl border border-warning/25 bg-warning-soft px-4 py-2.5 text-[12px] text-warning"
          >
            {fill(s.missingRate, { currency: viewCurrency })}
          </div>
        ) : null}

        <section
          aria-label={s.hero.todaySales}
          className="hero-pattern animate-fade-in relative overflow-hidden rounded-[24px] p-5 text-white shadow-lift sm:p-6"
        >
          <div className="relative z-10 flex flex-wrap items-center justify-between gap-5">
            <div className="min-w-0">
              <p className="flex items-center gap-2 text-[11.5px] text-white/65">
                <Clock className="size-3.5" />
                {s.hero.todaySales} · {formatDate(Date.now(), 'long', lang)}
              </p>
              <p className="num mt-1.5 font-display text-[34px] font-semibold leading-[1.25] sm:text-[40px]">
                {fm(today.revenue)}
              </p>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-white/75">
                <span>{s.hero.netAfterRefunds}</span>
                <span className="opacity-40" aria-hidden="true">
                  •
                </span>
                <span>
                  <b className="num text-white">{fmtCount(today.orders)}</b> {s.hero.ordersUnit}
                </span>
                <span className="opacity-40" aria-hidden="true">
                  •
                </span>
                <span>
                  {s.hero.avgOrder} <b className="num text-white">{fm(today.avgOrder)}</b>
                </span>
                {today.itemsSold > 0 ? (
                  <>
                    <span className="opacity-40" aria-hidden="true">
                      •
                    </span>
                    <span>
                      <b className="num text-white">{formatQty(today.itemsSold, lang)}</b>{' '}
                      {s.hero.itemsSoldUnit}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => navigate('pos')}
                className="border-0 bg-[#eef3f9] text-[#001b2e] shadow-md hover:bg-white dark:bg-[#eef3f9] dark:text-[#001b2e]"
                icon={<ShoppingCart className="size-4" />}
              >
                {s.openPos}
              </Button>
              <Button
                variant="ghost"
                className="text-white/85 hover:bg-white/10 hover:text-white"
                icon={<ReceiptText className="size-4" />}
                onClick={() => navigate('sales')}
              >
                {s.viewSales}
              </Button>
            </div>
          </div>
          <div
            className="pointer-events-none absolute -left-16 -top-24 size-72 rounded-full border border-white/10"
            aria-hidden="true"
          />
          <div
            className="pointer-events-none absolute -left-4 -top-10 size-44 rounded-full border border-white/10"
            aria-hidden="true"
          />
        </section>

        <div className="stagger-children mt-4 grid grid-cols-2 gap-3 xl:grid-cols-4 xl:gap-4">
          <StatCard
            label={s.stats.revenue}
            countValue={conv(today.revenue)}
            formatCount={fmtMoneyMinor}
            icon={<BadgeDollarSign className="size-5" />}
            tone="brand"
            hint={s.stats.revenueHint}
          />
          <StatCard
            label={s.stats.profit}
            countValue={conv(today.profit)}
            formatCount={fmtMoneyMinor}
            icon={<TrendingUp className="size-5" />}
            tone="success"
            hint={s.stats.profitHint}
          />
          <StatCard
            label={s.stats.orders}
            countValue={today.orders}
            formatCount={fmtCount}
            icon={<ReceiptText className="size-5" />}
            tone="info"
            hint={
              today.refunds > 0
                ? fill(s.stats.refundsHint, { amount: fm(today.refunds) })
                : s.stats.noRefunds
            }
          />
          <StatCard
            label={s.stats.avgOrder}
            countValue={conv(today.avgOrder)}
            formatCount={fmtMoneyMinor}
            icon={<ChartNoAxesColumn className="size-5" />}
            tone="accent"
            hint={fill(s.stats.marginHint, {
              percent: formatShare(today.marginBp / 10000, lang),
            })}
          />
        </div>

        {canViewShift ? (
          <Card className="mt-4 border-brand/25 p-5">
            <CardHeader
              title={s.drawer.title}
              subtitle={openShift ? s.drawer.subtitleOpen : s.drawer.subtitleClosed}
              icon={<Wallet className="size-5" />}
              action={
                openShift ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconEnd={<ForwardIcon className="size-3.5" />}
                    onClick={() => navigate('shifts')}
                  >
                    {s.drawer.openShifts}
                  </Button>
                ) : undefined
              }
            />
            {shiftLoad.loading && shiftLoad.data === null ? (
              <div className="mt-4 grid gap-3 sm:grid-cols-3">
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
                <Skeleton className="h-24 rounded-2xl" />
              </div>
            ) : openShift ? (
              <div className="mt-4 space-y-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-muted">
                  <Badge tone="success" dot>
                    {s.drawer.openBadge}
                  </Badge>
                  <span>
                    {fill(s.drawer.startedBy, {
                      time: formatDateTime(openShift.openedAt, lang),
                      by: openShift.openedBy || s.drawer.unknownUser,
                    })}
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  {drawer.rows.map((row) => {
                    const meta = CURRENCY_META[row.currency]
                    return (
                      <div
                        key={row.currency}
                        className="rounded-2xl border border-line bg-surface-2/50 p-4"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            className="size-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: meta.color }}
                            aria-hidden="true"
                          />
                          <p className="truncate text-[12px] font-medium text-muted">
                            {tr(meta.name, lang)}{' '}
                            <span className="num" dir="ltr">
                              {row.currency}
                            </span>
                          </p>
                        </div>
                        <p className="num mt-2 font-display text-[20px] font-semibold text-ink">
                          {formatMoney(row.expectedCashMinor, row.currency, lang)}
                        </p>
                      </div>
                    )
                  })}
                  <div className="rounded-2xl border border-brand/20 bg-brand-soft/60 p-4">
                    <p className="text-[12px] font-medium text-brand">{s.drawer.totalApprox}</p>
                    {drawer.totalUsdCents !== null ? (
                      <p className="num mt-2 font-display text-[20px] font-semibold text-ink">
                        {drawer.sypCashMinor !== 0 ? '≈ ' : ''}
                        {formatMoney(drawer.totalUsdCents, 'USD', lang)}
                      </p>
                    ) : (
                      <p className="mt-2 text-[11.5px] leading-5 text-warning">
                        {s.drawer.missingRate}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <EmptyState
                compact
                icon={<Wallet className="size-5" />}
                title={s.drawer.noOpenTitle}
                description={s.drawer.noOpenDescription}
                action={
                  <Button
                    size="sm"
                    icon={<Wallet className="size-4" />}
                    onClick={() => navigate('shifts')}
                  >
                    {s.drawer.openDrawer}
                  </Button>
                }
              />
            )}
          </Card>
        ) : null}

        <div className="stagger-children mt-4 grid gap-4 xl:grid-cols-3">
          <Card className="p-5 xl:col-span-2">
            <CardHeader
              title={s.chart.title}
              subtitle={s.chart.subtitle}
              icon={<ChartNoAxesColumn className="size-5" />}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  iconEnd={<ForwardIcon className="size-3.5" />}
                  onClick={() => navigate('reports')}
                >
                  {s.chart.reports}
                </Button>
              }
            />
            <div className="mt-3">
              <SalesChart
                data={data.salesSeries}
                currency={activeCurrency}
                rate={activeRate}
                lang={lang}
                height={252}
                labels={{
                  sales: s.chart.sales,
                  profit: s.chart.profit,
                  orders: s.chart.orders,
                  empty: s.chart.empty,
                  ariaLabel: s.chart.ariaLabel,
                }}
              />
            </div>
          </Card>

          <Card className="flex flex-col p-5">
            <CardHeader
              title={s.payments.title}
              subtitle={s.payments.subtitle}
              icon={<Wallet className="size-5" />}
            />
            <div className="mt-4 flex-1">
              {paymentSlices.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Wallet className="size-5" />}
                  title={s.payments.emptyTitle}
                  description={s.payments.emptyDescription}
                />
              ) : (
                <DonutChart
                  slices={paymentSlices}
                  formatValue={fm}
                  centerLabel={s.payments.centerLabel}
                  centerValue={fm(today.revenue)}
                  size={150}
                  lang={lang}
                />
              )}
            </div>
          </Card>
        </div>

        <div className="stagger-children mt-4 grid gap-4 xl:grid-cols-3">
          <Card className="p-5">
            <CardHeader
              title={s.topProducts.title}
              subtitle={s.topProducts.subtitle}
              icon={<Star className="size-5" />}
            />
            <div className="mt-4 space-y-3.5">
              {data.topProducts.length === 0 ? (
                <EmptyState compact icon={<Star className="size-5" />} title={s.topProducts.empty} />
              ) : (
                data.topProducts.map((product, index) => (
                  <div key={`${product.productId ?? 'x'}-${product.sku}-${index}`}>
                    <div className="flex items-center gap-2.5">
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-[11px] font-semibold text-muted">
                        {index + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <p className="truncate text-[12.5px] font-medium text-ink">
                            {localizedProductName(
                              lang,
                              product.nameAr,
                              product.nameEn,
                              product.sku || fallbackName,
                            )}
                          </p>
                          <span className="num shrink-0 text-[12px] font-semibold text-ink">
                            {fm(product.revenue)}
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-2">
                          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
                            <div
                              className="h-full rounded-full bg-brand"
                              style={{
                                width: `${Math.max(
                                  4,
                                  Math.min(100, (product.revenue / maxTopRevenue) * 100),
                                )}%`,
                              }}
                            />
                          </div>
                          <span className="num shrink-0 text-[10.5px] text-muted">
                            {fill(s.topProducts.qty, {
                              qty: formatQty(product.qty, lang),
                            })}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </Card>

          <Card className="p-5">
            <CardHeader
              title={s.lowStock.title}
              subtitle={s.lowStock.subtitle}
              icon={<Package className="size-5" />}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  iconEnd={<ForwardIcon className="size-3.5" />}
                  onClick={() => navigate('inventory', { filter: 'low' })}
                >
                  {s.lowStock.all}
                </Button>
              }
            />
            <div className="mt-3 flex flex-wrap gap-2">
              <Badge tone="warning">
                {fill(s.lowStock.low, { count: fmtCount(data.lowStockCount) })}
              </Badge>
              <Badge tone="danger">
                {fill(s.lowStock.out, { count: fmtCount(data.outOfStockCount) })}
              </Badge>
            </div>
            <div className="mt-3 space-y-2">
              {lowStock.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Package className="size-5" />}
                  title={s.lowStock.healthyTitle}
                  description={s.lowStock.healthyDescription}
                />
              ) : (
                lowStock.slice(0, 5).map((product) => {
                  const threshold = product.lowStockThreshold ?? lowStockThreshold
                  const out = product.onHand <= 0
                  const pct = Math.max(
                    4,
                    Math.min(100, (product.onHand / Math.max(threshold, 1)) * 100),
                  )
                  return (
                    <button
                      key={product.id}
                      type="button"
                      onClick={() => navigate('inventory', { productId: String(product.id) })}
                      className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start transition hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span
                        className={cn(
                          'flex size-9 shrink-0 items-center justify-center rounded-xl',
                          out ? 'bg-danger-soft text-danger' : 'bg-warning-soft text-warning',
                        )}
                      >
                        <TriangleAlert className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] font-medium text-ink">
                          {localizedProductName(
                            lang,
                            product.nameAr,
                            product.nameEn,
                            product.sku || fallbackName,
                          )}
                        </span>
                        <span className="mt-1 flex items-center gap-2">
                          <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
                            <span
                              className={cn(
                                'block h-full rounded-full',
                                out ? 'bg-danger' : 'bg-warning',
                              )}
                              style={{ width: `${pct}%` }}
                            />
                          </span>
                          <span className="num shrink-0 text-[10.5px] text-muted">
                            {fill(s.lowStock.stockOf, {
                              stock: formatQty(product.onHand, lang),
                              threshold: formatQty(threshold, lang),
                            })}
                          </span>
                        </span>
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </Card>

          <Card className="p-5">
            <CardHeader
              title={s.recentSales.title}
              subtitle={s.recentSales.subtitle}
              icon={<ReceiptText className="size-5" />}
              action={
                <Button
                  variant="ghost"
                  size="sm"
                  iconEnd={<ForwardIcon className="size-3.5" />}
                  onClick={() => navigate('sales')}
                >
                  {s.recentSales.all}
                </Button>
              }
            />
            <div className="mt-3 space-y-1">
              {data.recentSales.length === 0 ? (
                <EmptyState
                  compact
                  icon={<ReceiptText className="size-5" />}
                  title={s.recentSales.emptyTitle}
                  description={s.recentSales.emptyDescription}
                />
              ) : (
                data.recentSales.map((sale) => {
                  const state =
                    sale.refundState ??
                    (sale.status === 'refunded' ? 'refunded' : 'completed')
                  return (
                    <button
                      key={sale.id}
                      type="button"
                      onClick={() => navigate('sales')}
                      className="flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-start transition hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                        <ReceiptText className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="bidi-ltr truncate text-[12px] font-semibold text-ink">
                            {sale.receiptNo}
                          </span>
                          <Badge tone={SALE_STATE_TONES[state]}>
                            {SALE_STATE_LABELS[state][lang]}
                          </Badge>
                        </span>
                        <span className="mt-0.5 block truncate text-[10.5px] text-muted">
                          {formatRelativeTime(sale.createdAt, lang)}
                        </span>
                      </span>
                      <span className="num shrink-0 text-[12.5px] font-semibold text-ink">
                        {formatMoney(sale.totalDueMinor, sale.paymentCurrency, lang)}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          </Card>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2/60 px-4 py-3 text-[11px] text-muted">
          <span>{s.footer.baseNote}</span>
          <span className="inline-flex items-center gap-1.5">
            <Wallet className="size-3.5" />
            {formatProductCount(data.totalProducts, lang)}
          </span>
        </div>
      </div>
    </div>
  )
}
