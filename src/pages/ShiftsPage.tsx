import { useState, type FormEvent } from 'react'
import {
  Banknote,
  HandCoins,
  History,
  Info,
  ReceiptText,
  RefreshCw,
  TriangleAlert,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import type { CurrencyCode, ShiftCurrencyTotalDto, ShiftDto } from '../../shared/types'
import {
  ApiRequestError,
  closeShift as apiCloseShift,
  fetchCurrentShift,
  fetchShiftHistory,
  openShift as apiOpenShift,
  type ShiftSummaryDto,
} from '../lib/api'
import { useLoad } from '../lib/hooks'
import { useAppStore } from '../store/useAppStore'
import { summarizeDrawerCash } from '../lib/drawer'
import { CURRENCIES, CURRENCY_META, type ActiveCurrencyCode } from '../lib/constants'
import { cn } from '../lib/cn'
import {
  formatBusinessDate,
  formatDateTime,
  formatMoney,
  formatNumber,
  formatRelativeTime,
  formatSignedMoney,
  parseMoneyInput,
  toMajorInput,
} from '../lib/format'
import type { Lang } from '../i18n/en'
import { useI18n } from '../i18n'
import { fill, tr } from '../i18n/v2/tr'
import shiftsStrings from '../i18n/v2/shifts'
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Skeleton,
  Textarea,
} from '../components/kit'

type ShiftsStrings = typeof shiftsStrings.ar
type AmountTexts = Record<ActiveCurrencyCode, string>

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function zeroTexts(): AmountTexts {
  return {
    USD: toMajorInput(0, 'USD'),
    SYP: toMajorInput(0, 'SYP'),
  }
}

function finiteOr(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function nullableFiniteOr(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function invoiceCountLabel(count: number, lang: Lang, s: ShiftsStrings): string {
  const n = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0
  const text = formatNumber(n, 0, 0, lang)
  if (lang === 'en') {
    if (n === 0) return s.invoicesNone
    if (n === 1) return s.invoicesOne
    return fill(s.invoicesTemplate, { n: text })
  }
  if (n === 0) return s.invoicesNone
  if (n === 1) return s.invoicesOne
  if (n === 2) return s.invoicesTwo
  const mod100 = n % 100
  if (mod100 >= 3 && mod100 <= 10) return fill(s.invoicesFew, { n: text })
  return fill(s.invoicesMany, { n: text })
}

interface CurrencyMatch {
  openingFloatMinor: number
  expectedCashMinor: number
  expectedShamCashMinor: number
  countedCashMinor: number | null
  countedShamCashMinor: number | null
  varianceCashMinor: number | null
  varianceShamCashMinor: number | null
  expectedTotalMinor: number
  countedTotalMinor: number | null
  varianceTotalMinor: number | null
}

/**
 * Resolve one currency's expected/counted/variance bucket.
 *
 * - Live expected comes from `summary.expectedByCurrency` (open shifts); closed
 *   rows fall back to the stored `shift.currencyTotals` expected fields.
 * - Counted comes from `summary.countedByCurrency` (closed rows) or the stored
 *   `shift.currencyTotals` counted fields. Open rows reported no count yet.
 * - Variances are always `counted − expected` so the displayed numbers agree.
 */
function currencyMatch(
  summary: ShiftSummaryDto | null,
  code: CurrencyCode,
  fallbackShift: ShiftDto | null = null,
): CurrencyMatch {
  const sourceShift = summary?.shift ?? fallbackShift
  const totals = sourceShift?.currencyTotals
  const total: ShiftCurrencyTotalDto | undefined = Array.isArray(totals)
    ? totals.find((row) => row.currency === code)
    : undefined

  const live = summary?.expectedByCurrency?.[code]
  const liveCash = finiteOr(live?.cash)
  const liveSham = finiteOr(live?.shamcash)
  const liveHasValue = live !== undefined && (liveCash !== 0 || liveSham !== 0)

  const expectedCashMinor = liveHasValue
    ? liveCash
    : finiteOr(total?.expectedCashMinor, liveCash)
  const expectedShamCashMinor = liveHasValue
    ? liveSham
    : finiteOr(total?.expectedShamCashMinor, liveSham)

  const countedBuckets = summary?.countedByCurrency?.[code]
  const countedCashMinor =
    countedBuckets !== undefined
      ? finiteOr(countedBuckets.cash)
      : nullableFiniteOr(total?.countedCashMinor)
  const countedShamCashMinor =
    countedBuckets !== undefined
      ? finiteOr(countedBuckets.shamcash)
      : nullableFiniteOr(total?.countedShamCashMinor)

  const hasCounted = countedCashMinor !== null || countedShamCashMinor !== null
  const countedTotalMinor = hasCounted
    ? (countedCashMinor ?? 0) + (countedShamCashMinor ?? 0)
    : null
  const expectedTotalMinor = expectedCashMinor + expectedShamCashMinor

  const varianceCashMinor =
    countedCashMinor !== null
      ? countedCashMinor - expectedCashMinor
      : nullableFiniteOr(total?.varianceCashMinor)
  const varianceShamCashMinor =
    countedShamCashMinor !== null
      ? countedShamCashMinor - expectedShamCashMinor
      : nullableFiniteOr(total?.varianceShamCashMinor)
  const varianceTotalMinor =
    countedTotalMinor !== null
      ? countedTotalMinor - expectedTotalMinor
      : varianceCashMinor !== null || varianceShamCashMinor !== null
        ? (varianceCashMinor ?? 0) + (varianceShamCashMinor ?? 0)
        : null

  return {
    openingFloatMinor: finiteOr(total?.openingFloatMinor),
    expectedCashMinor,
    expectedShamCashMinor,
    countedCashMinor,
    countedShamCashMinor,
    varianceCashMinor,
    varianceShamCashMinor,
    expectedTotalMinor,
    countedTotalMinor,
    varianceTotalMinor,
  }
}

/* ------------------------------------------------------------------ */
/* Small view components                                               */
/* ------------------------------------------------------------------ */

function VarianceBadge({
  value,
  code,
  lang,
  s,
}: {
  value: number | null
  code: CurrencyCode
  lang: Lang
  s: ShiftsStrings
}) {
  if (value === null) return <span className="text-xs text-muted">{s.dash}</span>
  if (value === 0) return <Badge tone="success">{s.exact}</Badge>
  return (
    <Badge tone={value > 0 ? 'success' : 'danger'} className="num">
      {formatSignedMoney(value, code, lang)}
    </Badge>
  )
}

function VariancePreview({
  label,
  variance,
  code,
  lang,
  valid,
}: {
  label: string
  variance: number | null
  code: CurrencyCode
  lang: Lang
  valid: boolean
}) {
  const show = valid && variance !== null
  const tone = !show ? 'muted' : variance < 0 ? 'danger' : 'success'
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 rounded-control px-3 py-2 text-xs font-medium',
        tone === 'muted' && 'bg-surface text-muted',
        tone === 'success' && 'bg-success-soft text-success',
        tone === 'danger' && 'bg-danger-soft text-danger',
      )}
      aria-live="polite"
    >
      <span>{label}</span>
      <span className="num">{show ? formatSignedMoney(variance, code, lang) : '—'}</span>
    </div>
  )
}

function HistoryRow({
  entry,
  lang,
  s,
}: {
  entry: ShiftSummaryDto
  lang: Lang
  s: ShiftsStrings
}) {
  const shift = entry.shift
  const isOpen = shift.status === 'open'
  return (
    <tr className="align-top transition hover:bg-surface-2/60">
      <td className="border-b border-line/70 px-2 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="num font-semibold text-ink">#{shift.id}</span>
          {isOpen ? (
            <Badge tone="success" dot>
              {s.statusOpen}
            </Badge>
          ) : (
            <Badge tone="neutral" dot>
              {s.statusClosed}
            </Badge>
          )}
        </div>
        <p className="mt-1 text-xs text-muted">
          {s.businessDateLabel}:{' '}
          <span className="num">{formatBusinessDate(shift.businessDate, lang)}</span>
        </p>
      </td>
      <td className="border-b border-line/70 px-2 py-3">
        <p className="text-ink">{formatDateTime(shift.openedAt, lang)}</p>
        <p className="mt-1 text-xs text-muted">{shift.openedBy ?? s.dash}</p>
      </td>
      <td className="border-b border-line/70 px-2 py-3">
        {shift.closedAt ? (
          <>
            <p className="text-ink">{formatDateTime(shift.closedAt, lang)}</p>
            <p className="mt-1 text-xs text-muted">{shift.closedBy ?? s.dash}</p>
          </>
        ) : (
          <span className="text-muted">{s.dash}</span>
        )}
      </td>
      <td className="border-b border-line/70 px-2 py-3">
        <p className="text-ink">
          <span className="num font-medium">{invoiceCountLabel(entry.salesCount, lang, s)}</span>
          <span className="text-muted"> · </span>
          <span className="num font-semibold">
            {formatMoney(entry.salesTotalUsdCents, 'USD', lang)}
          </span>
        </p>
        <p className="mt-1 text-xs text-muted">
          {s.refundsLabel}:{' '}
          <span className="num">{formatNumber(entry.refundsCount, 0, 0, lang)}</span> (
          <span className="num">{formatMoney(entry.refundsTotalUsdCents, 'USD', lang)}</span>) ·{' '}
          {s.expensesLabel}:{' '}
          <span className="num">{formatMoney(entry.expensesTotalUsdCents, 'USD', lang)}</span>
        </p>
      </td>
      <td className="border-b border-line/70 px-2 py-3">
        <div className="min-w-[280px] space-y-2">
          {CURRENCIES.map((code) => {
            const match = currencyMatch(entry, code)
            const meta = CURRENCY_META[code]
            return (
              <div
                key={code}
                className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
              >
                <span
                  className="inline-flex w-10 shrink-0 items-center gap-1 font-semibold text-ink"
                  title={tr(meta.name, lang)}
                >
                  <span
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: meta.color }}
                    aria-hidden="true"
                  />
                  {code}
                </span>
                <span className="text-muted">{s.expectedShort}</span>
                <span className="num text-ink">
                  {formatMoney(match.expectedTotalMinor, code, lang)}
                </span>
                <span className="text-muted">/ {s.countedShort}</span>
                <span className="num text-ink">
                  {match.countedTotalMinor === null
                    ? s.dash
                    : formatMoney(match.countedTotalMinor, code, lang)}
                </span>
                <span className="text-muted">/ {s.varianceShort}</span>
                <VarianceBadge value={match.varianceTotalMinor} code={code} lang={lang} s={s} />
              </div>
            )
          })}
          {isOpen ? <p className="text-xs text-success">{s.openInProgress}</p> : null}
        </div>
      </td>
    </tr>
  )
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export default function ShiftsPage() {
  const { lang } = useI18n()
  const s = tr(shiftsStrings, lang)

  const dataVersion = useAppStore((state) => state.dataVersion)
  const bumpData = useAppStore((state) => state.bumpData)
  const rates = useAppStore((state) => state.rates)

  const { data, loading, error, reload } = useLoad(
    () => Promise.all([fetchCurrentShift(), fetchShiftHistory()]),
    [dataVersion],
  )

  const current = data?.[0] ?? null
  const history = data?.[1] ?? []
  const open = current?.open ?? null
  const summary = current?.summary ?? null
  const drawerNow = summarizeDrawerCash(current, rates)

  /* ---- open shift form ---- */
  const [openTexts, setOpenTexts] = useState<AmountTexts>(zeroTexts)
  const [openFieldErrors, setOpenFieldErrors] = useState<
    Partial<Record<ActiveCurrencyCode, string>>
  >({})
  const [openError, setOpenError] = useState<string | null>(null)
  const [openSaving, setOpenSaving] = useState(false)

  /* ---- close shift modal ---- */
  const [closeModalOpen, setCloseModalOpen] = useState(false)
  const [closeCash, setCloseCash] = useState<AmountTexts>(zeroTexts)
  const [closeSham, setCloseSham] = useState<AmountTexts>(zeroTexts)
  const [closeNotes, setCloseNotes] = useState('')
  const [closeError, setCloseError] = useState<string | null>(null)
  const [closeSaving, setCloseSaving] = useState(false)

  const salesCount = summary?.salesCount ?? 0
  const salesTotalUsdCents = summary?.salesTotalUsdCents ?? 0
  const refundsCount = summary?.refundsCount ?? 0
  const refundsTotalUsdCents = summary?.refundsTotalUsdCents ?? 0
  const expensesTotalUsdCents = summary?.expensesTotalUsdCents ?? 0

  async function handleOpenSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (openSaving) return

    const parsed: Record<ActiveCurrencyCode, number> = { USD: 0, SYP: 0 }
    const nextErrors: Partial<Record<ActiveCurrencyCode, string>> = {}
    for (const code of CURRENCIES) {
      const amount = parseMoneyInput(openTexts[code], code)
      if (!Number.isFinite(amount) || amount < 0) nextErrors[code] = s.invalidAmount
      else parsed[code] = amount
    }
    if (Object.keys(nextErrors).length > 0) {
      setOpenFieldErrors(nextErrors)
      setOpenError(null)
      return
    }

    setOpenFieldErrors({})
    setOpenSaving(true)
    setOpenError(null)
    try {
      await apiOpenShift(parsed)
      setOpenTexts(zeroTexts())
      toast.success(s.openSuccess)
      await reload()
      bumpData()
    } catch (err) {
      if (err instanceof ApiRequestError && err.code === 'SHIFT_ALREADY_OPEN') {
        setOpenError(s.openErrorAlreadyOpen)
        toast.error(s.openErrorAlreadyOpen)
        await reload()
      } else {
        setOpenError(s.openErrorGeneric)
        toast.error(s.openErrorGeneric)
      }
    } finally {
      setOpenSaving(false)
    }
  }

  function startClose() {
    if (!open) return
    const nextCash: Record<ActiveCurrencyCode, string> = { USD: '', SYP: '' }
    const nextSham: Record<ActiveCurrencyCode, string> = { USD: '', SYP: '' }
    for (const code of CURRENCIES) {
      const match = currencyMatch(summary, code, open)
      nextCash[code] = toMajorInput(match.expectedCashMinor, code)
      nextSham[code] = toMajorInput(match.expectedShamCashMinor, code)
    }
    setCloseCash(nextCash)
    setCloseSham(nextSham)
    setCloseNotes('')
    setCloseError(null)
    setCloseModalOpen(true)
  }

  const closeRows = CURRENCIES.map((code) => {
    const match = currencyMatch(summary, code, open)
    const cashMinor = parseMoneyInput(closeCash[code], code)
    const shamMinor = parseMoneyInput(closeSham[code], code)
    const cashValid = Number.isFinite(cashMinor) && cashMinor >= 0
    const shamValid = Number.isFinite(shamMinor) && shamMinor >= 0
    return {
      code,
      match,
      cashMinor,
      shamMinor,
      cashValid,
      shamValid,
    }
  })
  const closeAllValid = closeRows.every((row) => row.cashValid && row.shamValid)

  async function handleCloseSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!open || closeSaving || !closeAllValid) return

    const countedCash: Record<ActiveCurrencyCode, number> = { USD: 0, SYP: 0 }
    const countedShamCash: Record<ActiveCurrencyCode, number> = { USD: 0, SYP: 0 }
    for (const row of closeRows) {
      countedCash[row.code] = row.cashMinor
      countedShamCash[row.code] = row.shamMinor
    }
    const notes = closeNotes.trim()

    setCloseSaving(true)
    setCloseError(null)
    try {
      await apiCloseShift(open.id, {
        countedCash,
        countedShamCash,
        ...(notes ? { notes } : {}),
      })
      setCloseModalOpen(false)
      setCloseNotes('')
      toast.success(s.closeSuccess)
      await reload()
      bumpData()
    } catch (err) {
      if (
        err instanceof ApiRequestError &&
        (err.code === 'SHIFT_NOT_OPEN' || err.code === 'SHIFT_NOT_FOUND')
      ) {
        const message = err.code === 'SHIFT_NOT_OPEN' ? s.closeErrorNotOpen : s.closeErrorNotFound
        setCloseError(message)
        toast.error(message)
        await reload()
      } else {
        setCloseError(s.closeErrorGeneric)
        toast.error(s.closeErrorGeneric)
      }
    } finally {
      setCloseSaving(false)
    }
  }

  const heroTiles = [
    {
      label: s.heroTileInvoices,
      value: formatNumber(salesCount, 0, 0, lang),
      icon: <ReceiptText className="size-4" />,
    },
    {
      label: s.heroTileSales,
      value: formatMoney(salesTotalUsdCents, 'USD', lang),
      icon: <Banknote className="size-4" />,
    },
    {
      label: s.heroTileRefunds,
      value: formatMoney(refundsTotalUsdCents, 'USD', lang),
      icon: <History className="size-4" />,
    },
    {
      label: s.heroTileExpenses,
      value: formatMoney(expensesTotalUsdCents, 'USD', lang),
      icon: <HandCoins className="size-4" />,
    },
  ]

  return (
    <>
      <div className="thin-scroll h-full overflow-y-auto p-4 sm:p-6">
        <div className="mx-auto w-full max-w-[1500px] view-enter">
          <PageHeader
            title={s.title}
            description={s.subtitle}
            actions={
              <Button
                variant="secondary"
                icon={<RefreshCw className={cn('size-4', loading && 'animate-spin')} />}
                onClick={() => void reload()}
                disabled={loading}
              >
                {s.refresh}
              </Button>
            }
          />

          {loading && !data ? (
            <div className="space-y-4">
              <Skeleton className="h-52 rounded-card" />
              <div className="grid gap-4 xl:grid-cols-3">
                <Skeleton className="h-72 rounded-card xl:col-span-2" />
                <Skeleton className="h-72 rounded-card" />
              </div>
              <Skeleton className="h-80 rounded-card" />
            </div>
          ) : error && !data ? (
            <Card>
              <EmptyState
                icon={<TriangleAlert className="size-4" />}
                title={s.loadErrorTitle}
                description={error}
                action={
                  <Button variant="secondary" onClick={() => void reload()} icon={<RefreshCw className="size-4" />}>
                    {s.retry}
                  </Button>
                }
              />
            </Card>
          ) : (
            <>
              {error && data ? (
                <div
                  role="alert"
                  className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-card border border-danger/25 bg-danger-soft px-4 py-3 text-xs text-danger"
                >
                  <span className="flex min-w-0 items-start gap-2">
                    <TriangleAlert className="mt-1 size-4 shrink-0" />
                    <span className="min-w-0">
                      <strong className="font-semibold">{s.refreshErrorTitle}</strong>{' '}
                      <span className="opacity-80">— {error}</span>{' '}
                      <span className="opacity-80">{s.refreshErrorHint}</span>
                    </span>
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void reload()}
                    icon={<RefreshCw className="size-4" />}
                  >
                    {s.retry}
                  </Button>
                </div>
              ) : null}

              {open ? (
                <>
                  <div className="hero-pattern relative overflow-hidden rounded-card p-4 text-sidebar-ink sm:p-6">
                    <div className="relative z-10 flex flex-wrap items-start justify-between gap-4">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-2 rounded-control bg-sidebar-ink/10 px-3 py-1 text-xs font-medium">
                            <span
                              className="size-1.5 rounded-full bg-sidebar-ink"
                              aria-hidden="true"
                            />
                            {s.heroOpenBadge}
                          </span>
                          <span className="text-xs text-sidebar-muted">
                            {fill(s.heroStartedBy, {
                              relative: formatRelativeTime(open.openedAt, lang),
                              by: open.openedBy ?? s.unknownUser,
                            })}
                          </span>
                        </div>
                        <p className="mt-4 text-xs text-sidebar-muted">{s.heroSalesLabel}</p>
                        <p className="num mt-1 font-display text-2xl font-semibold">
                          {formatMoney(salesTotalUsdCents, 'USD', lang)}
                        </p>
                        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-sidebar-muted">
                          <span>{invoiceCountLabel(salesCount, lang, s)}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {s.refundsLabel}:{' '}
                            <span className="num">{formatNumber(refundsCount, 0, 0, lang)}</span> (
                            <span className="num">
                              {formatMoney(refundsTotalUsdCents, 'USD', lang)}
                            </span>
                            )
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {s.expensesLabel}:{' '}
                            <span className="num">
                              {formatMoney(expensesTotalUsdCents, 'USD', lang)}
                            </span>
                          </span>
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="secondary"
                          onClick={startClose}
                          className="border-sidebar-ink/15 bg-sidebar-ink text-sidebar hover:border-sidebar-ink hover:bg-sidebar-ink/90 focus-visible:ring-sidebar-ink focus-visible:ring-offset-sidebar"
                          icon={<Wallet className="size-4" />}
                        >
                          {s.closeShiftButton}
                        </Button>
                      </div>
                    </div>
                    <div className="relative z-0 mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      {heroTiles.map((tile) => (
                        <div
                          key={tile.label}
                          className="rounded-card border border-sidebar-ink/15 bg-sidebar-ink/10 px-4 py-3"
                        >
                          <div className="flex items-center gap-2 text-xs text-sidebar-muted">
                            {tile.icon}
                            {tile.label}
                          </div>
                          <p className="num mt-1 truncate font-display text-base font-semibold">
                            {tile.value}
                          </p>
                        </div>
                      ))}
                    </div>
                  </div>

                  <Card className="mt-4 border-accent/25 p-4">
                    <div className="flex min-w-0 items-start gap-3">
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
                        <Banknote className="size-4" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="font-display text-base font-semibold text-ink">
                          {s.drawerNowTitle}
                        </h3>
                        <p className="mt-1 text-xs text-muted">
                          {s.drawerNowSubtitle}
                        </p>
                      </div>
                    </div>
                    <div className="mt-4 grid gap-3 sm:grid-cols-3">
                      {drawerNow.rows.map((row) => {
                        const meta = CURRENCY_META[row.currency]
                        return (
                          <div
                            key={row.currency}
                            className="rounded-card border border-line bg-surface-2/50 p-4"
                          >
                            <div className="flex items-center gap-2">
                              <span
                                className="size-2.5 shrink-0 rounded-full"
                                style={{ backgroundColor: meta.color }}
                                aria-hidden="true"
                              />
                              <div className="min-w-0">
                                <p className="truncate text-xs font-semibold text-ink">
                                  {tr(meta.name, lang)}
                                </p>
                                <p className="text-xs text-muted">
                                  {row.currency} ·{' '}
                                  <span className="bidi-ltr">{meta.symbol}</span>
                                </p>
                              </div>
                            </div>
                            <p className="num mt-2 font-display text-2xl font-semibold text-ink">
                              {formatMoney(row.expectedCashMinor, row.currency, lang)}
                            </p>
                            <p className="mt-1 text-xs text-muted">
                              {s.drawerNowCashLabel}
                            </p>
                          </div>
                        )
                      })}
                      <div className="rounded-card border border-line bg-surface-2 p-4">
                        <p className="text-xs font-medium text-accent">{s.drawerNowTotal}</p>
                        {drawerNow.totalUsdCents !== null ? (
                          <>
                            <p className="num mt-2 font-display text-2xl font-semibold text-ink">
                              {drawerNow.sypCashMinor !== 0 ? '≈ ' : ''}
                              {formatMoney(drawerNow.totalUsdCents, 'USD', lang)}
                            </p>
                            <p className="mt-1 text-xs text-muted">{s.drawerNowRateHint}</p>
                          </>
                        ) : (
                          <p className="mt-2 text-xs text-warning">
                            {s.drawerNowMissingRate}
                          </p>
                        )}
                      </div>
                    </div>
                  </Card>

                  <div className="mt-4 grid gap-4 xl:grid-cols-3">
                    <Card className="p-4 xl:col-span-2">
                      <CardHeader
                        title={s.expectedTitle}
                        subtitle={s.expectedSubtitle}
                        icon={<Wallet className="size-4" />}
                      />
                      <div className="mt-4 grid gap-3 sm:grid-cols-2">
                        {CURRENCIES.map((code) => {
                          const match = currencyMatch(summary, code, open)
                          const meta = CURRENCY_META[code]
                          return (
                            <div
                              key={code}
                              className="rounded-card border border-line bg-surface-2/50 p-4"
                            >
                              <div className="flex items-center gap-2">
                                <span
                                  className="size-2.5 shrink-0 rounded-full"
                                  style={{ backgroundColor: meta.color }}
                                  aria-hidden="true"
                                />
                                <div className="min-w-0">
                                  <p className="truncate text-xs font-semibold text-ink">
                                    {tr(meta.name, lang)}
                                  </p>
                                  <p className="text-xs text-muted">
                                    {code} · <span className="bidi-ltr">{meta.symbol}</span>
                                  </p>
                                </div>
                              </div>
                              <dl className="mt-3 space-y-2 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <dt className="text-muted">{s.openingFloat}</dt>
                                  <dd className="num font-medium text-ink">
                                    {formatMoney(match.openingFloatMinor, code, lang)}
                                  </dd>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <dt className="text-muted">{s.expectedCash}</dt>
                                  <dd className="num font-semibold text-ink">
                                    {formatMoney(match.expectedCashMinor, code, lang)}
                                  </dd>
                                </div>
                                <div className="flex items-center justify-between gap-2">
                                  <dt className="text-muted">{s.expectedShamCash}</dt>
                                  <dd className="num font-semibold text-ink">
                                    {formatMoney(match.expectedShamCashMinor, code, lang)}
                                  </dd>
                                </div>
                                {match.countedTotalMinor !== null ? (
                                  <>
                                    <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-2">
                                      <dt className="text-muted">{s.countedCashShort}</dt>
                                      <dd className="num font-medium text-ink">
                                        {match.countedCashMinor === null
                                          ? s.dash
                                          : formatMoney(match.countedCashMinor, code, lang)}
                                      </dd>
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                      <dt className="text-muted">{s.countedShamCashShort}</dt>
                                      <dd className="num font-medium text-ink">
                                        {match.countedShamCashMinor === null
                                          ? s.dash
                                          : formatMoney(match.countedShamCashMinor, code, lang)}
                                      </dd>
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                      <dt className="text-muted">{s.varianceCash}</dt>
                                      <dd>
                                        <VarianceBadge
                                          value={match.varianceCashMinor}
                                          code={code}
                                          lang={lang}
                                          s={s}
                                        />
                                      </dd>
                                    </div>
                                    <div className="flex items-center justify-between gap-2">
                                      <dt className="text-muted">{s.varianceShamCash}</dt>
                                      <dd>
                                        <VarianceBadge
                                          value={match.varianceShamCashMinor}
                                          code={code}
                                          lang={lang}
                                          s={s}
                                        />
                                      </dd>
                                    </div>
                                  </>
                                ) : null}
                              </dl>
                            </div>
                          )
                        })}
                      </div>
                    </Card>

                    <Card className="p-4">
                      <CardHeader
                        title={s.explainTitle}
                        subtitle={s.explainSubtitle}
                        icon={<Info className="size-4" />}
                      />
                      <ul className="mt-3 space-y-3 text-xs text-muted">
                        {[s.explainCash, s.explainShamCash, s.explainBuckets, s.explainClosed].map(
                          (text) => (
                            <li key={text} className="flex gap-2">
                              <span
                                className="mt-2 size-1.5 shrink-0 rounded-full bg-accent"
                                aria-hidden="true"
                              />
                              <span>{text}</span>
                            </li>
                          ),
                        )}
                      </ul>
                    </Card>
                  </div>
                </>
              ) : (
                <Card className="p-4 sm:p-6">
                  <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
                    <div className="flex min-w-0 items-start gap-4">
                      <div className="flex size-12 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
                        <Wallet className="size-4" />
                      </div>
                      <div className="min-w-0">
                        <h2 className="font-display text-base font-semibold text-ink">
                          {s.noOpenTitle}
                        </h2>
                        <p className="mt-1 max-w-xl text-xs text-muted">
                          {s.noOpenDescription}
                        </p>
                      </div>
                    </div>

                    <form
                      className="flex w-full flex-col gap-3 lg:max-w-[560px]"
                      onSubmit={(event) => void handleOpenSubmit(event)}
                      noValidate
                    >
                      <div className="grid gap-3 sm:grid-cols-2">
                        {CURRENCIES.map((code) => {
                          const meta = CURRENCY_META[code]
                          const hint = code === 'USD' ? s.openFloatHintUsd : s.openFloatHintSyp
                          return (
                            <Field
                              key={code}
                              htmlFor={`open-float-${code}`}
                              label={
                                <>
                                  {tr(meta.name, lang)}{' '}
                                  <span className="text-xs font-normal text-muted">
                                    ({code})
                                  </span>
                                </>
                              }
                              hint={hint}
                              error={openFieldErrors[code] ?? null}
                            >
                              <Input
                                id={`open-float-${code}`}
                                inputMode="decimal"
                                autoComplete="off"
                                value={openTexts[code]}
                                onChange={(event) => {
                                  const value = event.target.value
                                  setOpenTexts((prev) => ({ ...prev, [code]: value }))
                                  setOpenError(null)
                                  setOpenFieldErrors((prev) => {
                                    if (!prev[code]) return prev
                                    const next = { ...prev }
                                    delete next[code]
                                    return next
                                  })
                                }}
                                leading={
                                  <span className="text-xs text-muted">{meta.symbol}</span>
                                }
                                invalid={Boolean(openFieldErrors[code])}
                                className="num h-12 text-base font-semibold"
                              />
                            </Field>
                          )
                        })}
                      </div>
                      {openError ? (
                        <div
                          role="alert"
                          className="flex items-start gap-2 rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
                        >
                          <TriangleAlert className="mt-1 size-4 shrink-0" />
                          <span>{openError}</span>
                        </div>
                      ) : null}
                      <Button
                        type="submit"
                        loading={openSaving}
                        icon={<Wallet className="size-4" />}
                        className="w-full sm:self-end"
                      >
                        {s.openShiftButton}
                      </Button>
                    </form>
                  </div>
                </Card>
              )}

              <Card className="mt-4 p-4">
                <CardHeader
                  title={s.historyTitle}
                  subtitle={s.historySubtitle}
                  icon={<History className="size-4" />}
                />
                <div className="mt-4 overflow-x-auto">
                  {history.length === 0 ? (
                    <EmptyState
                      compact
                      icon={<History className="size-4" />}
                      title={s.historyEmptyTitle}
                      description={s.historyEmptyDescription}
                    />
                  ) : (
                    <table className="w-full min-w-[1080px]">
                      <thead>
                        <tr className="text-xs text-muted">
                          <th
                            scope="col"
                            className="border-b border-line px-2 py-2 text-start font-medium"
                          >
                            {s.colShift}
                          </th>
                          <th
                            scope="col"
                            className="border-b border-line px-2 py-2 text-start font-medium"
                          >
                            {s.colOpened}
                          </th>
                          <th
                            scope="col"
                            className="border-b border-line px-2 py-2 text-start font-medium"
                          >
                            {s.colClosed}
                          </th>
                          <th
                            scope="col"
                            className="border-b border-line px-2 py-2 text-start font-medium"
                          >
                            {s.colSales}
                          </th>
                          <th
                            scope="col"
                            className="border-b border-line px-2 py-2 text-start font-medium"
                          >
                            {s.colMatch}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {history.map((entry) => (
                          <HistoryRow
                            key={entry.shift.id}
                            entry={entry}
                            lang={lang}
                            s={s}
                          />
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </Card>
            </>
          )}
        </div>
      </div>

      <Modal
        open={closeModalOpen}
        onClose={() => {
          if (!closeSaving) {
            setCloseModalOpen(false)
            setCloseError(null)
          }
        }}
        title={s.closeModalTitle}
        description={s.closeModalDescription}
        icon={<Wallet className="size-4" />}
        size="lg"
        dismissible={!closeSaving}
        closeLabel={s.closeDismiss}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setCloseModalOpen(false)}
              disabled={closeSaving}
            >
              {s.closeCancel}
            </Button>
            <Button
              type="submit"
              form="shift-close-form"
              loading={closeSaving}
              disabled={!closeAllValid}
              icon={<Wallet className="size-4" />}
            >
              {s.closeSubmit}
            </Button>
          </>
        }
      >
        <form
          id="shift-close-form"
          className="space-y-4"
          onSubmit={(event) => void handleCloseSubmit(event)}
          noValidate
        >
          {closeError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-control border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <TriangleAlert className="mt-1 size-4 shrink-0" />
              <span>{closeError}</span>
            </div>
          ) : null}

          {closeRows.map((row) => {
            const meta = CURRENCY_META[row.code]
            const first = row.code === CURRENCIES[0]
            return (
              <section
                key={row.code}
                className="rounded-card border border-line bg-surface-2/50 p-4"
                aria-label={tr(meta.name, lang)}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="size-2.5 rounded-full"
                    style={{ backgroundColor: meta.color }}
                    aria-hidden="true"
                  />
                  <h3 className="text-sm font-semibold text-ink">
                    {tr(meta.name, lang)}
                  </h3>
                  <span className="num rounded-control border border-line bg-surface px-2 py-1 text-xs font-medium text-muted">
                    {row.code}
                  </span>
                </div>

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Field
                    label={s.closeCashLabel}
                    htmlFor={`close-cash-${row.code}`}
                    hint={fill(s.closeExpectedHint, {
                      expected: formatMoney(row.match.expectedCashMinor, row.code, lang),
                    })}
                    error={row.cashValid ? null : s.invalidAmount}
                  >
                    <Input
                      id={`close-cash-${row.code}`}
                      data-autofocus={first ? '' : undefined}
                      inputMode="decimal"
                      autoComplete="off"
                      value={closeCash[row.code]}
                      onChange={(event) => {
                        const value = event.target.value
                        setCloseCash((prev) => ({ ...prev, [row.code]: value }))
                        setCloseError(null)
                      }}
                      leading={<span className="text-xs text-muted">{meta.symbol}</span>}
                      invalid={!row.cashValid}
                      className="num h-12 text-base font-semibold"
                    />
                  </Field>
                  <Field
                    label={s.closeShamCashLabel}
                    htmlFor={`close-sham-${row.code}`}
                    hint={fill(s.closeExpectedHint, {
                      expected: formatMoney(row.match.expectedShamCashMinor, row.code, lang),
                    })}
                    error={row.shamValid ? null : s.invalidAmount}
                  >
                    <Input
                      id={`close-sham-${row.code}`}
                      inputMode="decimal"
                      autoComplete="off"
                      value={closeSham[row.code]}
                      onChange={(event) => {
                        const value = event.target.value
                        setCloseSham((prev) => ({ ...prev, [row.code]: value }))
                        setCloseError(null)
                      }}
                      leading={<span className="text-xs text-muted">{meta.symbol}</span>}
                      invalid={!row.shamValid}
                      className="num h-12 text-base font-semibold"
                    />
                  </Field>
                </div>

                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <VariancePreview
                    label={s.varianceCash}
                    variance={row.cashValid ? row.cashMinor - row.match.expectedCashMinor : null}
                    code={row.code}
                    lang={lang}
                    valid={row.cashValid}
                  />
                  <VariancePreview
                    label={s.varianceShamCash}
                    variance={
                      row.shamValid ? row.shamMinor - row.match.expectedShamCashMinor : null
                    }
                    code={row.code}
                    lang={lang}
                    valid={row.shamValid}
                  />
                </div>
              </section>
            )
          })}

          <Field label={s.closeNotesLabel} htmlFor="shift-close-notes">
            <Textarea
              id="shift-close-notes"
              value={closeNotes}
              onChange={(event) => setCloseNotes(event.target.value)}
              placeholder={s.closeNotesPlaceholder}
              rows={2}
              maxLength={1000}
              className="min-h-[64px]"
            />
          </Field>
        </form>
      </Modal>
    </>
  )
}
