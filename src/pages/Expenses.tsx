/**
 * Drawer expenses page (1.5).
 *
 * Expenses are paid from the currently open shift's drawer in USD, TL or
 * SYP. The entered amount reduces that currency's expected cash/ShamCash
 * bucket at shift close; its USD value at the pinned daily rate reduces the
 * profit report. Product cost and stock are never touched.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { netUsdCentsFromPaymentMinor } from '../../shared/money'
import type {
  CurrencyCode,
  ExpenseCategory,
  ExpenseDto,
  FxRate,
  PaymentMethod,
  ShiftDto,
} from '../../shared/types'
import {
  ApiRequestError,
  expensesApi,
  fetchCurrentShift,
  fetchRates,
  newClientRequestId,
  type RatesResponse,
} from '../lib/api'
import { DecimalParseError } from '../components/ShiftBar'
import { formatBusinessDate, formatMoneyMinor, formatUsdCents } from '../lib/format'
import { parseMoneyInput } from '../lib/checkout'
import { useI18n } from '../i18n'
import { Badge, Button, Icon, IconButton, PageHeader, useEscapeKey } from '../components/ui'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm tabular-nums text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50'

const CURRENCIES: readonly CurrencyCode[] = ['USD', 'TL', 'SYP']
const EXPENSE_CATEGORIES: readonly ExpenseCategory[] = [
  'rent',
  'salaries',
  'utilities',
  'transport',
  'maintenance',
  'supplies',
  'marketing',
  'other',
]

function localToday(): string {
  return isoLocalDate(new Date())
}

function isoLocalDate(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function daysAgo(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() - days)
  return isoLocalDate(date)
}

function categoryLabel(t: ReturnType<typeof useI18n>['t'], category: ExpenseCategory): string {
  return t.expenses.categories[category] ?? category
}

export default function ExpensesPage() {
  const { t, lang } = useI18n()

  // ---- Current shift + rates -------------------------------------------
  const [shift, setShift] = useState<ShiftDto | null | undefined>(undefined)
  const [ratesResponse, setRatesResponse] = useState<RatesResponse | null>(null)
  const [ratesLoading, setRatesLoading] = useState(true)

  const refreshShiftAndRates = useCallback(async () => {
    const [shiftResult, ratesResult] = await Promise.allSettled([
      fetchCurrentShift(),
      fetchRates(),
    ])
    if (shiftResult.status === 'fulfilled') {
      setShift(shiftResult.value.open)
    } else {
      setShift((current) => (current === undefined ? null : current))
    }
    if (ratesResult.status === 'fulfilled') {
      setRatesResponse(ratesResult.value)
    }
    setRatesLoading(false)
  }, [])

  useEffect(() => {
    void refreshShiftAndRates()
  }, [refreshShiftAndRates])

  // ---- Expense list + filters ------------------------------------------
  const [fromDraft, setFromDraft] = useState(() => daysAgo(30))
  const [toDraft, setToDraft] = useState(localToday)
  const [applied, setApplied] = useState(() => ({ from: daysAgo(30), to: localToday() }))
  const [expenses, setExpenses] = useState<ExpenseDto[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<string | null>(null)

  const loadExpenses = useCallback(async (range: { from: string; to: string }) => {
    setListLoading(true)
    setListError(null)
    try {
      const rows = await expensesApi.list({
        from: range.from || undefined,
        to: range.to || undefined,
      })
      setExpenses(rows)
    } catch {
      setListError(t.expenses.loadError)
    } finally {
      setListLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadExpenses(applied)
  }, [loadExpenses, applied])

  // ---- New-expense form ------------------------------------------------
  const [amountText, setAmountText] = useState('')
  const [currency, setCurrency] = useState<CurrencyCode>('USD')
  const [category, setCategory] = useState<ExpenseCategory>('rent')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [note, setNote] = useState('')
  const [clientRequestId, setClientRequestId] = useState(() => newClientRequestId())
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)

  const shiftLoading = shift === undefined
  const openShift = shift ?? null
  const selectedRate: FxRate | null =
    currency === 'USD' ? null : (ratesResponse?.rates[currency] ?? null)
  const showNoRate =
    !ratesLoading && currency !== 'USD' && ratesResponse !== null && selectedRate === null

  const parsedAmount = useMemo(() => {
    if (amountText.trim() === '') return { minor: null as number | null, reason: null as 'digits' | 'invalid' | 'range' | null }
    try {
      const minor = parseMoneyInput(amountText, currency)
      return { minor, reason: null as 'digits' | 'invalid' | 'range' | null }
    } catch (error) {
      if (error instanceof DecimalParseError) {
        return { minor: null, reason: error.reason as 'digits' | 'invalid' | 'range' }
      }
      return { minor: null, reason: 'invalid' as const }
    }
  }, [amountText, currency])

  const usdPreviewCents = useMemo(() => {
    if (parsedAmount.minor === null || parsedAmount.minor <= 0) return null
    if (currency !== 'USD' && selectedRate === null) return null
    try {
      return netUsdCentsFromPaymentMinor(
        parsedAmount.minor,
        currency === 'USD' ? null : selectedRate,
        currency,
      )
    } catch {
      return null
    }
  }, [parsedAmount.minor, currency, selectedRate])

  function resetFormForNext() {
    setClientRequestId(newClientRequestId())
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting) return
    setFormError(null)
    setSuccessMessage(null)
    if (openShift === null) {
      setFormError(t.expenses.errNoOpenShift)
      void refreshShiftAndRates()
      return
    }
    if (parsedAmount.reason === 'digits') {
      setFormError(t.checkout.errDecimals)
      return
    }
    if (parsedAmount.minor === null || parsedAmount.minor <= 0) {
      setFormError(t.expenses.errAmount)
      return
    }
    if (currency !== 'USD' && selectedRate === null) {
      setFormError(t.expenses.errRateNotSet)
      void refreshShiftAndRates()
      return
    }
    setSubmitting(true)
    try {
      await expensesApi.create({
        clientRequestId,
        category,
        amountMinor: parsedAmount.minor,
        currency,
        paymentMethod,
        note: note.trim() || null,
      })
      setAmountText('')
      setNote('')
      setSuccessMessage(t.expenses.recorded)
      resetFormForNext()
      await loadExpenses(applied)
    } catch (error) {
      if (error instanceof ApiRequestError) {
        switch (error.code) {
          case 'NO_OPEN_SHIFT':
            setFormError(t.expenses.errNoOpenShift)
            void refreshShiftAndRates()
            break
          case 'RATE_NOT_SET':
            setFormError(t.expenses.errRateNotSet)
            void refreshShiftAndRates()
            break
          case 'AMOUNT_TOO_SMALL':
            setFormError(t.expenses.errAmountTooSmall)
            break
          case 'VALIDATION_ERROR':
            setFormError(t.expenses.errAmount)
            break
          default:
            setFormError(t.expenses.errSubmit)
        }
        // Definitive 4xx rejection: nothing was posted, next attempt is a new intent.
        resetFormForNext()
      } else {
        // Ambiguous transport failure: keep the same key so a retry cannot double-post.
        setFormError(t.expenses.errSubmit)
      }
    } finally {
      setSubmitting(false)
    }
  }

  // ---- Void dialog -----------------------------------------------------
  const [voidTarget, setVoidTarget] = useState<ExpenseDto | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidKey, setVoidKey] = useState('')
  const [voiding, setVoiding] = useState(false)
  const [voidError, setVoidError] = useState<string | null>(null)

  function openVoid(expense: ExpenseDto) {
    setVoidTarget(expense)
    setVoidReason('')
    setVoidKey(newClientRequestId())
    setVoidError(null)
  }

  function closeVoid() {
    if (!voiding) setVoidTarget(null)
  }

  useEscapeKey(voidTarget !== null && !voiding, closeVoid)

  async function confirmVoid() {
    if (voidTarget === null || voiding) return
    setVoiding(true)
    setVoidError(null)
    try {
      await expensesApi.voidExpense(voidTarget.id, {
        clientRequestId: voidKey,
        reason: voidReason.trim() || null,
      })
      setVoidTarget(null)
      await loadExpenses(applied)
      void refreshShiftAndRates()
    } catch (error) {
      if (error instanceof ApiRequestError) {
        if (error.code === 'EXPENSE_SHIFT_CLOSED') {
          setVoidError(t.expenses.errShiftClosed)
          void refreshShiftAndRates()
        } else if (error.code === 'ALREADY_VOIDED') {
          setVoidError(t.expenses.errAlreadyVoided)
          void loadExpenses(applied)
        } else {
          setVoidError(t.expenses.errVoid)
        }
        setVoidKey(newClientRequestId())
      } else {
        setVoidError(t.expenses.errVoid)
      }
    } finally {
      setVoiding(false)
    }
  }

  // ---- Summary of applied range (active rows only) ---------------------
  const summary = useMemo(() => {
    let totalUsdCents = 0
    let cashUsdCents = 0
    let shamcashUsdCents = 0
    let count = 0
    for (const expense of expenses) {
      if (expense.voidedAt !== null) continue
      totalUsdCents += expense.amountUsdCents
      if (expense.paymentMethod === 'shamcash') shamcashUsdCents += expense.amountUsdCents
      else cashUsdCents += expense.amountUsdCents
      count += 1
    }
    return { totalUsdCents, cashUsdCents, shamcashUsdCents, count }
  }, [expenses])

  const submitDisabled =
    submitting ||
    shiftLoading ||
    openShift === null ||
    parsedAmount.reason !== null ||
    parsedAmount.minor === null ||
    parsedAmount.minor <= 0 ||
    (currency !== 'USD' && selectedRate === null)

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <PageHeader
        title={t.expenses.title}
        subtitle={t.expenses.subtitle}
        actions={
          <Button
            variant="secondary"
            onClick={() => {
              void refreshShiftAndRates()
              void loadExpenses(applied)
            }}
          >
            <span aria-hidden="true">↻</span>
            {t.expenses.refresh}
          </Button>
        }
      />

      {!shiftLoading && openShift === null ? (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
        >
          <div>
            <p className="font-semibold">{t.expenses.noOpenShift}</p>
            <p className="text-xs text-amber-700">{t.expenses.noOpenShiftHint}</p>
          </div>
        </div>
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
        {/* New expense form ------------------------------------------------ */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card lg:p-5">
          <div className="flex items-start justify-between gap-2">
            <h2 className="text-base font-semibold text-ink">{t.expenses.newTitle}</h2>
            {openShift ? (
              <Badge tone="success">
                {t.expenses.openShiftOn} · {formatBusinessDate(openShift.businessDate, lang)}
              </Badge>
            ) : null}
          </div>
          <p className="rounded-lg bg-canvas px-3 py-2 text-xs leading-relaxed text-slate-500">
            {t.expenses.shiftHint}
          </p>

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.checkout.currency}</span>
              <div className="flex gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label={t.checkout.currency}>
                {CURRENCIES.map((code) => {
                  const active = currency === code
                  return (
                    <button
                      key={code}
                      type="button"
                      aria-pressed={active}
                      disabled={submitting}
                      onClick={() => {
                        if (currency === code) return
                        setCurrency(code)
                        setAmountText('')
                        setFormError(null)
                        resetFormForNext()
                      }}
                      className={`min-h-8 flex-1 rounded-md px-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60 ${
                        active
                          ? 'bg-card text-ink shadow-sm ring-1 ring-slate-900/5'
                          : 'text-slate-600 hover:text-ink'
                      }`}
                    >
                      {code}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="expense-amount" className="block text-xs font-medium text-slate-600">
                {t.expenses.amount} <span className="text-slate-400">({currency})</span>
              </label>
              <input
                id="expense-amount"
                inputMode="decimal"
                autoComplete="off"
                dir="ltr"
                value={amountText}
                disabled={submitting || openShift === null}
                onChange={(event) => {
                  setAmountText(event.target.value)
                  setFormError(null)
                  setSuccessMessage(null)
                  resetFormForNext()
                }}
                placeholder={currency === 'SYP' ? '0' : '0.00'}
                aria-invalid={parsedAmount.reason !== null}
                className={`${INPUT_CLASS} text-lg font-semibold ${
                  parsedAmount.reason !== null
                    ? 'border-rose-300 focus:border-rose-400 focus:ring-rose-500/30'
                    : ''
                }`}
              />
              <p className="text-xs text-slate-500">{t.expenses.amountHint}</p>
              {parsedAmount.reason !== null ? (
                <p className="text-xs text-rose-600">
                  {parsedAmount.reason === 'digits'
                    ? t.checkout.errDecimals
                    : t.expenses.errAmount}
                </p>
              ) : currency !== 'USD' ? (
                <p className="text-xs text-slate-500">
                  {t.expenses.usdEquivalent}:{' '}
                  <span className="font-medium tabular-nums text-slate-700">
                    {usdPreviewCents !== null
                      ? formatUsdCents(usdPreviewCents, lang)
                      : '—'}
                  </span>
                </p>
              ) : null}
              {showNoRate ? (
                <div className="space-y-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 ring-1 ring-inset ring-amber-600/20">
                  <p>{t.expenses.rateMissing}</p>
                  <button
                    type="button"
                    onClick={() => void refreshShiftAndRates()}
                    className="font-semibold underline-offset-2 hover:underline"
                  >
                    {t.expenses.refreshRates}
                  </button>
                </div>
              ) : null}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="expense-category" className="block text-xs font-medium text-slate-600">
                  {t.expenses.category}
                </label>
                <select
                  id="expense-category"
                  value={category}
                  disabled={submitting}
                  onChange={(event) => {
                    setCategory(event.target.value as ExpenseCategory)
                    resetFormForNext()
                  }}
                  className={INPUT_CLASS}
                >
                  {EXPENSE_CATEGORIES.map((value) => (
                    <option key={value} value={value}>
                      {categoryLabel(t, value)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-600">
                  {t.expenses.paymentMethod}
                </span>
                <div className="flex gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label={t.expenses.paymentMethod}>
                  {(['cash', 'shamcash'] as const).map((method) => {
                    const active = paymentMethod === method
                    return (
                      <button
                        key={method}
                        type="button"
                        aria-pressed={active}
                        disabled={submitting}
                        onClick={() => {
                          setPaymentMethod(method)
                          resetFormForNext()
                        }}
                        className={`min-h-8 flex-1 rounded-md px-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60 ${
                          active
                            ? 'bg-card text-ink shadow-sm ring-1 ring-slate-900/5'
                            : 'text-slate-600 hover:text-ink'
                        }`}
                      >
                        {method === 'cash' ? t.expenses.cash : t.expenses.shamcash}
                      </button>
                    )
                  })}
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="expense-note" className="block text-xs font-medium text-slate-600">
                {t.expenses.note}
              </label>
              <input
                id="expense-note"
                value={note}
                maxLength={500}
                disabled={submitting}
                onChange={(event) => {
                  setNote(event.target.value)
                  resetFormForNext()
                }}
                placeholder={t.expenses.notePlaceholder}
                className={INPUT_CLASS}
              />
            </div>

            {formError ? (
              <p role="alert" className="text-sm text-rose-600">
                {formError}
              </p>
            ) : null}
            {successMessage ? (
              <p role="status" className="text-sm text-emerald-700">
                {successMessage}
              </p>
            ) : null}

            <Button type="submit" disabled={submitDisabled} className="h-10 w-full">
              {submitting ? t.expenses.submitting : t.expenses.submit}
            </Button>
          </form>
        </section>

        {/* History + summary ---------------------------------------------- */}
        <section className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
              <p className="text-[11px] font-medium text-slate-500">{t.expenses.totalUsd}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-ink">
                {formatUsdCents(summary.totalUsdCents, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
              <p className="text-[11px] font-medium text-slate-500">{t.expenses.countLabel}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-ink">{summary.count}</p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
              <p className="text-[11px] font-medium text-slate-500">{t.expenses.cashTotalUsd}</p>
              <p className="mt-1 text-base font-semibold tabular-nums text-ink">
                {formatUsdCents(summary.cashUsdCents, lang)}
              </p>
            </div>
            <div className="rounded-xl border border-border bg-card p-3.5 shadow-card">
              <p className="text-[11px] font-medium text-slate-500">
                {t.expenses.shamcashTotalUsd}
              </p>
              <p className="mt-1 text-base font-semibold tabular-nums text-ink">
                {formatUsdCents(summary.shamcashUsdCents, lang)}
              </p>
            </div>
          </div>

          <div className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
            <div className="flex flex-wrap items-end gap-2 border-b border-border p-4">
              <h2 className="me-auto text-base font-semibold text-ink">{t.expenses.listTitle}</h2>
              <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-500">
                {t.expenses.from}
                <input
                  type="date"
                  value={fromDraft}
                  onChange={(event) => setFromDraft(event.target.value)}
                  className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </label>
              <label className="flex flex-col gap-1 text-[11px] font-medium text-slate-500">
                {t.expenses.to}
                <input
                  type="date"
                  value={toDraft}
                  onChange={(event) => setToDraft(event.target.value)}
                  className="rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
                />
              </label>
              <Button
                variant="secondary"
                className="min-h-9 px-3 py-1.5 text-xs"
                onClick={() => setApplied({ from: fromDraft, to: toDraft })}
              >
                {t.expenses.apply}
              </Button>
            </div>

            {listError ? (
              <p role="alert" className="px-4 py-3 text-sm text-rose-600">
                {listError}
              </p>
            ) : listLoading ? (
              <div className="space-y-2 p-4">
                {Array.from({ length: 4 }, (_, index) => (
                  <div key={index} className="h-16 animate-pulse rounded-lg bg-slate-100" />
                ))}
              </div>
            ) : expenses.length === 0 ? (
              <div className="px-4 py-12 text-center">
                <p className="text-sm font-medium text-slate-500">{t.expenses.empty}</p>
                <p className="mt-1 text-xs text-slate-400">{t.expenses.emptyHint}</p>
              </div>
            ) : (
              <ul className="divide-y divide-border">
                {expenses.map((expense) => {
                  const voided = expense.voidedAt !== null
                  const canVoid = !voided && openShift !== null && openShift.id === expense.shiftId
                  return (
                    <li
                      key={expense.id}
                      className={`flex flex-wrap items-start gap-3 px-4 py-3 transition-colors ${
                        voided ? 'bg-canvas/60 opacity-60' : 'hover:bg-canvas/40'
                      }`}
                    >
                      <span
                        className={`mt-0.5 grid h-9 w-9 shrink-0 place-items-center rounded-lg ring-1 ring-inset ${
                          voided
                            ? 'bg-slate-100 text-slate-400 ring-slate-200'
                            : 'bg-primary/10 text-primary ring-primary/15'
                        }`}
                      >
                        <Icon name="expenses" className="h-4 w-4" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-medium text-ink">
                            {categoryLabel(t, expense.category)}
                          </span>
                          <Badge tone={expense.paymentMethod === 'shamcash' ? 'warning' : 'neutral'}>
                            {expense.paymentMethod === 'shamcash'
                              ? t.expenses.shamcash
                              : t.expenses.cash}
                          </Badge>
                          {voided ? <Badge tone="danger">{t.expenses.voided}</Badge> : null}
                        </div>
                        {expense.note ? (
                          <p className="mt-0.5 line-clamp-2 text-xs text-slate-500">
                            {expense.note}
                          </p>
                        ) : null}
                        <p className="mt-1 text-[11px] text-slate-400">
                          <span className="tabular-nums">
                            {formatBusinessDate(expense.businessDate, lang)}
                          </span>
                          {expense.actor ? ` · ${expense.actor}` : ''}
                          {voided && expense.voidReason
                            ? ` · ${t.expenses.voidedReason}: ${expense.voidReason}`
                            : ''}
                        </p>
                      </div>
                      <div className="shrink-0 text-end">
                        <p className="text-sm font-semibold tabular-nums text-ink">
                          {formatMoneyMinor(expense.amountMinor, expense.currency, lang)}
                        </p>
                        {expense.currency !== 'USD' ? (
                          <p className="text-[11px] tabular-nums text-slate-500">
                            ≈ {formatUsdCents(expense.amountUsdCents, lang)}
                          </p>
                        ) : null}
                        {!voided ? (
                          <button
                            type="button"
                            onClick={() => openVoid(expense)}
                            disabled={!canVoid}
                            title={canVoid ? t.expenses.voidAction : t.expenses.closedShiftHint}
                            className="mt-1 text-xs font-medium text-rose-600 underline-offset-2 hover:underline disabled:cursor-not-allowed disabled:text-slate-300 disabled:no-underline"
                          >
                            {t.expenses.voidAction}
                          </button>
                        ) : null}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </section>
      </div>

      {/* Void confirmation dialog ------------------------------------------ */}
      {voidTarget ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
          role="alertdialog"
          aria-modal="true"
          aria-label={t.expenses.voidTitle}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeVoid()
          }}
        >
          <div className="w-full max-w-sm animate-dialog-in space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-ink">{t.expenses.voidTitle}</h3>
                <p className="mt-1 text-sm text-slate-500">{t.expenses.voidBody}</p>
              </div>
              <IconButton
                aria-label={t.expenses.cancel}
                onClick={closeVoid}
                disabled={voiding}
              >
                <Icon name="close" className="h-4 w-4" />
              </IconButton>
            </div>
            <dl className="space-y-1.5 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.expenses.category}</dt>
                <dd className="font-medium text-ink">
                  {categoryLabel(t, voidTarget.category)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.expenses.amount}</dt>
                <dd className="font-semibold tabular-nums text-ink">
                  {formatMoneyMinor(voidTarget.amountMinor, voidTarget.currency, lang)}
                </dd>
              </div>
              {voidTarget.currency !== 'USD' ? (
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-slate-600">{t.expenses.usdEquivalent}</dt>
                  <dd className="tabular-nums text-slate-600">
                    {formatUsdCents(voidTarget.amountUsdCents, lang)}
                  </dd>
                </div>
              ) : null}
            </dl>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.expenses.voidReason}</span>
              <input
                value={voidReason}
                maxLength={200}
                disabled={voiding}
                onChange={(event) => setVoidReason(event.target.value)}
                placeholder={t.expenses.voidReasonPlaceholder}
                className={INPUT_CLASS}
                autoFocus
              />
            </label>
            {voidError ? (
              <p role="alert" className="text-sm text-rose-600">
                {voidError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button variant="secondary" onClick={closeVoid} disabled={voiding}>
                {t.expenses.cancel}
              </Button>
              <Button variant="danger" onClick={() => void confirmVoid()} disabled={voiding}>
                {voiding ? t.expenses.voiding : t.expenses.confirmVoid}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
