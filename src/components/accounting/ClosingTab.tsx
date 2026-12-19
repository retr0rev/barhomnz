/**
 * Closing accounts tab (Barhomnz 4.1): fiscal-year preview of revenue/expense
 * balances and net income, create closing entry to retained earnings (3200),
 * active closing card with print/reverse, and history of reversed closings.
 */
import { useMemo, useState, type FormEvent } from 'react'
import {
  CalendarCheck,
  Check,
  Printer,
  RefreshCw,
  RotateCcw,
  TriangleAlert,
} from 'lucide-react'
import { toast } from 'sonner'
import {
  accountingApi,
  newClientRequestId,
  type ClosingAccountLineDto,
  type ClosingDto,
  type ClosingPreviewResponseDto,
} from '../../lib/api'
import { formatBusinessDate, formatDateTime } from '../../lib/format'
import { printDocumentHtml } from '../../lib/printHtml'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import accountingStrings from '../../i18n/v2/accounting'
import { useAppStore } from '../../store/useAppStore'
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  Select,
  Skeleton,
  Textarea,
} from '../kit'
import { buildClosingPrintHtml } from './print'
import {
  accountingErrorText,
  formatUsd,
  InlineAlert,
  isIsoDate,
  LoadErrorCard,
  localizedPair,
  RefreshErrorBanner,
  todayIso,
  useAsyncData,
  type AccountingStrings,
} from './shared'

function defaultToForYear(year: number, today: string): string {
  const yearEnd = `${year}-12-31`
  return yearEnd <= today ? yearEnd : today
}

function MetricTile({
  label,
  value,
  tone = 'ink',
  hint,
}: {
  label: string
  value: string
  tone?: 'ink' | 'success' | 'danger' | 'brand' | 'accent'
  hint?: string
}) {
  const toneClass: Record<'ink' | 'success' | 'danger' | 'brand' | 'accent', string> = {
    ink: 'text-ink',
    success: 'text-success',
    danger: 'text-danger',
    brand: 'text-brand',
    accent: 'text-accent',
  }
  return (
    <div className="rounded-2xl border border-line bg-surface-2/40 px-3.5 py-3">
      <p className="text-[11.5px] font-medium text-muted">{label}</p>
      <p className={`num mt-1 font-display text-[18px] font-semibold leading-7 ${toneClass[tone]}`}>
        {value}
      </p>
      {hint ? <p className="mt-0.5 text-[11px] leading-4 text-muted">{hint}</p> : null}
    </div>
  )
}

function ClosingLinesBox({
  title,
  rows,
  totalLabel,
  totalCents,
  emptyText,
  lang,
  s,
}: {
  title: string
  rows: ClosingAccountLineDto[]
  totalLabel: string
  totalCents: number
  emptyText: string
  lang: 'ar' | 'en'
  s: AccountingStrings
}) {
  return (
    <div className="overflow-hidden rounded-2xl border border-line bg-surface">
      <div className="flex items-center justify-between gap-3 border-b border-line bg-surface-2/50 px-4 py-3">
        <h3 className="font-display text-[13px] font-semibold text-ink">{title}</h3>
        <span className="num text-[12.5px] font-semibold text-ink">
          {formatUsd(totalCents, lang)}
        </span>
      </div>
      {rows.length === 0 ? (
        <p className="px-4 py-7 text-center text-[12px] text-muted">{emptyText}</p>
      ) : (
        <div className="thin-scroll overflow-x-auto">
          <table className="w-full min-w-[360px] text-start text-sm">
            <thead>
              <tr className="bg-surface-2/40 text-[11px] text-muted">
                <th scope="col" className="whitespace-nowrap px-4 py-2 text-start font-medium">
                  {s.closing.thCode}
                </th>
                <th scope="col" className="whitespace-nowrap px-3 py-2 text-start font-medium">
                  {s.closing.thAccount}
                </th>
                <th scope="col" className="whitespace-nowrap px-4 py-2 text-end font-medium">
                  {s.closing.thAmount}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.accountId} className="border-t border-line/70">
                  <td className="num whitespace-nowrap px-4 py-2 text-[12px] text-muted">
                    {row.code}
                  </td>
                  <td className="px-3 py-2 text-[12.5px] text-ink">
                    {localizedPair(row, lang)}
                  </td>
                  <td
                    className={
                      'num whitespace-nowrap px-4 py-2 text-end text-[12.5px] ' +
                      (row.amountUsdCents < 0 ? 'text-danger' : 'text-ink')
                    }
                  >
                    {formatUsd(row.amountUsdCents, lang)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line bg-surface-2/60">
                <td colSpan={2} className="px-4 py-2 text-[12px] font-semibold text-ink">
                  {totalLabel}
                </td>
                <td className="num whitespace-nowrap px-4 py-2 text-end text-[12.5px] font-semibold text-ink">
                  {formatUsd(totalCents, lang)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  )
}

export function ClosingTab({ canManage }: { canManage: boolean }) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const settings = useAppStore((state) => state.settings)

  const today = todayIso()
  const currentYear = new Date().getFullYear()
  const years = useMemo(
    () => Array.from({ length: 6 }, (_, index) => currentYear - index),
    [currentYear],
  )

  const [year, setYear] = useState(currentYear)
  const [toDate, setToDate] = useState(() => defaultToForYear(currentYear, today))
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})

  const [applied, setApplied] = useState<{ year: number; to: string } | null>(null)

  const { data, loading, error, reload } = useAsyncData<ClosingPreviewResponseDto | null>(
    async () => {
      if (applied === null) return null
      return accountingApi.closing.preview({ year: applied.year, to: applied.to })
    },
    [applied],
  )

  const [confirmCreate, setConfirmCreate] = useState(false)
  const [creating, setCreating] = useState(false)
  const [reverseTarget, setReverseTarget] = useState<ClosingDto | null>(null)

  const shopName =
    lang === 'ar'
      ? settings?.shopNameAr || settings?.shopNameEn || 'Barhomnz'
      : settings?.shopNameEn || settings?.shopNameAr || 'Barhomnz'

  function clearFieldError(key: string) {
    setErrors((prev) => {
      if (prev[key] === undefined) return prev
      const copy = { ...prev }
      delete copy[key]
      return copy
    })
  }

  function handleYearChange(nextYear: number) {
    setYear(nextYear)
    setToDate(defaultToForYear(nextYear, today))
    setErrors({})
    setApplied(null)
  }

  function handleShow(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const next: Record<string, string> = {}
    if (!Number.isSafeInteger(year) || year < 1900 || year > 9999) {
      next.year = s.closing.invalidYear
    }
    const trimmedTo = toDate.trim()
    if (!trimmedTo || !isIsoDate(trimmedTo)) {
      next.to = s.closing.invalidDate
    } else if (trimmedTo < `${year}-01-01` || trimmedTo > `${year}-12-31`) {
      next.to = s.closing.invalidDateRange
    } else if (trimmedTo > today) {
      next.to = s.closing.invalidDateFuture
    }
    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }
    setErrors({})
    setApplied({ year, to: trimmedTo })
  }

  function handlePrint() {
    if (!data) return
    const html = buildClosingPrintHtml(
      {
        year: data.year,
        from: data.from,
        to: data.to,
        preview: data.preview,
        active: data.active,
      },
      { shopName, lang, s },
    )
    const title = fill(s.print.closingTitle, { year: String(data.year) })
    printDocumentHtml(html, { title: `${title} — ${shopName}` })
  }

  async function handleCreateClosing() {
    if (!data || creating) return
    setCreating(true)
    try {
      const created = await accountingApi.closing.create({
        year: data.year,
        to: data.to,
        clientRequestId: newClientRequestId(),
      })
      toast.success(fill(s.closing.toasts.created, { entryNo: created.entryNo }))
      setConfirmCreate(false)
      await reload()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
      setConfirmCreate(false)
      void reload()
    } finally {
      setCreating(false)
    }
  }

  const showSkeleton = applied !== null && loading && data === null
  const fatalError = applied !== null && error !== null && data === null

  const preview = data?.preview ?? null
  const activeClosing = data?.active ?? null
  const history = data?.history ?? []
  const previewEmpty =
    preview !== null && preview.revenue.length === 0 && preview.expense.length === 0
  const net = preview?.netIncomeUsdCents ?? 0

  let createEffectText = ''
  if (preview) {
    createEffectText =
      net > 0
        ? fill(s.closing.createDialog.effectProfit, { amount: formatUsd(net, lang) })
        : net < 0
          ? fill(s.closing.createDialog.effectLoss, { amount: formatUsd(Math.abs(net), lang) })
          : s.closing.createDialog.effectZero
  }

  return (
    <div className="space-y-4">
      {error !== null && data !== null ? (
        <RefreshErrorBanner
          message={accountingErrorText(error, s, s.common.refreshError)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : null}

      <Card className="p-3 sm:p-4">
        <form onSubmit={handleShow} noValidate className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-12">
            <Field
              label={s.closing.year}
              required
              error={errors.year}
              htmlFor="closing-year"
              className="lg:col-span-3"
            >
              <Select
                id="closing-year"
                value={String(year)}
                onChange={(e) => handleYearChange(Number(e.target.value))}
                invalid={!!errors.year}
              >
                {years.map((y) => (
                  <option key={y} value={String(y)}>
                    {fill(s.closing.yearOption, { year: String(y) })}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label={s.closing.asOf}
              required
              error={errors.to}
              hint={s.closing.asOfHint}
              htmlFor="closing-to"
              className="lg:col-span-4"
            >
              <Input
                id="closing-to"
                type="date"
                value={toDate}
                min={`${year}-01-01`}
                max={today}
                onChange={(e) => {
                  setToDate(e.target.value)
                  clearFieldError('to')
                }}
                invalid={!!errors.to}
                dir="ltr"
                className="num text-start"
              />
            </Field>
            <div className="flex items-end justify-end lg:col-span-5">
              <div className="flex flex-wrap items-center justify-end gap-2">
                {applied !== null ? (
                  <Button
                    variant="secondary"
                    size="icon"
                    aria-label={s.closing.refreshAria}
                    title={s.common.refresh}
                    onClick={() => void reload()}
                    disabled={loading}
                  >
                    <RefreshCw className={'size-4' + (loading ? ' animate-spin' : '')} />
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  icon={<Check className="size-4" />}
                  loading={loading && applied !== null}
                >
                  {s.closing.show}
                </Button>
              </div>
            </div>
          </div>
        </form>
      </Card>

      {applied === null ? (
        <Card>
          <EmptyState
            icon={<CalendarCheck className="size-6" />}
            title={s.closing.idleTitle}
            description={s.closing.idleDescription}
          />
        </Card>
      ) : showSkeleton ? (
        <Card className="space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3">
            <Skeleton className="h-6 w-56" />
            <Skeleton className="h-10 w-28 rounded-xl" />
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-20 rounded-2xl" />
            ))}
          </div>
          <Skeleton className="h-56 rounded-2xl" />
        </Card>
      ) : fatalError ? (
        <LoadErrorCard
          title={s.closing.loadErrorTitle}
          description={accountingErrorText(error, s, s.closing.loadErrorDescription)}
          retryLabel={s.common.retry}
          onRetry={() => void reload()}
        />
      ) : data === null || preview === null ? null : (
        <>
          <Card className="overflow-hidden">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-4 sm:px-5">
              <div className="flex min-w-0 items-start gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <CalendarCheck className="size-5" />
                </div>
                <div className="min-w-0">
                  <h2 className="font-display text-[16px] font-semibold text-ink">
                    {s.closing.previewTitle}
                  </h2>
                  <p className="num mt-0.5 text-[12px] text-muted">
                    {fill(s.closing.periodLabel, {
                      from: formatBusinessDate(data.from, lang),
                      to: formatBusinessDate(data.to, lang),
                    })}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="brand" className="num">
                  {fill(s.closing.yearOption, { year: String(data.year) })}
                </Badge>
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Printer className="size-4" />}
                  onClick={handlePrint}
                  aria-label={s.closing.printAria}
                  title={s.closing.printAria}
                >
                  {s.closing.print}
                </Button>
              </div>
            </div>

            <div className="space-y-4 p-4 sm:p-5">
              <div className="grid gap-3 sm:grid-cols-3">
                <MetricTile
                  label={s.closing.totalRevenue}
                  value={formatUsd(preview.totalRevenueUsdCents, lang)}
                  tone="brand"
                />
                <MetricTile
                  label={s.closing.totalExpenses}
                  value={formatUsd(preview.totalExpensesUsdCents, lang)}
                  tone="danger"
                />
                <MetricTile
                  label={s.closing.netIncome}
                  value={formatUsd(preview.netIncomeUsdCents, lang)}
                  tone={net >= 0 ? 'success' : 'danger'}
                  hint={net >= 0 ? s.closing.netProfit : s.closing.netLoss}
                />
              </div>

              {previewEmpty ? (
                <InlineAlert tone="info" icon={<TriangleAlert className="size-4" />}>
                  {s.closing.nothingToClose}
                </InlineAlert>
              ) : null}

              <div className="grid gap-4 lg:grid-cols-2">
                <ClosingLinesBox
                  title={s.closing.revenueSection}
                  rows={preview.revenue}
                  totalLabel={s.closing.totalRevenue}
                  totalCents={preview.totalRevenueUsdCents}
                  emptyText={s.closing.noRevenue}
                  lang={lang}
                  s={s}
                />
                <ClosingLinesBox
                  title={s.closing.expensesSection}
                  rows={preview.expense}
                  totalLabel={s.closing.totalExpenses}
                  totalCents={preview.totalExpensesUsdCents}
                  emptyText={s.closing.noExpenses}
                  lang={lang}
                  s={s}
                />
              </div>

              <div
                className={
                  'flex flex-wrap items-center justify-between gap-2 rounded-2xl border px-4 py-3 ' +
                  (net >= 0
                    ? 'border-success/30 bg-success-soft text-success'
                    : 'border-danger/30 bg-danger-soft text-danger')
                }
              >
                <span className="text-[12.5px] font-semibold">
                  {net >= 0 ? s.closing.netProfit : s.closing.netLoss} — {s.closing.netIncome}
                </span>
                <span className="num text-[13px] font-semibold">
                  {formatUsd(net, lang)}
                </span>
              </div>

              {activeClosing ? (
                <section className="rounded-2xl border border-line bg-surface-2/40 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-display text-[13px] font-semibold text-ink">
                      {s.closing.activeTitle}
                    </h3>
                    <Badge
                      tone={activeClosing.status === 'active' ? 'success' : 'danger'}
                      dot
                    >
                      {s.closing.status[activeClosing.status]}
                    </Badge>
                  </div>
                  <dl className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.entryNo}</dt>
                      <dd className="num mt-0.5 text-[12.5px] font-semibold text-ink">
                        {activeClosing.entryNo}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.fromDate}</dt>
                      <dd className="num mt-0.5 text-[12.5px] text-ink">
                        {formatBusinessDate(activeClosing.fromDate, lang)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.toDate}</dt>
                      <dd className="num mt-0.5 text-[12.5px] text-ink">
                        {formatBusinessDate(activeClosing.toDate, lang)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.totalRevenue}</dt>
                      <dd className="num mt-0.5 text-[12.5px] text-ink">
                        {formatUsd(activeClosing.revenueTotalUsdCents, lang)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.totalExpenses}</dt>
                      <dd className="num mt-0.5 text-[12.5px] text-ink">
                        {formatUsd(activeClosing.expenseTotalUsdCents, lang)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.historyThNet}</dt>
                      <dd
                        className={
                          'num mt-0.5 text-[12.5px] font-semibold ' +
                          (activeClosing.netIncomeUsdCents < 0 ? 'text-danger' : 'text-success')
                        }
                      >
                        {formatUsd(activeClosing.netIncomeUsdCents, lang)}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.createdBy}</dt>
                      <dd className="mt-0.5 text-[12.5px] text-ink">
                        {activeClosing.createdBy || s.common.unknown}
                      </dd>
                    </div>
                    <div className="rounded-xl border border-line bg-surface px-3 py-2">
                      <dt className="text-[11px] text-muted">{s.closing.createdAt}</dt>
                      <dd className="num mt-0.5 text-[12.5px] text-ink">
                        {activeClosing.createdAt
                          ? formatDateTime(activeClosing.createdAt, lang)
                          : '—'}
                      </dd>
                    </div>
                  </dl>
                  <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<Printer className="size-4" />}
                      onClick={handlePrint}
                      aria-label={s.closing.printAria}
                    >
                      {s.closing.print}
                    </Button>
                    {canManage ? (
                      <Button
                        variant="danger"
                        size="sm"
                        icon={<RotateCcw className="size-4" />}
                        onClick={() => setReverseTarget(activeClosing)}
                      >
                        {s.closing.reverseDialog.title}
                      </Button>
                    ) : null}
                  </div>
                </section>
              ) : (
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2/40 p-4">
                  <p className="max-w-xl text-[12px] leading-6 text-muted">
                    {previewEmpty
                      ? s.closing.createDisabledEmpty
                      : canManage
                        ? fill(s.closing.createDialog.description, {
                            year: String(data.year),
                            to: formatBusinessDate(data.to, lang),
                          })
                        : s.overview.syncHintReadOnly}
                  </p>
                  {canManage ? (
                    <Button
                      icon={<CalendarCheck className="size-4" />}
                      disabled={previewEmpty || creating}
                      onClick={() => setConfirmCreate(true)}
                      title={previewEmpty ? s.closing.createDisabledEmpty : undefined}
                    >
                      {s.closing.createAction}
                    </Button>
                  ) : null}
                </section>
              )}
            </div>
          </Card>

          <Card className="overflow-hidden">
            <div className="border-b border-line px-4 py-4 sm:px-5">
              <h2 className="font-display text-[16px] font-semibold text-ink">
                {s.closing.historyTitle}
              </h2>
            </div>
            {history.length === 0 ? (
              <EmptyState compact title={s.closing.historyEmpty} />
            ) : (
              <div className="thin-scroll overflow-x-auto">
                <table className="w-full min-w-[860px] text-start text-sm">
                  <thead>
                    <tr className="bg-surface-2/60 text-[11.5px] text-muted">
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                        {s.closing.entryNo}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.closing.fromDate}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.closing.toDate}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-end font-medium">
                        {s.closing.historyThNet}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-3 py-2.5 text-start font-medium">
                        {s.closing.statusLabel}
                      </th>
                      <th scope="col" className="whitespace-nowrap px-4 py-2.5 text-start font-medium">
                        {s.closing.historyThReversedInfo}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((closing) => {
                      const revParts = [
                        closing.reversalEntryId !== null
                          ? fill(s.closing.reversalEntry, { id: String(closing.reversalEntryId) })
                          : '',
                        closing.reversedBy ? `${s.closing.reversedBy}: ${closing.reversedBy}` : '',
                        closing.reversedAt
                          ? `${s.closing.reversedAt}: ${formatDateTime(closing.reversedAt, lang)}`
                          : '',
                      ].filter(Boolean)
                      return (
                        <tr key={closing.id} className="border-t border-line/70 align-top">
                          <td className="num whitespace-nowrap px-4 py-3 text-[12.5px] font-medium text-ink">
                            {closing.entryNo}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                            {formatBusinessDate(closing.fromDate, lang)}
                          </td>
                          <td className="num whitespace-nowrap px-3 py-3 text-[12px] text-muted">
                            {formatBusinessDate(closing.toDate, lang)}
                          </td>
                          <td
                            className={
                              'num whitespace-nowrap px-3 py-3 text-end text-[12.5px] ' +
                              (closing.netIncomeUsdCents < 0 ? 'text-danger' : 'text-ink')
                            }
                          >
                            {formatUsd(closing.netIncomeUsdCents, lang)}
                          </td>
                          <td className="whitespace-nowrap px-3 py-3">
                            <Badge
                              tone={closing.status === 'active' ? 'success' : 'danger'}
                              dot
                            >
                              {s.closing.status[closing.status]}
                            </Badge>
                          </td>
                          <td className="px-4 py-3 text-[11.5px] leading-5 text-muted">
                            {revParts.length > 0 ? revParts.join(' · ') : '—'}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}

      <ConfirmDialog
        open={confirmCreate && data !== null && preview !== null}
        title={s.closing.createDialog.title}
        confirmLabel={s.closing.createDialog.confirm}
        cancelLabel={s.closing.createDialog.cancel}
        tone="primary"
        loading={creating}
        onConfirm={() => void handleCreateClosing()}
        onClose={() => {
          if (!creating) setConfirmCreate(false)
        }}
      >
        {data && preview ? (
          <div className="space-y-2">
            <p className="text-[12.5px] leading-6 text-muted">
              {fill(s.closing.createDialog.description, {
                year: String(data.year),
                to: formatBusinessDate(data.to, lang),
              })}
            </p>
            <p
              className={
                'rounded-xl border px-3 py-2 text-[12.5px] font-medium ' +
                (net >= 0
                  ? 'border-success/30 bg-success-soft text-success'
                  : 'border-danger/30 bg-danger-soft text-danger')
              }
            >
              {createEffectText}
            </p>
          </div>
        ) : null}
      </ConfirmDialog>

      {reverseTarget ? (
        <ClosingReverseModal
          closing={reverseTarget}
          year={data?.year ?? reverseTarget.fiscalYear}
          onClose={() => setReverseTarget(null)}
          onReversed={() => {
            setReverseTarget(null)
            void reload()
          }}
        />
      ) : null}
    </div>
  )
}

/* -------------------------------------------------------------------------- */
/*  Reverse confirmation dialog                                                */
/* -------------------------------------------------------------------------- */

function ClosingReverseModal({
  closing,
  year,
  onClose,
  onReversed,
}: {
  closing: ClosingDto
  year: number
  onClose: () => void
  onReversed: () => void
}) {
  const { lang } = useI18n()
  const s = tr(accountingStrings, lang)
  const today = todayIso()

  const [entryDate, setEntryDate] = useState(today)
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  const [saving, setSaving] = useState(false)

  function handleClose() {
    if (saving) return
    onClose()
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return
    const next: Record<string, string> = {}
    const trimmedDate = entryDate.trim()
    if (!trimmedDate) next.entryDate = s.closing.reverseDialog.errors.dateRequired
    else if (!isIsoDate(trimmedDate)) {
      next.entryDate = s.closing.reverseDialog.errors.dateInvalid
    } else if (trimmedDate > today) {
      next.entryDate = s.closing.reverseDialog.errors.dateFuture
    } else if (trimmedDate < closing.toDate) {
      next.entryDate = s.closing.reverseDialog.errors.dateBeforeClosing
    }
    const trimmedNote = note.trim()
    if (trimmedNote.length > 1000) {
      next.note = s.closing.reverseDialog.errors.noteTooLong
    }
    if (Object.keys(next).length > 0) {
      setErrors(next)
      return
    }
    setErrors({})
    setSaving(true)
    try {
      await accountingApi.closing.reverse(closing.id, {
        entryDate: trimmedDate,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      toast.success(fill(s.closing.toasts.reversed, { entryNo: closing.entryNo }))
      onReversed()
    } catch (err) {
      toast.error(accountingErrorText(err, s))
    } finally {
      setSaving(false)
    }
  }

  const formId = 'closing-reverse-form'

  return (
    <Modal
      open
      onClose={handleClose}
      size="md"
      dismissible={!saving}
      title={s.closing.reverseDialog.title}
      description={fill(s.closing.reverseDialog.description, {
        year: String(year),
        entryNo: closing.entryNo,
      })}
      icon={<RotateCcw className="size-5" />}
      closeLabel={s.closing.reverseDialog.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={handleClose} disabled={saving}>
            {s.closing.reverseDialog.cancel}
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="danger"
            loading={saving}
            icon={<RotateCcw className="size-4" />}
          >
            {s.closing.reverseDialog.confirm}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <Field
          label={s.closing.reverseDialog.date}
          required
          error={errors.entryDate}
          hint={s.closing.reverseDialog.dateHint}
          htmlFor="closing-reverse-date"
        >
          <Input
            id="closing-reverse-date"
            type="date"
            value={entryDate}
            max={today}
            min={closing.toDate}
            onChange={(e) => {
              setEntryDate(e.target.value)
              setErrors((prev) => {
                if (prev.entryDate === undefined) return prev
                const copy = { ...prev }
                delete copy.entryDate
                return copy
              })
            }}
            invalid={!!errors.entryDate}
            disabled={saving}
            dir="ltr"
            className="num text-start"
            data-autofocus
          />
        </Field>
        <Field
          label={s.closing.reverseDialog.note}
          error={errors.note}
          htmlFor="closing-reverse-note"
        >
          <Textarea
            id="closing-reverse-note"
            value={note}
            onChange={(e) => {
              setNote(e.target.value)
              setErrors((prev) => {
                if (prev.note === undefined) return prev
                const copy = { ...prev }
                delete copy.note
                return copy
              })
            }}
            placeholder={s.closing.reverseDialog.notePlaceholder}
            invalid={!!errors.note}
            disabled={saving}
            rows={3}
            maxLength={1020}
          />
        </Field>
      </form>
    </Modal>
  )
}

export default ClosingTab
