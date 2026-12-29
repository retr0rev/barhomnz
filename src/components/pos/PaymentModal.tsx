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
  Users,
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
  customersApi,
  newClientRequestId,
  salesApi,
  type CustomerDto,
  type CustomerSupplierPurchasesDto,
  type FxRateV2,
  type SaleCreateInput,
  type SaleDtoV2,
  type SalePaymentInput,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import type { CartTotals } from '../../lib/saleCalc'
import {
  convertCurrencyMinorToUsdCents,
  convertUsdCentsToCurrencyMinor,
  formatRateDisplay,
  type RateInput,
} from '../../lib/rates'
import {
  parseDuplicateEarlier,
  rateUnits,
  saleErrorStringKey,
  type DuplicateEarlier,
} from '../../lib/cartV2'
import {
  CURRENCIES,
  CURRENCY_META,
  PAYMENT_ICONS,
  SALE_PAYMENT_METHOD_LABELS,
  quickCashOptions,
} from '../../lib/constants'
import {
  formatBusinessDate,
  formatItemCount,
  formatMoney,
  formatPercentBp,
  formatQty,
  parseMoneyInput,
  toMajorInput,
} from '../../lib/format'
import { cn } from '../../lib/cn'
import { useAppStore } from '../../store/useAppStore'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import posStrings from '../../i18n/v2/pos'
import { Button } from '../kit/Button'
import { ConfirmDialog } from '../kit/ConfirmDialog'
import { Field } from '../kit/Field'
import { Input } from '../kit/Input'
import { Modal } from '../kit/Modal'
import { Select } from '../kit/Select'
import { Textarea } from '../kit/Textarea'
import { customerDisplayBalance } from '../customers/balance'
import {
  ManagerApprovalModal,
  type ManagerApprovalValue,
} from '../ManagerApprovalModal'
import { SupplierOffsetPanel } from './SupplierOffsetPanel'

type SingleMethod = 'cash' | 'shamcash' | 'card' | 'wallet' | 'credit'

const SINGLE_METHODS: readonly SingleMethod[] = ['cash', 'shamcash', 'card', 'wallet', 'credit']

interface SplitRow {
  key: string
  method: SalePaymentMethod
  currency: CurrencyCode
  amountStr: string
  receipt: string
}

interface ParsedRow extends SplitRow {
  amount: number
  baseValid: boolean
  error?: string
}

interface ComputedRow extends ParsedRow {
  /** Row amount converted into the invoice payment currency. */
  invoiceMinor: number
  valid: boolean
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
  /** Today's SYP rate for cross-currency split rows. */
  rates?: { SYP?: FxRateV2 | null } | null
  note: string
  onNoteChange: (note: string) => void
  onSuccess: (sale: SaleDtoV2) => void
  /** Notified for server error codes so the page can refresh stale data. */
  onErrorCode?: (code: string) => void
  /** Currently selected POS customer (required for credit payments). */
  customer?: CustomerDto | null
  /** Opens the POS customer picker (used by the customer summary + credit hint). */
  onPickCustomer?: () => void
  /** True while the customer picker is open on top of this modal. */
  customerPickerOpen?: boolean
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
  rates = null,
  note,
  onNoteChange,
  onSuccess,
  onErrorCode,
  customer = null,
  onPickCustomer,
  customerPickerOpen = false,
}: PaymentModalProps) {
  const { lang } = useI18n()
  const s = tr(posStrings, lang)
  const sessionUser = useAppStore((state) => state.sessionUser)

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
  const [approvalOpen, setApprovalOpen] = useState(false)
  const [approvalLoading, setApprovalLoading] = useState(false)
  const [approvalError, setApprovalError] = useState<string | null>(null)
  const [supplierData, setSupplierData] = useState<CustomerSupplierPurchasesDto | null>(null)
  const [offsetEnabled, setOffsetEnabled] = useState(false)
  const [offsetPurchaseId, setOffsetPurchaseId] = useState<number | null>(null)

  const clientRequestIdRef = useRef<string | null>(null)
  const frozenRef = useRef<SaleCreateInput | null>(null)
  const pendingApprovalRef = useRef<SaleCreateInput | null>(null)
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
    setApprovalOpen(false)
    setApprovalLoading(false)
    setApprovalError(null)
    setOffsetEnabled(false)
    setOffsetPurchaseId(null)
    clientRequestIdRef.current = null
    frozenRef.current = null
    pendingApprovalRef.current = null
  }, [open])

  // Load unpaid supplier purchases whenever the selected customer changes.
  useEffect(() => {
    if (!open || !customer?.id) {
      setSupplierData(null)
      setOffsetEnabled(false)
      setOffsetPurchaseId(null)
      return
    }
    let alive = true
    void customersApi
      .supplierPurchases(customer.id)
      .then((data) => {
        if (!alive) return
        setSupplierData(data)
        setOffsetPurchaseId(null)
        if (!data.supplierId || data.purchases.length === 0) {
          setOffsetEnabled(false)
        }
      })
      .catch(() => {
        if (!alive) return
        setSupplierData(null)
        setOffsetEnabled(false)
        setOffsetPurchaseId(null)
      })
    return () => {
      alive = false
    }
  }, [open, customer?.id])

  // Drop any pending approval state when the payment modal closes.
  useEffect(() => {
    if (open) return
    setApprovalOpen(false)
    setApprovalLoading(false)
    setApprovalError(null)
    pendingApprovalRef.current = null
  }, [open])

  /** Today's decimal rate string for any currency (`null` for USD/missing). */
  const rateStringFor = (code: CurrencyCode): string | null => {
    if (code === 'USD') return null
    if (code === currency) {
      const own = rateUnits(rate)
      if (own) return own
    }
    return rateUnits(rates?.SYP ?? null)
  }

  /** Convert a row's minor amount into the invoice payment currency. */
  const convertToInvoiceMinor = (
    amountMinor: number,
    rowCurrency: CurrencyCode,
    crossCurrency: boolean,
  ): number | null => {
    const invoiceRate = rateStringFor(currency)
    if (currency !== 'USD' && !invoiceRate) return null
    const rowRate = rateStringFor(rowCurrency)
    if (rowCurrency !== 'USD' && !rowRate) return null
    try {
      if (!crossCurrency) return amountMinor
      const usd = convertCurrencyMinorToUsdCents(amountMinor, rowCurrency, rowRate)
      const converted = convertUsdCentsToCurrencyMinor(usd, currency, invoiceRate)
      return Number.isSafeInteger(converted) && converted >= 0 ? converted : null
    } catch {
      return null
    }
  }

  /** Convert an amount between row currencies when the cashier switches it. */
  const convertRowCurrencyAmount = (
    amountMinor: number,
    fromCurrency: CurrencyCode,
    toCurrency: CurrencyCode,
  ): number | null => {
    try {
      const usd = convertCurrencyMinorToUsdCents(amountMinor, fromCurrency, rateStringFor(fromCurrency))
      const converted = convertUsdCentsToCurrencyMinor(usd, toCurrency, rateStringFor(toCurrency))
      return Number.isSafeInteger(converted) && converted >= 0 ? converted : null
    } catch {
      return null
    }
  }

  const total = totals.totalDueMinor
  const symbol = CURRENCY_META[currency].symbol
  const rateText = rateUnits(rate)
  const baseTotalUsd = totals.netUsdCents
  const creditLimit =
    customer &&
    typeof customer.creditLimitUsdCents === 'number' &&
    customer.creditLimitUsdCents > 0
      ? customer.creditLimitUsdCents
      : null
  const customerBalance = customer ? customerDisplayBalance(customer).balanceUsdCents : 0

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
        : singleMethod === 'credit'
          ? customer !== null
          : true)

  /* ------------------------------ split ----------------------------- */

  const parseRow = (row: SplitRow): ParsedRow => {
    const amt = parseMoneyInput(row.amountStr, row.currency)
    if (!Number.isFinite(amt) || amt < 0) {
      return { ...row, amount: 0, baseValid: false, error: s.payment.rowErrAmount }
    }
    if (row.method === 'credit') {
      if (amt === 0) {
        return {
          ...row,
          amount: 0,
          baseValid: false,
          error: s.payment.creditAmountRequired,
        }
      }
      if (row.currency !== currency) {
        return {
          ...row,
          amount: 0,
          baseValid: false,
          error: s.payment.creditSameCurrencyError,
        }
      }
      return { ...row, amount: amt, baseValid: true }
    }
    if (amt === 0) {
      // Zero rows are ignored at submit; do not flag the receipt.
      return { ...row, amount: 0, baseValid: true }
    }
    if (row.method === 'shamcash' && row.receipt.trim() === '') {
      return { ...row, amount: 0, baseValid: false, error: s.payment.rowErrReceipt }
    }
    return { ...row, amount: amt, baseValid: true }
  }

  const parsedRows = rows.map(parseRow)
  // Credit is allowed only when every row uses the invoice currency.
  const hasForeignCurrencyRow = parsedRows.some((row) => row.currency !== currency)
  const crossCurrency = parsedRows.some(
    (row) => row.method !== 'credit' && row.baseValid && row.amount > 0 && row.currency !== currency,
  )
  const computedRows: ComputedRow[] = parsedRows.map((row): ComputedRow => {
    if (!row.baseValid) return { ...row, invoiceMinor: 0, valid: false }
    if (row.amount === 0) return { ...row, invoiceMinor: 0, valid: true }
    if (row.method === 'credit') {
      if (hasForeignCurrencyRow || row.currency !== currency) {
        return {
          ...row,
          invoiceMinor: 0,
          valid: false,
          error: s.payment.creditSameCurrencyError,
        }
      }
      // Credit rows are always in the invoice currency (no conversion).
      return { ...row, invoiceMinor: row.amount, valid: true }
    }
    const invoiceMinor = convertToInvoiceMinor(row.amount, row.currency, crossCurrency)
    if (invoiceMinor === null) {
      return { ...row, invoiceMinor: 0, valid: false, error: s.payment.rowErrRate }
    }
    return { ...row, invoiceMinor, valid: true }
  })
  const hasCreditRow = computedRows.some((row) => row.method === 'credit')
  const creditRowActive = computedRows.some(
    (row) => row.method === 'credit' && row.valid && row.amount > 0,
  )
  const paidInvoice = computedRows.reduce(
    (sum, row) => sum + (row.valid ? row.invoiceMinor : 0),
    0,
  )
  const nonCashInvoice = computedRows.reduce(
    (sum, row) => (row.method === 'cash' ? sum : sum + (row.valid ? row.invoiceMinor : 0)),
    0,
  )
  const cashInvoice = computedRows.reduce(
    (sum, row) => (row.method === 'cash' ? sum + (row.valid ? row.invoiceMinor : 0) : sum),
    0,
  )
  const cashNeeded = Math.max(0, total - nonCashInvoice)
  const remaining = nonCashInvoice > total ? 0 : Math.max(0, cashNeeded - cashInvoice)
  const change = nonCashInvoice > total ? 0 : Math.max(0, cashInvoice - cashNeeded)

  const splitValid =
    total > 0 &&
    computedRows.length > 0 &&
    computedRows.every((row) => row.valid) &&
    computedRows.some((row) => row.valid && row.amount > 0) &&
    (!hasCreditRow || customer !== null) &&
    nonCashInvoice <= total &&
    cashInvoice >= cashNeeded

  /* --------------------------- approval gate ------------------------ */

  const manualDiscountPaymentMinor = Math.max(
    0,
    totals.discountPaymentMinor - (totals.promoDiscountPaymentMinor ?? 0),
  )
  const grossTotalMinor = totals.grossTotalMinor
  const discountLimitPercent = sessionUser?.maxDiscountPercent ?? 0
  const approvalRequired =
    sessionUser !== null &&
    sessionUser.role !== 'owner' &&
    sessionUser.role !== 'manager' &&
    manualDiscountPaymentMinor > 0 &&
    manualDiscountPaymentMinor * 100 > discountLimitPercent * grossTotalMinor
  const manualDiscountPercent =
    grossTotalMinor > 0 ? (manualDiscountPaymentMinor * 100) / grossTotalMinor : 0

  const canSubmit =
    !submitting &&
    !pendingUnknown &&
    !approvalOpen &&
    (mode === 'single' ? singleValid : splitValid)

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
    } else if (creditRowActive && customer === null) {
      statusMessage = s.payment.creditCustomerRequired
      statusTone = 'danger'
    } else if (computedRows.every((row) => row.amount === 0)) {
      statusMessage = s.payment.splitErrNoRows
      statusTone = 'danger'
    } else if (nonCashInvoice > total) {
      statusMessage = s.payment.splitErrNonCashExceeds
      statusTone = 'danger'
    } else if (cashInvoice < cashNeeded) {
      statusMessage = fill(s.payment.splitRemaining, {
        amount: formatMoney(remaining, currency, lang),
      })
      statusTone = 'muted'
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
  } else if (singleMethod === 'credit') {
    if (!customer) {
      statusMessage = s.payment.creditCustomerRequired
      statusTone = 'danger'
    } else {
      statusMessage = fill(s.payment.creditReady, { customer: customer.name })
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
    customerId: customer?.id ?? null,
    offsetEnabled,
    offsetPurchaseId,
    note,
    total,
    currency,
    rows: rows.map((row) => [row.method, row.currency, row.amountStr, row.receipt]),
  })

  useEffect(() => {
    if (signatureRef.current === formSignature) return
    signatureRef.current = formSignature
    if (submitting || pendingUnknown) return
    clientRequestIdRef.current = null
    frozenRef.current = null
    pendingApprovalRef.current = null
    setApprovalOpen(false)
    setApprovalError(null)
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
        currency,
        amountStr: toMajorInput(total, currency),
        receipt: '',
      },
    ])
  }

  const addRow = () => {
    const rem = Math.max(0, total - paidInvoice)
    setRows((previous) => [
      ...previous,
      {
        key: newRowKey(),
        method: rem > 0 ? 'card' : 'cash',
        currency,
        amountStr: toMajorInput(rem > 0 ? rem : 0, currency),
        receipt: '',
      },
    ])
  }

  const updateRow = (key: string, patch: Partial<SplitRow>) => {
    setRows((previous) => previous.map((row) => (row.key === key ? { ...row, ...patch } : row)))
  }

  const changeRowMethod = (key: string, method: SalePaymentMethod) => {
    if (method === 'credit' && supplierData?.supplierId && supplierData.purchases.length > 0) {
      setOffsetEnabled(true)
    }
    setRows((previous) =>
      previous.map((row) => {
        if (row.key !== key) return row
        if (method === 'credit') {
          // Credit is always denominated in the invoice currency.
          let nextCurrency = row.currency
          let amountStr = row.amountStr
          if (row.currency !== currency) {
            const parsed = parseMoneyInput(row.amountStr, row.currency)
            const converted =
              Number.isFinite(parsed) && parsed > 0
                ? convertRowCurrencyAmount(parsed, row.currency, currency)
                : null
            nextCurrency = currency
            if (converted !== null) amountStr = toMajorInput(converted, currency)
            else if (parsed === 0 && row.amountStr.trim() !== '') {
              amountStr = toMajorInput(0, currency)
            }
          }
          return { ...row, method, currency: nextCurrency, amountStr, receipt: '' }
        }
        return {
          ...row,
          method,
          receipt: method === 'shamcash' ? row.receipt : '',
        }
      }),
    )
  }

  const changeRowCurrency = (key: string, nextCurrency: CurrencyCode) => {
    setRows((previous) =>
      previous.map((row) => {
        if (row.key !== key || row.currency === nextCurrency) return row
        // Credit rows stay in the invoice currency.
        if (row.method === 'credit') return row
        let amountStr = row.amountStr
        const parsed = parseMoneyInput(row.amountStr, row.currency)
        if (Number.isFinite(parsed) && parsed > 0) {
          const converted = convertRowCurrencyAmount(parsed, row.currency, nextCurrency)
          if (converted !== null) amountStr = toMajorInput(converted, nextCurrency)
        } else if (parsed === 0 && row.amountStr.trim() !== '') {
          amountStr = toMajorInput(0, nextCurrency)
        }
        return { ...row, currency: nextCurrency, amountStr }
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
      customerId: customer?.id ?? null,
      // Server recomputes promotions; only the manual part is sent here.
      discountTotalMinor: manualDiscountPaymentMinor,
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
      } else if (singleMethod === 'credit') {
        // Credit = the full invoice on the customer account; no legacy cash fields.
        base.payments = [{ method: 'credit', amountMinor: total }]
        if (supplierData?.supplierId && supplierData.purchases.length > 0) {
          base.supplierOffset = offsetEnabled
            ? {
                enabled: true,
                supplierId: supplierData.supplierId,
                purchaseId: offsetPurchaseId,
              }
            : { enabled: false }
        }
      } else {
        base.payments = [{ method: singleMethod, amountMinor: total }]
      }
      return base
    }

    const payments: SalePaymentInput[] = computedRows
      .filter((row) => row.valid && row.amount > 0)
      .map((row): SalePaymentInput => {
        const payment: SalePaymentInput = {
          method: row.method,
          amountMinor: row.amount,
          currency: row.currency,
        }
        if (row.method === 'shamcash') payment.shamcashReceiptNo = row.receipt.trim()
        return payment
      })
    base.payments = payments
    if (creditRowActive && supplierData?.supplierId && supplierData.purchases.length > 0) {
      base.supplierOffset = offsetEnabled
        ? {
            enabled: true,
            supplierId: supplierData.supplierId,
            purchaseId: offsetPurchaseId,
          }
        : { enabled: false }
    }
    return base
  }

  const finishSuccess = (sale: SaleDtoV2) => {
    clientRequestIdRef.current = null
    frozenRef.current = null
    pendingApprovalRef.current = null
    setDuplicateEarlier(null)
    setPendingUnknown(false)
    setApprovalOpen(false)
    setApprovalLoading(false)
    setApprovalError(null)
    onSuccess(sale)
  }

  const runRequest = async (request: SaleCreateInput): Promise<void> => {
    setSubmitting(true)
    setPendingUnknown(false)
    setDiscardArmed(false)
    setError(null)
    try {
      const sale = await salesApi.create(request)
      finishSuccess(sale)
    } catch (e) {
      if (
        e instanceof ApiRequestError &&
        (e.code === 'APPROVAL_REQUIRED' || e.code === 'APPROVAL_INVALID')
      ) {
        // Cashier discount limit: keep the request (and its idempotency key)
        // frozen and ask a manager to approve before retrying.
        frozenRef.current = request
        pendingApprovalRef.current = request
        const message = e.code === 'APPROVAL_REQUIRED' ? s.approval.required : s.approval.invalid
        setPendingUnknown(false)
        setApprovalError(message)
        setApprovalOpen(true)
        setError(message)
        toast.error(message)
        onErrorCode?.(e.code)
      } else if (e instanceof ApiRequestError && e.code === 'DUPLICATE_SHAMCASH') {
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
    if (!canSubmit || approvalOpen) return
    let request = frozenRef.current
    if (!request) {
      if (clientRequestIdRef.current === null) {
        clientRequestIdRef.current = newClientRequestId()
      }
      request = buildSaleInput(clientRequestIdRef.current, false)
      frozenRef.current = request
    }
    if (approvalRequired && !request.managerApproval) {
      pendingApprovalRef.current = request
      setApprovalError(null)
      setError(null)
      setApprovalOpen(true)
      return
    }
    await runRequest(request)
  }

  const cancelApproval = () => {
    if (approvalLoading || submitting) return
    setApprovalOpen(false)
    setApprovalError(null)
    setError(null)
    pendingApprovalRef.current = null
    if (frozenRef.current) {
      const next = { ...frozenRef.current }
      delete next.managerApproval
      frozenRef.current = next
    }
  }

  const handleApproved = async (value: ManagerApprovalValue) => {
    const pending = pendingApprovalRef.current ?? frozenRef.current
    if (!pending || approvalLoading || submitting) return
    const approved: SaleCreateInput = { ...pending, managerApproval: value }
    frozenRef.current = approved
    setApprovalError(null)
    setApprovalLoading(true)
    try {
      await runRequest(approved)
    } finally {
      setApprovalLoading(false)
    }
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
  const approvalDescription = approvalError
    ? approvalError
    : fill(s.approval.discountDescription, {
        percent: formatPercentBp(Math.round(manualDiscountPercent * 100), 1, lang),
        limit: formatPercentBp(discountLimitPercent * 100, 1, lang),
      })

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={s.payment.title}
        description={s.payment.description}
        icon={<Wallet className="size-4" />}
        size="lg"
        dismissible={
          !submitting &&
          !pendingUnknown &&
          duplicateEarlier === null &&
          !approvalOpen &&
          !customerPickerOpen
        }
        footer={
          <>
            <Button
              variant="secondary"
              onClick={onClose}
              disabled={submitting || pendingUnknown || approvalOpen}
            >
              {s.common.cancel}
            </Button>
            <Button
              size="md"
              onClick={() => void submit()}
              disabled={!canSubmit || submitting || pendingUnknown || approvalOpen}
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
              className="space-y-3 rounded-control border border-warning/30 bg-warning-soft p-4 text-xs text-warning"
            >
              <div className="flex items-start gap-2">
                <CircleAlert className="size-4 shrink-0" />
                <div>
                  <p className="font-semibold">{s.pending.title}</p>
                  <p className="mt-1">{s.pending.description}</p>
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
              <p className="text-xs opacity-80">{s.pending.discardHint}</p>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-line bg-surface-2 px-4 py-4">
            <div>
              <p className="text-xs text-muted">{s.payment.totalDue}</p>
              <p className="num font-display text-2xl font-semibold text-ink">
                {formatMoney(total, currency, lang)}
              </p>
              {currency !== 'USD' ? (
                <p className="num text-xs text-muted">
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
            <div className="flex flex-col items-end gap-1 text-xs text-muted">
              <span className="num">
                {fill(s.payment.itemsUnits, {
                  items: formatItemCount(totals.itemCount, lang),
                  qty: formatQty(totals.qtyTotal, lang),
                })}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-line bg-surface-2 px-4 py-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-control bg-accent-soft text-accent">
                <Users className="size-4" />
              </span>
              <div className="min-w-0">
                <p className="text-xs text-muted">{s.payment.customerLabel}</p>
                <p className="truncate text-sm font-medium text-ink">
                  {customer ? customer.name : s.payment.customerNone}
                </p>
              </div>
            </div>
            {onPickCustomer ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={onPickCustomer}
                disabled={submitting || pendingUnknown || approvalOpen}
              >
                {customer ? s.payment.changeCustomer : s.payment.pickCustomer}
              </Button>
            ) : null}
          </div>

          <SupplierOffsetPanel
            supplierData={supplierData}
            enabled={offsetEnabled}
            onToggle={(next) => {
              setOffsetEnabled(next)
              setError(null)
              if (next) {
                if (mode === 'single' && singleMethod !== 'credit') {
                  setSingleMethod('credit')
                } else if (mode === 'split' && !creditRowActive) {
                  setMode('single')
                  setSingleMethod('credit')
                }
              }
            }}
            selectedPurchaseId={offsetPurchaseId}
            onSelectPurchaseId={(id) => {
              setOffsetPurchaseId(id)
              setError(null)
            }}
            eligibleUsdCents={
              mode === 'split' && creditRowActive
                ? computedRows
                    .filter((row) => row.method === 'credit' && row.valid && row.amount > 0)
                    .reduce((sum, row) => {
                      if (currency === 'USD') return sum + row.amount
                      try {
                        return (
                          sum +
                          convertCurrencyMinorToUsdCents(
                            row.amount,
                            currency,
                            rateStringFor(currency),
                          )
                        )
                      } catch {
                        return sum
                      }
                    }, 0)
                : baseTotalUsd
            }
            disabled={submitting || pendingUnknown || approvalOpen}
          />

          <fieldset
            disabled={submitting || pendingUnknown || approvalOpen}
            className="m-0 min-w-0 space-y-4 border-0 p-0"
          >
            {mode === 'single' ? (
              <>
                <div>
                  <p className="mb-2 text-xs font-medium text-ink">
                    {s.payment.methodTitle}
                  </p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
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
                            if (method === 'credit') {
                              setOffsetEnabled(
                                Boolean(supplierData?.supplierId && supplierData.purchases.length > 0),
                              )
                            } else {
                              setOffsetEnabled(false)
                            }
                            setError(null)
                          }}
                          className={cn(
                            'flex flex-col items-center justify-center gap-2 rounded-control border px-2 py-3 text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg disabled:cursor-not-allowed disabled:opacity-40',
                            active
                              ? 'border-accent bg-accent-soft text-accent'
                              : 'border-line bg-surface text-ink hover:border-line-strong hover:bg-surface-2',
                          )}
                        >
                          <Icon className="size-4" />
                          <span>{label}</span>
                        </button>
                      )
                    })}
                  </div>
                </div>

                {singleMethod === 'cash' ? (
                  <div className="space-y-3">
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
                          <span className="text-xs font-medium text-muted">{symbol}</span>
                        }
                        className="num h-12 text-base font-semibold"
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
                      <div className="flex items-center justify-between rounded-control bg-success-soft px-4 py-3 text-xs text-success">
                        <span>{s.payment.changeLabel}</span>
                        <span className="num font-display text-base font-semibold">
                          {formatMoney(singleTender - total, currency, lang)}
                        </span>
                      </div>
                    ) : null}
                  </div>
                ) : singleMethod === 'shamcash' ? (
                  <div className="space-y-3">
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
                    <div className="flex items-center justify-between gap-2 rounded-control border border-line bg-surface-2 px-4 py-3 text-xs">
                      <span className="text-muted">{s.payment.shamcashExactNote}</span>
                      <span className="num shrink-0 font-semibold text-ink">
                        {formatMoney(total, currency, lang)}
                      </span>
                    </div>
                    {total <= 0 ? (
                      <div className="rounded-control bg-danger-soft px-4 py-3 text-xs text-danger">
                        {s.errors.zeroTotalShamcash}
                      </div>
                    ) : null}
                  </div>
                ) : singleMethod === 'credit' ? (
                  <div className="space-y-3">
                    <div className="rounded-control border border-line bg-surface-2 px-4 py-3 text-xs text-muted">
                      {s.payment.creditHint}
                    </div>
                    {!customer ? (
                      <div
                        role="alert"
                        className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-warning/30 bg-warning-soft px-4 py-3 text-xs text-warning"
                      >
                        <span>{s.payment.creditCustomerRequired}</span>
                        {onPickCustomer ? (
                          <Button size="sm" variant="secondary" onClick={onPickCustomer}>
                            {s.payment.pickCustomer}
                          </Button>
                        ) : null}
                      </div>
                    ) : (
                      <div className="flex items-center justify-between gap-2 rounded-control border border-line bg-surface-2 px-4 py-3 text-xs">
                        <span className="text-muted">
                          {fill(s.payment.creditReady, { customer: customer.name })}
                        </span>
                        <span className="num shrink-0 font-semibold text-ink">
                          {formatMoney(total, currency, lang)}
                        </span>
                      </div>
                    )}
                    {creditLimit !== null ? (
                      <div className="rounded-control border border-line bg-surface-2 px-4 py-3 text-xs text-muted">
                        {fill(s.payment.creditLimitHint, {
                          limit: formatMoney(creditLimit, 'USD', lang),
                          balance: formatMoney(customerBalance, 'USD', lang),
                        })}
                      </div>
                    ) : null}
                  </div>
                ) : singleMethod === 'card' || singleMethod === 'wallet' ? (
                  <div className="flex items-center justify-between gap-2 rounded-control border border-line bg-surface-2 px-4 py-3 text-xs">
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

                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="size-4" />}
                  onClick={enterSplit}
                >
                  {s.payment.enterSplit}
                </Button>
              </>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-medium text-ink">{s.payment.splitTitle}</p>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setMode('single')
                      setError(null)
                    }}
                  >
                    {s.payment.backToSingle}
                  </Button>
                </div>
                {computedRows.map((row) => {
                  const comp = row
                  const methodLabel = singleMethodLabel(row.method)
                  const rowSymbol = CURRENCY_META[row.currency].symbol
                  return (
                    <div
                      key={row.key}
                      className="rounded-card border border-line bg-surface-2 p-3"
                    >
                      <div className="flex items-start gap-2">
                        <div className="flex w-32 shrink-0 flex-col gap-2">
                          <Select
                            value={row.method}
                            onChange={(e) =>
                              changeRowMethod(row.key, e.target.value as SalePaymentMethod)
                            }
                            aria-label={s.payment.rowMethodAria}
                            className="h-10 ps-3 pe-8 text-xs"
                          >
                            <option value="cash">{SALE_PAYMENT_METHOD_LABELS.cash[lang]}</option>
                            <option value="shamcash">
                              {SALE_PAYMENT_METHOD_LABELS.shamcash[lang]}
                            </option>
                            <option value="card">{SALE_PAYMENT_METHOD_LABELS.card[lang]}</option>
                            <option value="wallet">
                              {SALE_PAYMENT_METHOD_LABELS.wallet[lang]}
                            </option>
                            {row.method === 'credit' || !hasForeignCurrencyRow ? (
                              <option value="credit">
                                {SALE_PAYMENT_METHOD_LABELS.credit[lang]}
                              </option>
                            ) : null}
                          </Select>
                          <Select
                            value={row.currency}
                            onChange={(e) =>
                              changeRowCurrency(row.key, e.target.value as CurrencyCode)
                            }
                            aria-label={s.payment.rowCurrencyAria}
                            title={s.payment.rowCurrencyAria}
                            disabled={row.method === 'credit'}
                            className="num h-10 ps-3 pe-8 text-xs font-medium"
                          >
                            {CURRENCIES.map((code) => (
                              <option key={code} value={code} dir="ltr">
                                {code} {CURRENCY_META[code].symbol}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <div className="min-w-0 flex-1 space-y-2">
                          <Input
                            inputMode="decimal"
                            value={row.amountStr}
                            onChange={(e) => updateRow(row.key, { amountStr: e.target.value })}
                            placeholder={toMajorInput(0, row.currency)}
                            aria-label={`${methodLabel} (${row.currency}): ${s.payment.rowAmountAria}`}
                            trailing={
                              <span className="text-xs text-muted">{rowSymbol}</span>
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
                          variant="secondary"
                          size="icon"
                          aria-label={`${s.payment.rowDeleteAria}: ${methodLabel}`}
                          title={s.payment.rowDeleteTitle}
                          onClick={() =>
                            setRows((previous) => previous.filter((r) => r.key !== row.key))
                          }
                          className="shrink-0 text-muted hover:border-danger/30 hover:bg-danger-soft hover:text-danger"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line pt-2 text-xs">
                        <span className={comp.valid ? 'text-muted' : 'text-danger'}>
                          {comp.valid ? (
                            comp.amount > 0 ? (
                              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="num">
                                  {formatMoney(comp.amount, row.currency, lang)}
                                </span>
                                {row.currency !== currency ? (
                                  <span className="num">
                                    {fill(s.payment.rowInvoiceEquivalent, {
                                      amount: formatMoney(comp.invoiceMinor, currency, lang),
                                    })}
                                  </span>
                                ) : null}
                              </span>
                            ) : (
                              s.payment.rowZeroNote
                            )
                          ) : (
                            comp.error
                          )}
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

            {statusMessage &&
            !(
              mode === 'single' &&
              ((singleMethod === 'cash' && cashReceived.trim() === '') ||
                (singleMethod === 'shamcash' && receiptTrimmed === ''))
            ) ? (
              <div
                className={cn(
                  'flex items-center gap-2 rounded-control px-4 py-3 text-xs',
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
            ) : null}

            {error ? (
              <div
                role="alert"
                className="rounded-control bg-danger-soft px-4 py-3 text-xs text-danger"
              >
                {error}
              </div>
            ) : null}

            <Field label={s.payment.noteLabel}>
              <Textarea
                value={note}
                onChange={(e) => onNoteChange(e.target.value)}
                placeholder={s.payment.notePlaceholder}
                className="min-h-16"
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
          <dl className="num space-y-2 rounded-control bg-surface-2 p-4 text-xs">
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

      <ManagerApprovalModal
        open={approvalOpen}
        onClose={cancelApproval}
        title={s.approval.title}
        description={approvalDescription}
        loading={approvalLoading}
        onApproved={(value) => void handleApproved(value)}
      />
    </>
  )
}

export default PaymentModal

