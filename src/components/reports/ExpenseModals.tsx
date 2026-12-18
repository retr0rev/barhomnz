/**
 * Expense modals used by the Reports overview:
 * - AddExpenseModal: records a drawer expense (needs an open shift, amount in
 *   USD/TL/SYP, live USD preview at today's rate).
 * - VoidExpenseModal: soft-voids an expense from its open shift with an
 *   optional reason.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ReceiptText, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import type {
  CurrencyCode,
  ExpenseCategory,
  ExpenseDto,
  PaymentMethod,
  ShiftDto,
} from '../../../shared/types'
import {
  ApiRequestError,
  expensesApi,
  fetchCurrentShift,
  fetchRates,
  newClientRequestId,
  type RatesResponse,
} from '../../lib/api'
import {
  CURRENCY_META,
  EXPENSE_CATEGORIES,
  EXPENSE_CATEGORY_LABELS,
  SALE_PAYMENT_METHOD_LABELS,
  type Bi,
} from '../../lib/constants'
import { convertCurrencyMinorToUsdCents } from '../../lib/rates'
import { formatBusinessDate, formatMoney, parseMoneyInput } from '../../lib/format'
import { navigate } from '../../lib/router'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import reportsStrings from '../../i18n/v2/reports'
import { Button, Field, Input, Modal, Segmented, Select, Textarea } from '../kit'

const CURRENCIES: readonly CurrencyCode[] = ['USD', 'TL', 'SYP']
const EXPENSE_METHODS: readonly PaymentMethod[] = ['cash', 'shamcash']

function expenseCategoryLabel(category: string, lang: 'ar' | 'en'): string {
  const pair =
    (EXPENSE_CATEGORY_LABELS as Record<string, Bi | undefined>)[category] ??
    EXPENSE_CATEGORY_LABELS.other
  return tr(pair, lang)
}

export function AddExpenseModal({
  open,
  onClose,
  onSaved,
}: {
  open: boolean
  onClose: () => void
  onSaved: () => Promise<void> | void
}) {
  const { lang } = useI18n()
  const strings = tr(reportsStrings, lang)
  const s = strings.expense

  const [category, setCategory] = useState<ExpenseCategory>('rent')
  const [amountStr, setAmountStr] = useState('')
  const [currency, setCurrency] = useState<CurrencyCode>('USD')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [note, setNote] = useState('')
  const [requestId, setRequestId] = useState(() => newClientRequestId())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [shift, setShift] = useState<ShiftDto | null>(null)
  const [shiftLoading, setShiftLoading] = useState(true)
  const [rates, setRates] = useState<RatesResponse['rates'] | null>(null)
  const [ratesLoading, setRatesLoading] = useState(true)

  const loadContext = useCallback(async () => {
    setShiftLoading(true)
    setRatesLoading(true)
    const [shiftResult, ratesResult] = await Promise.allSettled([
      fetchCurrentShift(),
      fetchRates(),
    ])
    setShift(shiftResult.status === 'fulfilled' ? shiftResult.value.open : null)
    setRates(ratesResult.status === 'fulfilled' ? ratesResult.value.rates : null)
    setShiftLoading(false)
    setRatesLoading(false)
  }, [])

  useEffect(() => {
    if (!open) return
    setCategory('rent')
    setAmountStr('')
    setCurrency('USD')
    setPaymentMethod('cash')
    setNote('')
    setRequestId(newClientRequestId())
    setError(null)
    setSaving(false)
    void loadContext()
  }, [open, loadContext])

  const noShift = !shiftLoading && shift === null
  const selectedRate = currency === 'USD' ? null : (rates?.[currency] ?? null)
  const rateMissing = !ratesLoading && currency !== 'USD' && selectedRate === null

  const parsed = useMemo(() => {
    if (amountStr.trim() === '') return { minor: null as number | null, invalid: false }
    const minor = parseMoneyInput(amountStr, currency)
    return Number.isFinite(minor) && minor > 0
      ? { minor, invalid: false }
      : { minor: null, invalid: true }
  }, [amountStr, currency])

  const usdPreview = useMemo(() => {
    if (parsed.minor === null) return null
    if (currency === 'USD') return parsed.minor
    if (!selectedRate) return null
    try {
      return convertCurrencyMinorToUsdCents(parsed.minor, currency, selectedRate)
    } catch {
      return null
    }
  }, [parsed.minor, currency, selectedRate])

  const touch = () => {
    setError(null)
    setRequestId(newClientRequestId())
  }

  const submit = async () => {
    if (saving) return
    setError(null)
    if (noShift) {
      setError(s.errors.noShift)
      return
    }
    if (parsed.invalid || parsed.minor === null) {
      setError(s.errors.amountInvalid)
      return
    }
    const trimmedNote = note.trim()
    if (!trimmedNote) {
      setError(s.errors.noteRequired)
      return
    }
    if (trimmedNote.length > 500) {
      setError(s.errors.noteTooLong)
      return
    }
    if (currency !== 'USD' && !selectedRate) {
      setError(s.errors.rateNotSet)
      return
    }
    setSaving(true)
    try {
      await expensesApi.create({
        clientRequestId: requestId,
        category,
        amountMinor: parsed.minor,
        currency,
        paymentMethod,
        note: trimmedNote,
      })
      toast.success(s.saved)
      await onSaved()
      onClose()
    } catch (err) {
      if (err instanceof ApiRequestError) {
        let message = s.errors.generic
        if (err.code === 'NO_OPEN_SHIFT') {
          message = s.errors.noShift
          setShift(null)
        } else if (err.code === 'RATE_NOT_SET') {
          message = s.errors.rateNotSet
          void loadContext()
        } else if (err.code === 'AMOUNT_TOO_SMALL') {
          message = s.errors.amountTooSmall
        } else if (err.code === 'VALIDATION_ERROR') {
          message = s.errors.validation
        }
        setError(message)
        toast.error(message)
        // Definitive 4xx rejection: nothing was posted, next attempt is a new intent.
        setRequestId(newClientRequestId())
      } else {
        // Ambiguous transport failure: keep the same key so a retry cannot double-post.
        setError(s.errors.generic)
        toast.error(s.errors.generic)
      }
    } finally {
      setSaving(false)
    }
  }

  const amountError = rateMissing ? fill(s.rateMissing, { currency }) : null
  const amountHint =
    currency !== 'USD'
      ? `${s.usdEquivalent}: ${usdPreview !== null ? formatMoney(usdPreview, 'USD', lang) : '—'}`
      : s.amountHint

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={s.title}
      description={s.description}
      icon={<ReceiptText className="size-5" />}
      size="md"
      dismissible={!saving}
      closeLabel={s.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.cancel}
          </Button>
          <Button
            onClick={() => void submit()}
            loading={saving}
            disabled={saving || shiftLoading || ratesLoading || noShift || rateMissing}
          >
            {saving ? s.saving : s.submit}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {shiftLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 rounded-xl border border-line bg-surface-2 px-3.5 py-2.5 text-[12px] text-muted"
          >
            <span
              className="size-4 shrink-0 animate-spin rounded-full border-2 border-line border-t-brand"
              aria-hidden="true"
            />
            {s.shiftLoading}
          </div>
        ) : noShift ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger-soft px-3.5 py-3 text-[12.5px] leading-5 text-danger"
          >
            <div className="flex min-w-0 items-start gap-2">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <div className="min-w-0">
                <p className="font-semibold">{s.noShiftTitle}</p>
                <p className="mt-0.5 text-[12px] opacity-90">{s.noShiftDesc}</p>
              </div>
            </div>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                onClose()
                navigate('shifts')
              }}
            >
              {s.goShifts}
            </Button>
          </div>
        ) : shift ? (
          <div className="flex items-center gap-2 rounded-xl border border-success/30 bg-success-soft px-3.5 py-2 text-[12px] text-success">
            <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
            {fill(s.openShiftOn, { date: formatBusinessDate(shift.businessDate, lang) })}
          </div>
        ) : null}

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label={s.category} required htmlFor="expense-category">
            <Select
              id="expense-category"
              value={category}
              disabled={saving}
              onChange={(event) => {
                setCategory(event.target.value as ExpenseCategory)
                touch()
              }}
            >
              {EXPENSE_CATEGORIES.map((item) => (
                <option key={item.id} value={item.id}>
                  {tr(item.label, lang)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={s.paymentMethod} required htmlFor="expense-method">
            <Select
              id="expense-method"
              value={paymentMethod}
              disabled={saving}
              onChange={(event) => {
                setPaymentMethod(event.target.value as PaymentMethod)
                touch()
              }}
            >
              {EXPENSE_METHODS.map((method) => (
                <option key={method} value={method}>
                  {tr(SALE_PAYMENT_METHOD_LABELS[method], lang)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={s.currency}>
            <Segmented
              fullWidth
              value={currency}
              onChange={(next) => {
                if (next === currency) return
                setCurrency(next)
                setAmountStr('')
                touch()
              }}
              options={CURRENCIES.map((code) => ({
                value: code,
                label: <span dir="ltr">{code}</span>,
                title: tr(CURRENCY_META[code].name, lang),
              }))}
            />
          </Field>

          <Field
            label={`${s.amount} (${currency})`}
            required
            htmlFor="expense-amount"
            hint={amountHint}
            error={amountError}
          >
            <Input
              id="expense-amount"
              data-autofocus
              inputMode="decimal"
              autoComplete="off"
              dir="ltr"
              disabled={saving}
              invalid={parsed.invalid}
              value={amountStr}
              onChange={(event) => {
                setAmountStr(event.target.value)
                touch()
              }}
              placeholder={currency === 'SYP' ? '0' : '0.00'}
              leading={
                <span className="text-[12px] text-muted">{CURRENCY_META[currency].symbol}</span>
              }
              className="num"
            />
          </Field>

          <Field
            label={s.note}
            required
            htmlFor="expense-note"
            className="sm:col-span-2"
            hint={`${note.length} / 500`}
          >
            <Textarea
              id="expense-note"
              rows={3}
              maxLength={500}
              disabled={saving}
              value={note}
              onChange={(event) => {
                setNote(event.target.value)
                touch()
              }}
              placeholder={s.notePlaceholder}
            />
          </Field>
        </div>

        {error ? (
          <p
            role="alert"
            className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger"
          >
            {error}
          </p>
        ) : null}
      </div>
    </Modal>
  )
}

export function VoidExpenseModal({
  expense,
  onClose,
  onVoided,
}: {
  expense: ExpenseDto | null
  onClose: () => void
  onVoided: () => Promise<void> | void
}) {
  const { lang } = useI18n()
  const strings = tr(reportsStrings, lang)
  const s = strings.void

  const [reason, setReason] = useState('')
  const [requestId, setRequestId] = useState(() => newClientRequestId())
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const expenseId = expense?.id ?? null
  useEffect(() => {
    if (expenseId === null) return
    setReason('')
    setRequestId(newClientRequestId())
    setError(null)
    setSaving(false)
  }, [expenseId])

  const confirm = async () => {
    if (!expense || saving) return
    setSaving(true)
    setError(null)
    try {
      await expensesApi.voidExpense(expense.id, {
        clientRequestId: requestId,
        reason: reason.trim() || null,
      })
      toast.success(s.success)
      await onVoided()
      onClose()
    } catch (err) {
      if (err instanceof ApiRequestError) {
        let message = s.errors.generic
        if (err.code === 'EXPENSE_SHIFT_CLOSED') {
          message = s.errors.shiftClosed
        } else if (err.code === 'ALREADY_VOIDED') {
          message = s.errors.alreadyVoided
          // The row is already gone from the live list; refresh behind the dialog.
          void onVoided()
        }
        setError(message)
        toast.error(message)
        setRequestId(newClientRequestId())
      } else {
        setError(s.errors.generic)
        toast.error(s.errors.generic)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      open={expense !== null}
      onClose={onClose}
      title={s.title}
      description={s.description}
      icon={<TriangleAlert className="size-5" />}
      size="sm"
      dismissible={!saving}
      closeLabel={s.cancel}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.cancel}
          </Button>
          <Button variant="danger" onClick={() => void confirm()} loading={saving}>
            {saving ? s.confirming : s.confirm}
          </Button>
        </>
      }
    >
      {expense ? (
        <div className="space-y-4">
          <dl className="space-y-1.5 rounded-xl border border-line bg-surface-2 px-4 py-3 text-[12.5px]">
            <div className="flex items-center justify-between gap-3">
              <dt className="text-muted">{strings.expense.category}</dt>
              <dd className="font-medium text-ink">
                {expenseCategoryLabel(expense.category, lang)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="text-muted">{strings.expense.amount}</dt>
              <dd className="num font-semibold text-ink">
                {formatMoney(expense.amountMinor, expense.currency, lang)}
              </dd>
            </div>
            {expense.currency !== 'USD' ? (
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">{strings.expense.usdEquivalent}</dt>
                <dd className="num text-ink">
                  {formatMoney(expense.amountUsdCents, 'USD', lang)}
                </dd>
              </div>
            ) : null}
            {expense.note ? (
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted">{strings.expense.note}</dt>
                <dd className="text-end text-ink">{expense.note}</dd>
              </div>
            ) : null}
          </dl>

          <Field label={s.reason} htmlFor="void-expense-reason">
            <Input
              id="void-expense-reason"
              data-autofocus
              value={reason}
              maxLength={200}
              disabled={saving}
              onChange={(event) => {
                setReason(event.target.value)
                setError(null)
              }}
              placeholder={s.reasonPlaceholder}
            />
          </Field>

          {error ? (
            <p
              role="alert"
              className="rounded-xl border border-danger/30 bg-danger-soft px-3 py-2 text-[12px] text-danger"
            >
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Modal>
  )
}
