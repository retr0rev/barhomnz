/**
 * POS payment modal (Barhomnz 2.0).
 *
 * Single-method grid (cash / ShamCash / card / wallet) plus split payments
 * (cash / ShamCash / card / wallet).
 * Builds the v2 `SaleCreateInput` (`payments[]`, discount, note, currency)
 * with legacy `paymentMethod` fields kept for single cash/shamcash.
 *
 * Idempotency / ambiguous-failure lifecycle:
 * - a `clientRequestId` is generated lazily on the first submit and frozen
 *   together with the exact payload;
 * - an ambiguous failure (network / 5xx / unknown — `isAmbiguousSaleError`)
 *   locks the form behind a retry/discard panel; retry resends the frozen
 *   payload with the same key, discard is a deliberate two-step action;
 * - `409 DUPLICATE_SHAMCASH` opens a confirm dialog with the earlier sale
 *   info; confirming resends the same frozen payload + key with
 *   `acknowledgeDuplicateShamcash: true`;
 * - after any definitive 4xx rejection (or any edit) the key is reset so the
 *   next submit is a new intent.
 */
import { useEffect, useRef, useState } from 'react'
import {
  CircleAlert,
  CircleCheck,
  Plus,
  RotateCw,
  Trash2,
  Wallet,
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  CurrencyCode,
  ProductUnit,
  SalePaymentMethod,
} from '../../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  salesApi,
  type SaleCreateInput,
  type SaleDtoV2,
  type SalePaymentInput,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import type { CartTotals } from '../../lib/saleCalc'
import { formatRateDisplay, type RateInput } from '../../lib/rates'
import {
  parseDuplicateEarlier,
  rateUnits,
  saleErrorStringKey,
  type DuplicateEarlier,
} from '../../lib/cartV2'
import {
  CURRENCY_META,
  PAYMENT_ICONS,
  SALE_PAYMENT_METHOD_LABELS,
  quickCashOptions,
} from '../../lib/constants'
import {
  formatBusinessDate,
  formatItemCount,
  formatMoney,
  formatQty,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { cn } from '../../lib/cn'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Button } from '../kit/Button'
import { ConfirmDialog } from '../kit/ConfirmDialog'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Textarea } from '../kit/Textarea'

type SingleMethod = 'cash' | 'shamcash' | 'card' | 'wallet'

const SINGLE_METHODS: readonly SingleMethod[] = ['cash', 'shamcash', 'card', 'wallet']

interface SplitRow {
  key: string
  method: SalePaymentMethod
  amountStr: string
  receipt: string
}

interface ComputedRow extends SplitRow {
  amount: number
  valid: boolean
  error?: string
}

export interface PaymentModalLine {
  productId: number
  qty: number
  unit: ProductUnit
  unitPriceMinor: number
}

export interface PaymentModalProps {
  open: boolean
  onClose: () => void
  lines: PaymentModalLine[]
  totals: CartTotals
  currency: CurrencyCode
  /** Today's rate for the payment currency (`null` for USD). */
  rate: RateInput
  note: string
  onNoteChange: (note: string) => void
  onSuccess: (sale: SaleDtoV2) => void
  /** Notified for server error codes so the page can refresh stale data. */
  onErrorCode?: (code: string) => void
}

function newRowKey(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`
  }
}

export function PaymentModal({
  open,
  onClose,
  lines,
  totals,
  currency,
  rate,
  note,
  onNoteChange,
  onSuccess,
  onErrorCode,
}: PaymentModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)

  const [mode, setMode] = useState<'single' | 'split'>('single')
  const [singleMethod, setSingleMethod] = useState<SingleMethod>('cash')
  const [cashReceived, setCashReceived] = useState('')
  const [shamcashReceipt, setShamcashReceipt] = useState('')
  const [rows, setRows] = useState<SplitRow[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [duplicateEarlier, setDuplicateEarlier] = useState<DuplicateEarlier | null>(null)
  const [pendingUnknown, setPendingUnknown] = useState(false)
  const [discardArmed, setDiscardArmed] = useState(false)

  const clientRequestIdRef = useRef<string | null>(null)
  const frozenRef = useRef<SaleCreateInput | null>(null)
  const signatureRef = useRef('')

  // Reset every input / idempotency reference each time the modal opens.
  useEffect(() => {
    if (!open) return
    setMode('single')
    setSingleMethod('cash')
    setCashReceived('')
    setShamcashReceipt('')
    setRows([])
    setSubmitting(false)
    setError(null)
    setDuplicateEarlier(null)
    setPendingUnknown(false)
    setDiscardArmed(false)
    clientRequestIdRef.current = null
    frozenRef.current = null
  }, [open])

  const total = totals.totalDueMinor
  const symbol = CURRENCY_META[currency].symbol
  const rateText = rateUnits(rate)
  const baseTotalUsd = totals.netUsdCents

  /* ----------------------------- single ----------------------------- */

  const singleTender = parseMoneyInput(cashReceived, currency)
  const singleTenderFinite = Number.isFinite(singleTender)
  const singleTenderValid = singleTenderFinite && singleTender >= total
  const receiptTrimmed = shamcashReceipt.trim()

  const singleValid =
    total > 0 &&
    (singleMethod === 'cash'
      ? singleTenderValid
      : singleMethod === 'shamcash'
        ? receiptTrimmed !== ''
        : true)

  /* ------------------------------ split ----------------------------- */

  const computeRow = (row: SplitRow): ComputedRow => {
    const amt = parseMoneyInput(row.amountStr, currency)
    if (!Number.isFinite(amt) || amt < 0) {
      return { ...row, amount: 0, valid: false, error: s.payment.rowErrAmount }
    }
    if (amt === 0) {
      // Zero rows are ignored at submit; do not flag the receipt.
      return { ...row, amount: 0, valid: true }
    }
    if (row.method === 'shamcash' && row.receipt.trim() === '') {
      return { ...row, amount: 0, valid: false, error: s.payment.rowErrReceipt }
    }
    return { ...row, amount: amt, valid: true }
  }

  const computedRows = rows.map(computeRow)
  const paidTotal = computedRows.reduce((sum, row) => sum + (row.valid ? row.amount : 0), 0)
  const nonCashTotal = computedRows.reduce(
    (sum, row) => (row.method === 'cash' ? sum : sum + (row.valid ? row.amount : 0)),
    0,
  )
  const cashTotal = computedRows.reduce(
    (sum, row) => (row.method === 'cash' ? sum + (row.valid ? row.amount : 0) : sum),
    0,
  )
  const remaining = Math.max(0, total - paidTotal)
  const change = Math.max(0, paidTotal - total)

  const splitValid =
    total > 0 &&
    computedRows.length > 0 &&
    computedRows.every((row) => row.valid) &&
    computedRows.some((row) => row.valid && row.amount > 0) &&
    nonCashTotal <= total &&
    paidTotal >= total &&
    change <= cashTotal

  const canSubmit = !submitting && !pendingUnknown && (mode === 'single' ? singleValid : splitValid)

  /* --------------------------- status text -------------------------- */

  let statusMessage: string | null = null
  let statusTone: 'muted' | 'danger' | 'success' = 'muted'

  if (total <= 0) {
    statusMessage = s.payment.zeroTotalMessage
    statusTone = 'danger'
  } else if (mode === 'split') {
    const badRow = computedRows.find((row) => !row.valid)
    if (badRow) {
      statusMessage = badRow.error ?? s.payment.splitErrRowInvalid
      statusTone = 'danger'
    } else if (computedRows.every((row) => row.amount === 0)) {
      statusMessage = s.payment.splitErrNoRows
      statusTone = 'danger'
    } else if (nonCashTotal > total) {
      statusMessage = s.payment.splitErrNonCashExceeds
      statusTone = 'danger'
    } else if (paidTotal < total) {
      statusMessage = fill(s.payment.splitRemaining, {
        amount: formatMoney(remaining, currency, lang),
      })
      statusTone = 'muted'
    } else if (change > cashTotal) {
      statusMessage = s.payment.splitErrChangeExceedsCash
      statusTone = 'danger'
    } else if (change > 0) {
      statusMessage = fill(s.payment.changeDue, {
        amount: formatMoney(change, currency, lang),
      })
      statusTone = 'success'
    } else {
      statusMessage = s.payment.ready
      statusTone = 'success'
    }
  } else if (singleMethod === 'cash') {
    if (cashReceived.trim() === '') {
      statusMessage = s.payment.cashEmptyHint
      statusTone = 'muted'
    } else if (!singleTenderFinite) {
      statusMessage = s.payment.rowErrAmount
      statusTone = 'danger'
    } else if (singleTender < total) {
      statusMessage = fill(s.payment.cashInsufficient, {
        amount: formatMoney(total - singleTender, currency, lang),
      })
      statusTone = 'danger'
    } else if (singleTender > total) {
      statusMessage = fill(s.payment.changeDue, {
        amount: formatMoney(singleTender - total, currency, lang),
      })
      statusTone = 'success'
    } else {
      statusMessage = s.payment.ready
      statusTone = 'success'
    }
  } else if (singleMethod === 'shamcash' && receiptTrimmed === '') {
    statusMessage = s.payment.shamcashReceiptRequired
    statusTone = 'muted'
  } else {
    statusMessage = s.payment.ready
    statusTone = 'success'
  }

  /* ------------------------- idempotency key ------------------------ */

  const formSignature = JSON.stringify({
    mode,
    singleMethod,
    cashReceived,
    shamcashReceipt,
    note,
    total,
    currency,
    rows: rows.map((row) => [row.method, row.amountStr, row.receipt]),
  })

  useEffect(() => {
    if (signatureRef.current === formSignature) return
    signatureRef.current = formSignature
    if (submitting || pendingUnknown) return
    clientRequestIdRef.current = null
    frozenRef.current = null
    setDuplicateEarlier(null)
    setDiscardArmed(false)
    setError(null)
  }, [formSignature, submitting, pendingUnknown])

  /* ----------------------------- actions ---------------------------- */

  const enterSplit = () => {
    setError(null)
    setMode('split')
    setRows([
      {
        key: newRowKey(),
        method: 'cash',
        amountStr: toMajorInput(total, currency),
        receipt: '',
      },
    ])
  }

  const addRow = () => {
    const paid = computedRows.reduce((sum, row) => sum + (row.valid ? row.amount : 0), 0)
    const rem = Math.max(0, total - paid)
    setRows((previous) => [
      ...previous,
      {
        key: newRowKey(),
        method: rem > 0 ? 'card' : 'cash',
        amountStr: toMajorInput(rem > 0 ? rem : 0, currency),
        receipt: '',
      },
    ])
  }

  const updateRow = (key: string, patch: Partial<SplitRow>) => {
    setRows((previous) => previous.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  }

  const changeRowMethod = (key: string, method: SalePaymentMethod) => {
    setRows((previous) =>
      previous.map((row) => {
        if (row.key !== key) return row
        return {
          ...row,
          method,
          receipt: method === 'shamcash' ? row.receipt : '',
        }
      }),
    )
  }

  const buildSaleInput = (
    clientRequestId: string,
    acknowledgeDuplicate: boolean,
  ): SaleCreateInput => {
    const base: SaleCreateInput = {
      clientRequestId,
      lines: lines.map((line) => ({
        productId: line.productId,
        qty: line.qty,
        unit: line.unit,
        unitPriceMinor: line.unitPriceMinor,
      })),
      paymentCurrency: currency,
      discountTotalMinor: totals.discountPaymentMinor,
      note: note.trim() ? note.trim() : null,
    }
    if (acknowledgeDuplicate) base.acknowledgeDuplicateShamcash = true

    if (mode === 'single') {
      if (singleMethod === 'cash') {
        base.payments = [{ method: 'cash', amountMinor: singleTender }]
        base.paymentMethod = 'cash'
        base.tenderedMinor = singleTender
      } else if (singleMethod === 'shamcash') {
        base.payments = [
          { method: 'shamcash', amountMinor: total, shamcashReceiptNo: receiptTrimmed },
        ]
        base.paymentMethod = 'shamcash'
        base.shamcashReceiptNo = receiptTrimmed
      } else {
        base.payments = [{ method: singleMethod, amountMinor: total }]
      }
      return base
    }

    const payments: SalePaymentInput[] = computedRows
      .filter((row) => row.valid && row.amount > 0)
      .map((row): SalePaymentInput => {
        if (row.method === 'shamcash') {
          return {
            method: 'shamcash',
            amountMinor: row.amount,
            shamcashReceiptNo: row.receipt.trim(),
          }
        }
        return { method: row.method, amountMinor: row.amount }
      })
    base.payments = payments
    return base
  }

  const runRequest = async (request: SaleCreateInput): Promise<void> => {
    setSubmitting(true)
    setPendingUnknown(false)
    setDiscardArmed(false)
    setError(null)
    try {
      const sale = await salesApi.create(request)
      clientRequestIdRef.current = null
      frozenRef.current = null
      setDuplicateEarlier(null)
      setPendingUnknown(false)
      onSuccess(sale)
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'DUPLICATE_SHAMCASH') {
        // Definitive 409: keep the frozen payload + key for the deliberate
        // "use anyway" retry (same clientRequestId + ack flag).
        setPendingUnknown(false)
        const earlier = parseDuplicateEarlier(e.details)
        if (earlier) {
          setDuplicateEarlier(earlier)
        } else {
          const message = s.errors[saleErrorStringKey(e.code)]
          setError(message)
          toast.error(message)
          onErrorCode?.(e.code)
        }
      } else if (isAmbiguousSaleError(e)) {
        // The sale may have posted: keep the exact payload + key frozen and
        // lock the form behind the retry/discard panel.
        frozenRef.current = request
        setPendingUnknown(true)
        onErrorCode?.('AMBIGUOUS')
      } else {
        // Definitive 4xx: nothing was posted; reset the key for a new intent.
        frozenRef.current = null
        clientRequestIdRef.current = null
        setPendingUnknown(false)
        const code = e instanceof ApiRequestError ? e.code : 'HTTP_ERROR'
        const message = s.errors[saleErrorStringKey(code)]
        setError(message)
        toast.error(message)
        onErrorCode?.(code)
      }
    } finally {
      setSubmitting(false)
    }
  }

  const submit = async () => {
    if (!canSubmit) return
    let request = frozenRef.current
    if (!request) {
      if (clientRequestIdRef.current === null) {
        clientRequestIdRef.current = newClientRequestId()
      }
      request = buildSaleInput(clientRequestIdRef.current, false)
      frozenRef.current = request
    }
    await runRequest(request)
  }

  const retryFrozen = () => {
    const frozen = frozenRef.current
    if (!frozen || submitting) return
    setDiscardArmed(false)
    void runRequest(frozen)
  }

  const pendingCleanup = () => {
    frozenRef.current = null
    clientRequestIdRef.current = null
    setPendingUnknown(false)
    setDiscardArmed(false)
    setError(null)
  }

  const discardFrozen = () => {
    if (submitting) return
    if (!discardArmed) {
      setDiscardArmed(true)
      return
    }
    pendingCleanup()
  }

  const cancelDuplicate = () => {
    setDuplicateEarlier(null)
    frozenRef.current = null
    clientRequestIdRef.current = null
    setError(null)
  }

  const acknowledgeDuplicateAndRetry = () => {
    const frozen = frozenRef.current
    setDuplicateEarlier(null)
    if (!frozen || submitting) return
    const acknowledged: SaleCreateInput = { ...frozen, acknowledgeDuplicateShamcash: true }
    frozenRef.current = acknowledged
    void runRequest(acknowledged)
  }

  const singleMethodLabel = (method: SalePaymentMethod): string =>
    SALE_PAYMENT_METHOD_LABELS[method][lang]

  const quickCash = quickCashOptions(currency, total)

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={s.payment.title}
        description={s.payment.description}
        icon={<Wallet className="size-5" />}
        size="lg"
        dismissible={!submitting && !pendingUnknown && duplicateEarlier === null}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={onClose}
              disabled={submitting || pendingUnknown}
            >
              {s.common.cancel}
            </Button>
            <Button
              size="md"
              onClick={() => void submit()}
              disabled={!canSubmit || submitting || pendingUnknown}
              loading={submitting}
              icon={<CircleCheck className="size-4" />}
            >
              {mode === 'split' ? s.payment.confirmSplit : s.payment.confirmPay}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          {pendingUnknown ? (
            <div
              role="alert"
              className="space-y-3 rounded-2xl border border-warning/30 bg-warning-soft p-4 text-[12.5px] leading-6 text-warning"
            >
              <div className="flex items-start gap-2.5">
                <CircleAlert className="mt-0.5 size-4 shrink-0" />
                <div>
                  <p className="font-semibold">{s.pending.title}</p>
                  <p className="mt-0.5">{s.pending.description}</p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  loading={submitting}
                  disabled={submitting}
                  icon={<RotateCw className="size-4" />}
                  onClick={retryFrozen}
                >
                  {s.pending.retry}
                </Button>
                <Button
                  size="sm"
                  variant={discardArmed ? 'danger' : 'secondary'}
                  disabled={submitting}
                  onClick={discardFrozen}
                >
                  {discardArmed ? s.pending.discardArmed : s.pending.discard}
                </Button>
              </div>
              <p className="text-[11px] opacity-80">{s.pending.discardHint}</p>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-surface-2 px-4 py-3">
            <div>
              <p className="text-[11.5px] text-muted">{s.payment.totalDue}</p>
              <p className="num font-display text-[26px] font-semibold leading-9 text-ink">
                {formatMoney(total, currency, lang)}
              </p>
              {currency !== 'USD' ? (
                <p className="num text-[11px] text-muted">
                  {fill(s.payment.usdEquivLine, {
                    amount: formatMoney(baseTotalUsd, 'USD', lang),
                  })}
                  {rateText
                    ? ` · ${fill(s.payment.rateLine, {
                        rate: formatRateDisplay(rateText, lang),
                        symbol,
                      })}`
                    : ''}
                </p>
              ) : null}
            </div>
            <div className="flex flex-col items-end gap-1 text-[11.5px] text-muted">
              <span className="num">
                {fill(s.payment.itemsUnits, {
                  items: formatItemCount(totals.itemCount, lang),
                  qty: formatQty(totals.qtyTotal, lang),
                })}
              </span>
            </div>
          </div>

          <fieldset
            disabled={submitting || pendingUnknown}
            className="m-0 min-w-0 space-y-4 border-0 p-0"
          >
            {mode === 'single' ? (
              <>
                <div>
                  <p className="mb-2 text-[12.5px] font-medium text-ink">
                    {s.payment.methodTitle}
                  </p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {SINGLE_METHODS.map((method) => {
                      const Icon = PAYMENT_ICONS[method]
                      const active = singleMethod === method
                      const label = singleMethodLabel(method)
                      return (
                        <button
                          key={method}
                          type="button"
                          aria-pressed={active}
                          onClick={() => {
                            setSingleMethod(method)
                            setError(null)
                          }}
                          className={cn(
                            'flex flex-col items-center justify-center gap-1.5 rounded-2xl border px-2 py-3 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40',
                            active
                              ? 'border-brand bg-brand-soft text-brand shadow-sm'
                              : 'border-line bg-surface text-ink hover:border-brand/30 hover:bg-surface-2',
                          )}
                        >
                          <Icon className="size-5" />
                          <span>{label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {singleMethod === 'cash' ? (
                  <div className="space-y-2.5">
                    <Field label={s.payment.cashReceivedLabel} hint={s.payment.cashReceivedHint}>
                      <Input
                        autoFocus
                        data-autofocus
                        inputMode="decimal"
                        value={cashReceived}
                        onChange={(e) => setCashReceived(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void submit()
                        }}
                        placeholder={toMajorInput(total, currency)}
                        aria-label={s.payment.cashReceivedLabel}
                        trailing={
                          <span className="text-[11px] font-medium text-muted">{symbol}</span>
                        }
                        className="num h-12 text-[18px] font-semibold"
                        invalid={
                          cashReceived.trim() !== '' &&
                          (!singleTenderFinite || singleTender < total)
                        }
                      />
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant={singleTenderFinite && singleTender === total ? 'primary' : 'secondary'}
                        size="sm"
                        onClick={() => setCashReceived(toMajorInput(total, currency))}
                      >
                        {s.payment.exact}
                      </Button>
                      {quickCash.map((amount) => (
                        <Button
                          key={amount}
                          variant={
                            singleTenderFinite && singleTender === amount
                              ? 'primary'
                              : 'secondary'
                          }
                          size="sm"
                          className="num"
                          onClick={() => setCashReceived(toMajorInput(amount, currency))}
                        >
                          {formatMoney(amount, currency, lang)}
                        </Button>
                      ))}
                    </div>
                    {cashReceived.trim() !== '' &&
                    singleTenderFinite &&
                    total > 0 &&
                    singleTender >= total ? (
                      <div className="flex items-center justify-between rounded-xl bg-success-soft px-3.5 py-2.5 text-[12.5px] text-success">
                        <span>{s.payment.changeLabel}</span>
                        <span className="num font-display text-[18px] font-semibold">
                          {formatMoney(singleTender - total, currency, lang)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : singleMethod === 'shamcash' ? (
                  <div className="space-y-2.5">
                    <Field
                      label={s.payment.shamcashReceiptLabel}
                      hint={s.payment.shamcashReceiptHint}
                    >
                      <Input
                        autoFocus
                        data-autofocus
                        value={shamcashReceipt}
                        onChange={(e) => setShamcashReceipt(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void submit()
                        }}
                        placeholder={s.payment.shamcashReceiptPlaceholder}
                        aria-label={s.payment.shamcashReceiptLabel}
                        className="num"
                      />
                    </Field>
                    <div className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-[12.5px]">
                      <span className="text-muted">{s.payment.shamcashExactNote}</span>
                      <span className="num shrink-0 font-semibold text-ink">
                        {formatMoney(total, currency, lang)}
                      </span>
                    </div>
                    {total <= 0 ? (
                      <div className="rounded-xl bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger">
                        {s.errors.zeroTotalShamcash}
                      </div>
                    ) : null}
                  </div>
                ) : singleMethod === 'card' || singleMethod === 'wallet' ? (
                  <div className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-surface-2 px-4 py-3 text-[12.5px]">
                    <span className="text-muted">
                      {fill(s.payment.cardChargeNote, {
                        method: singleMethodLabel(singleMethod),
                      })}
                    </span>
                    <span className="num shrink-0 font-semibold text-ink">
                      {formatMoney(total, currency, lang)}
                    </span>
                  </div>
                ) : null}

                <button
                  type="button"
                  onClick={enterSplit}
                  className="inline-flex items-center gap-1.5 text-[12px] font-medium text-brand transition hover:underline"
                >
                  <Plus className="size-3.5" />
                  {s.payment.enterSplit}
                </button>
              </>
            ) : (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <p className="text-[12.5px] font-medium text-ink">{s.payment.splitTitle}</p>
                  <button
                    type="button"
                    onClick={() => {
                      setMode('single')
                      setError(null)
                    }}
                    className="text-[11.5px] font-medium text-brand hover:underline"
                  >
                    {s.payment.backToSingle}
                  </button>
                </div>
                {rows.map((row) => {
                  const comp = computeRow(row)
                  const methodLabel = singleMethodLabel(row.method)
                  return (
                    <div
                      key={row.key}
                      className="rounded-2xl border border-line bg-surface-2 p-3"
                    >
                      <div className="flex items-start gap-2">
                        <div className="w-[130px] shrink-0">
                          <select
                            value={row.method}
                            onChange={(e) =>
                              changeRowMethod(row.key, e.target.value as SalePaymentMethod)
                            }
                            aria-label={s.payment.rowMethodAria}
                            className="h-10 w-full appearance-none rounded-xl border border-line bg-surface px-2.5 text-[12.5px] text-ink outline-none focus:border-brand/60 focus:ring-2 focus:ring-ring/25"
                          >
                            <option value="cash">{SALE_PAYMENT_METHOD_LABELS.cash[lang]}</option>
                            <option value="shamcash">
                              {SALE_PAYMENT_METHOD_LABELS.shamcash[lang]}
                            </option>
                            <option value="card">{SALE_PAYMENT_METHOD_LABELS.card[lang]}</option>
                            <option value="wallet">
                              {SALE_PAYMENT_METHOD_LABELS.wallet[lang]}
                            </option>
                          </select>
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <Input
                            inputMode="decimal"
                            value={row.amountStr}
                            onChange={(e) => updateRow(row.key, { amountStr: e.target.value })}
                            placeholder={s.payment.rowAmountPlaceholder}
                            aria-label={`${methodLabel}: ${s.payment.rowAmountAria}`}
                            trailing={
                              <span className="text-[11px] text-muted">{symbol}</span>
                            }
                            className="num"
                            invalid={!comp.valid}
                          />
                          {row.method === 'shamcash' ? (
                            <Input
                              value={row.receipt}
                              onChange={(e) => updateRow(row.key, { receipt: e.target.value })}
                              placeholder={s.payment.rowShamcashReceiptPlaceholder}
                              aria-label={`${methodLabel}: ${s.payment.shamcashReceiptLabel}`}
                              className="num"
                              invalid={!comp.valid}
                            />
                          ) : null}
                        </div>
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`${s.payment.rowDeleteAria}: ${methodLabel}`}
                          title={s.payment.rowDeleteTitle}
                          onClick={() =>
                            setRows((previous) => previous.filter((r) => r.key !== row.key))
                          }
                          className="shrink-0 text-muted hover:bg-danger-soft hover:text-danger"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                      <div className="mt-1.5 flex items-center justify-between gap-2 px-0.5 text-[11px]">
                        <span className={comp.valid ? 'text-muted' : 'text-danger'}>
                          {comp.valid
                            ? comp.amount > 0
                              ? formatMoney(comp.amount, currency, lang)
                              : s.payment.rowZeroNote
                            : comp.error}
                        </span>
                      </div>
                    </div>
                  )
                })}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="size-4" />}
                  onClick={addRow}
                >
                  {s.payment.addRow}
                </Button>
              </div>
            )}

            <div
              className={cn(
                'flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-[12.5px]',
                statusTone === 'danger'
                  ? 'bg-danger-soft text-danger'
                  : statusTone === 'success'
                    ? 'bg-success-soft text-success'
                    : 'bg-surface-2 text-muted',
              )}
            >
              {statusTone === 'success' ? (
                <CircleCheck className="size-4 shrink-0" />
              ) : statusTone === 'danger' ? (
                <CircleAlert className="size-4 shrink-0" />
              ) : null}
              <span>{statusMessage}</span>
            </div>

            {error ? (
              <div
                role="alert"
                className="rounded-xl bg-danger-soft px-3.5 py-2.5 text-[12px] text-danger"
              >
                {error}
              </div>
            ) : null}

            <Field label={s.payment.noteLabel}>
              <Textarea
                value={note}
                onChange={(e) => onNoteChange(e.target.value)}
                placeholder={s.payment.notePlaceholder}
                className="min-h-[64px]"
                rows={2}
              />
            </Field>
          </fieldset>
        </div>
      </Modal>

      <ConfirmDialog
        open={duplicateEarlier !== null}
        onClose={cancelDuplicate}
        title={s.duplicate.title}
        description={s.duplicate.description}
        confirmLabel={s.duplicate.confirm}
        cancelLabel={s.duplicate.cancel}
        tone="primary"
        loading={submitting}
        onConfirm={acknowledgeDuplicateAndRetry}
      >
        {duplicateEarlier ? (
          <dl className="num space-y-1.5 rounded-xl bg-surface-2 p-3 text-[12.5px]">
            <div className="flex items-center justify-between gap-3">
              <dt className="font-sans text-muted">{s.duplicate.earlierReceipt}</dt>
              <dd className="bidi-ltr font-semibold text-ink">
                {duplicateEarlier.receiptNo}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="font-sans text-muted">{s.duplicate.earlierDate}</dt>
              <dd>{formatBusinessDate(duplicateEarlier.businessDate, lang)}</dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="font-sans text-muted">{s.duplicate.earlierTotal}</dt>
              <dd>
                {formatMoney(duplicateEarlier.totalMinor, duplicateEarlier.paymentCurrency, lang)}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-3">
              <dt className="font-sans text-muted">{s.duplicate.earlierSaleId}</dt>
              <dd>#{duplicateEarlier.saleId}</dd>
            </div>
          </dl>
        ) : null}
      </ConfirmDialog>
    </>
  )
}

export default PaymentModal
