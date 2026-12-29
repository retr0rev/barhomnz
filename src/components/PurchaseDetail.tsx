/**
 * Full receipt view for one purchase (opening stock, supplier deliveries)
 * with landed cost, purchase returns (debit notes) and supplier payment
 * voucher management.
 *
 * Tide palette: semantic Tailwind tokens only.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Building2,
  CircleAlert,
  CircleCheck,
  Pencil,
  Printer,
  RotateCcw,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import type { PaymentMethod } from '../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  purchaseReturnsApi,
  purchasesApi,
  supplierPaymentsApi,
  type PurchaseDto,
  type PurchaseReturnDto,
  type SupplierPaymentDto,
} from '../lib/api'
import { usdInputToCents } from '../lib/inventory'
import { UNIT_LABELS } from '../lib/constants'
import { cn } from '../lib/cn'
import { formatBusinessDate, formatMoney, formatQty } from '../lib/format'
import { useI18n } from '../i18n'
import { tr } from '../i18n/v2/tr'
import purchasesStrings from '../i18n/v2/purchases'
import { useAppStore } from '../store/useAppStore'
import { Badge, Button, Field, Input, Modal, Select } from './kit'
import {
  displayName,
  errorMessage,
  formatTimestamp,
  returnReasonLabel,
} from './purchases/helpers'
import { printDebitNote } from './purchases/debitNote'
import { PurchaseReturnModal } from './purchases/PurchaseReturnModal'

function MetaTile({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-control border border-line bg-surface-2/50 px-3 py-2">
      <p className="text-xs font-medium text-muted">{label}</p>
      <p
        className={`mt-1 truncate text-xs font-medium text-ink ${mono ? 'num' : ''}`}
        title={value}
      >
        {value}
      </p>
    </div>
  )
}

function paymentBadgeTone(status: PurchaseDto['paymentStatus']): 'success' | 'warning' | 'neutral' {
  if (status === 'paid') return 'success'
  if (status === 'partial') return 'warning'
  return 'neutral'
}

/** Base unit of a purchase line (kg products count in kg, others in pieces). */
function lineBaseUnit(line: PurchaseDto['lines'][number]): 'piece' | 'kg' {
  return line.unit === 'kg' ? 'kg' : 'piece'
}

export function PurchaseDetail({
  purchase,
  onBack,
  onEdit,
  onDeleted,
  onChanged,
}: {
  purchase: PurchaseDto
  onBack: () => void
  onEdit: () => void
  onDeleted: () => void
  onChanged: () => Promise<void> | void
}) {
  const { t, lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const f = strings.invoices.form
  const settings = useAppStore((state) => state.settings)

  const [payments, setPayments] = useState<SupplierPaymentDto[]>([])
  const [returnsList, setReturnsList] = useState<PurchaseReturnDto[]>([])
  const [returnsError, setReturnsError] = useState<string | null>(null)
  const [returnModalOpen, setReturnModalOpen] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [voidingId, setVoidingId] = useState<number | null>(null)
  const deleteRequestIdRef = useRef(newClientRequestId())

  useEffect(() => {
    deleteRequestIdRef.current = newClientRequestId()
    setReturnModalOpen(false)
    setActionError(null)
    setNotice(null)
  }, [purchase.id])

  const [paymentOpen, setPaymentOpen] = useState(false)
  const [paymentAmount, setPaymentAmount] = useState('')
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [paymentReference, setPaymentReference] = useState('')
  const [paymentNote, setPaymentNote] = useState('')
  const [paymentRequestId, setPaymentRequestId] = useState('')
  const [paymentSubmitting, setPaymentSubmitting] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)

  const loadPayments = useCallback(async () => {
    try {
      setPayments(await supplierPaymentsApi.list({ purchaseId: purchase.id }))
    } catch {
      setPayments([])
    }
  }, [purchase.id])

  useEffect(() => {
    void loadPayments()
  }, [loadPayments, purchase.paidUsdCents])

  const loadReturns = useCallback(async () => {
    try {
      setReturnsList(await purchaseReturnsApi.list({ purchaseId: purchase.id }))
      setReturnsError(null)
    } catch (err) {
      setReturnsList([])
      setReturnsError(errorMessage(err) || strings.returns.loadError)
    }
  }, [purchase.id, strings.returns.loadError])

  useEffect(() => {
    void loadReturns()
  }, [loadReturns, purchase.returnsTotalUsdCents])

  const totalQty = purchase.lines.reduce(
    (sum, line) => sum + (Number.isFinite(line.baseQty) ? line.baseQty : line.qty),
    0,
  )
  const statusLabel =
    purchase.paymentStatus === 'paid'
      ? t.purchases.paymentStatusPaid
      : purchase.paymentStatus === 'partial'
        ? t.purchases.paymentStatusPartial
        : t.purchases.paymentStatusUnpaid

  const landedTotal = purchase.landedCostUsdCents ?? 0
  const returnsTotal = purchase.returnsTotalUsdCents ?? 0
  const taxTotal = purchase.taxUsdCents ?? 0
  const taxRateBp = purchase.taxRateBp ?? 0
  const taxRateLabel = taxRateBp > 0 ? `${taxRateBp / 100}%` : ''
  const grandTotal = purchase.totalCostUsdCents + landedTotal + taxTotal
  const hasReturns = returnsTotal > 0 || returnsList.length > 0
  const blockedHint = strings.returns.editBlockedHint

  const lineRows = useMemo(
    () =>
      purchase.lines.map((line) => {
        const landedShare = line.landedCostUsdCents ?? 0
        const goodsTotal = line.lineTotalUsdCents
        const effectiveTotal =
          line.effectiveLineTotalUsdCents ?? goodsTotal + landedShare
        const baseQty = line.baseQty > 0 ? line.baseQty : line.qty
        const perBase =
          baseQty > 0 ? Math.round(effectiveTotal / baseQty) : effectiveTotal
        return { line, landedShare, goodsTotal, effectiveTotal, baseQty, perBase }
      }),
    [purchase.lines],
  )

  async function handleDelete() {
    if (deleting || hasReturns) return
    if (!window.confirm(`${t.purchases.deleteConfirm}\n\n${purchase.supplierName}`)) return
    setDeleting(true)
    setActionError(null)
    setNotice(null)
    try {
      await purchasesApi.remove(purchase.id, deleteRequestIdRef.current)
      onDeleted()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'PURCHASE_HAS_RETURNS') {
        setActionError(blockedHint)
      } else if (error instanceof ApiRequestError && error.code === 'INSUFFICIENT_STOCK') {
        setActionError(t.purchases.errInsufficientStock)
      } else if (error instanceof ApiRequestError && error.code === 'PURCHASE_HAS_PAYMENTS') {
        setActionError(t.purchases.errHasPayments)
      } else {
        setActionError(t.purchases.errDelete)
      }
    } finally {
      setDeleting(false)
    }
  }

  function openPayment() {
    setPaymentAmount(
      purchase.balanceUsdCents > 0 ? (purchase.balanceUsdCents / 100).toFixed(2) : '',
    )
    setPaymentMethod('cash')
    setPaymentReference('')
    setPaymentNote('')
    setPaymentRequestId(newClientRequestId())
    setPaymentError(null)
    setPaymentOpen(true)
  }

  async function submitPayment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (paymentSubmitting) return
    let amountUsdCents: number
    try {
      amountUsdCents = usdInputToCents(paymentAmount)
    } catch {
      setPaymentError(t.purchases.errPaymentAmount)
      return
    }
    if (!Number.isSafeInteger(amountUsdCents) || amountUsdCents <= 0) {
      setPaymentError(t.purchases.errPaymentAmount)
      return
    }
    if (amountUsdCents > purchase.balanceUsdCents) {
      setPaymentError(t.purchases.errPaymentExceeds)
      return
    }

    setPaymentSubmitting(true)
    setPaymentError(null)
    try {
      await supplierPaymentsApi.create({
        clientRequestId: paymentRequestId,
        purchaseId: purchase.id,
        amountUsdCents,
        method: paymentMethod,
        reference: paymentReference.trim() || null,
        note: paymentNote.trim() || null,
      })
      setPaymentOpen(false)
      setNotice(t.purchases.paymentSaved)
      await loadPayments()
      await onChanged()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'PAYMENT_EXCEEDS_BALANCE') {
        setPaymentError(t.purchases.errPaymentExceeds)
      } else {
        setPaymentError(t.purchases.errPayment)
      }
    } finally {
      setPaymentSubmitting(false)
    }
  }

  async function handleVoidPayment(payment: SupplierPaymentDto) {
    if (voidingId !== null) return
    if (
      !window.confirm(
        `${t.purchases.voidPaymentConfirm}\n\n${formatMoney(payment.amountUsdCents, 'USD', lang)}`,
      )
    ) {
      return
    }
    setVoidingId(payment.id)
    setActionError(null)
    setNotice(null)
    try {
      await supplierPaymentsApi.void(payment.id)
      setNotice(t.purchases.paymentVoided)
      await loadPayments()
      await onChanged()
    } catch {
      setActionError(t.purchases.errPayment)
    } finally {
      setVoidingId(null)
    }
  }

  function handlePrintDebitNote(ret: PurchaseReturnDto) {
    try {
      printDebitNote({ purchase, ret, settings, lang, strings })
    } catch {
      toast.error(strings.returns.printError)
    }
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" size="sm" onClick={onBack} className="text-muted hover:text-ink">
          {t.purchases.backToList}
        </Button>
        <span className="text-xs text-muted">{t.purchases.receiptDetail}</span>
      </div>

      <section className="overflow-hidden rounded-card border border-line bg-surface">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line p-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-control bg-brand-soft text-brand">
              <Building2 className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-base font-semibold text-ink">
                {purchase.supplierName}
              </h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Badge tone="neutral" className="num">
                  {t.purchases.receiptNo} {purchase.id}
                </Badge>
                {purchase.invoiceRef ? (
                  <Badge tone="neutral" className="num">
                    {t.purchases.invoice} {purchase.invoiceRef}
                  </Badge>
                ) : null}
                <Badge tone="brand">{formatTimestamp(purchase.receivedAt, lang)}</Badge>
                <Badge tone={paymentBadgeTone(purchase.paymentStatus)}>{statusLabel}</Badge>
                {hasReturns ? (
                  <Badge tone="warning">{strings.returns.sectionTitle}</Badge>
                ) : null}
              </div>
            </div>
          </div>
          <div className="text-end">
            <p className="text-xs font-medium text-muted">
              {taxTotal > 0
                ? f.totalWithTax
                : landedTotal > 0
                  ? f.grandTotal
                  : t.purchases.total}
            </p>
            <p className="num text-2xl font-semibold text-ink">
              {formatMoney(grandTotal, 'USD', lang)}
            </p>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
          <Button
            variant="secondary"
            size="sm"
            icon={<Pencil className="size-4" />}
            onClick={onEdit}
            disabled={hasReturns}
            title={hasReturns ? blockedHint : undefined}
          >
            {t.inventory.edit}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<Trash2 className="size-4" />}
            className="text-danger hover:bg-danger-soft"
            onClick={() => void handleDelete()}
            disabled={deleting || hasReturns}
            title={hasReturns ? blockedHint : undefined}
            loading={deleting}
          >
            {t.purchases.deletePurchase}
          </Button>
          <Button
            variant="soft"
            size="sm"
            icon={<RotateCcw className="size-4" />}
            onClick={() => setReturnModalOpen(true)}
            disabled={purchase.lines.length === 0}
          >
            {strings.returns.action}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="ms-auto"
            onClick={openPayment}
            disabled={purchase.balanceUsdCents <= 0}
          >
            {t.purchases.addPayment}
          </Button>
        </div>

        {hasReturns ? (
          <p className="flex items-center gap-2 border-b border-line bg-surface-2/40 px-4 py-2 text-xs text-muted">
            <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
            {blockedHint}
          </p>
        ) : null}

        <div className="grid gap-2 p-4 sm:grid-cols-3">
          <MetaTile label={t.purchases.supplier} value={purchase.supplierName} />
          <MetaTile
            label={t.purchases.invoiceRef}
            value={purchase.invoiceRef ?? '—'}
            mono={Boolean(purchase.invoiceRef)}
          />
          <MetaTile label={t.purchases.actor} value={purchase.actor ?? '—'} />
          <MetaTile
            label={t.purchases.paid}
            value={formatMoney(purchase.paidUsdCents, 'USD', lang)}
          />
          <MetaTile
            label={t.purchases.remaining}
            value={formatMoney(purchase.balanceUsdCents, 'USD', lang)}
          />
          {taxTotal > 0 || taxRateBp > 0 ? (
            <MetaTile
              label={f.taxAmount}
              value={`${formatMoney(taxTotal, 'USD', lang)}${taxRateLabel ? ` (${taxRateLabel})` : ''}`}
              mono
            />
          ) : null}
          {purchase.updatedAt ? (
            <MetaTile
              label={t.purchases.updatedAt}
              value={`${formatTimestamp(purchase.updatedAt, lang)}${purchase.updatedBy ? ` · ${purchase.updatedBy}` : ''}`}
            />
          ) : null}
        </div>

        {actionError ? (
          <p
            role="alert"
            className="mx-4 mb-3 flex items-start gap-2 rounded-control bg-danger-soft px-3 py-2 text-xs text-danger"
          >
            <CircleAlert className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span>{actionError}</span>
          </p>
        ) : null}
        {notice ? (
          <p
            role="status"
            className="mx-4 mb-3 flex items-start gap-2 rounded-control bg-success-soft px-3 py-2 text-xs text-success"
          >
            <CircleCheck className="mt-1 size-4 shrink-0" aria-hidden="true" />
            <span>{notice}</span>
          </p>
        ) : null}

        <div className="thin-scroll overflow-x-auto border-t border-line">
          <table className="w-full min-w-[560px] text-sm">
            <thead className="bg-surface-2/60 text-xs text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 text-start font-medium">
                  {t.purchases.product}
                </th>
                <th scope="col" className="px-3 py-3 text-end font-medium">
                  {t.purchases.qty}
                </th>
                <th scope="col" className="px-3 py-3 text-end font-medium">
                  {t.purchases.unitCost}
                </th>
                <th scope="col" className="px-4 py-3 text-end font-medium">
                  {t.purchases.lineTotal}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line/70">
              {lineRows.map(({ line, landedShare, goodsTotal, effectiveTotal, baseQty, perBase }, index) => {
                const unitLabel = UNIT_LABELS[line.unit]?.[lang] ?? line.unit
                const baseUnitLabel = UNIT_LABELS[lineBaseUnit(line)][lang]
                return (
                  <tr key={`${line.productId}-${index}`} className="align-top transition-colors hover:bg-surface-2/40">
                    <td className="px-4 py-3">
                      <p className="text-xs font-medium text-ink">
                        {displayName(line, lang, line.sku)}
                      </p>
                      <p dir="ltr" className="num mt-1 text-xs text-muted">
                        {line.sku}
                      </p>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-end">
                      <span className="num text-xs text-ink">
                        {formatQty(line.qty, lang)} {unitLabel}
                      </span>
                      {line.unitFactor > 1 && line.baseQty ? (
                        <span className="num block text-xs text-muted">
                          = {formatQty(line.baseQty, lang)} {baseUnitLabel}
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-end">
                      <span dir="ltr" className="num text-xs text-ink">
                        {formatMoney(line.unitCostUsdCents, 'USD', lang)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-end">
                      {landedShare > 0 ? (
                        <>
                          <p className="num text-xs font-semibold text-ink">
                            {formatMoney(effectiveTotal, 'USD', lang)}
                          </p>
                          <p className="text-xs text-brand">{f.inclLanded}</p>
                          <p className="num text-xs text-muted">
                            {formatMoney(goodsTotal, 'USD', lang)} +{' '}
                            {formatMoney(landedShare, 'USD', lang)}
                          </p>
                          {baseQty > 0 ? (
                            <p className="num text-xs text-muted">
                              {formatMoney(perBase, 'USD', lang)} / {baseUnitLabel}
                            </p>
                          ) : null}
                        </>
                      ) : (
                        <span className="num text-xs font-medium text-ink">
                          {formatMoney(goodsTotal, 'USD', lang)}
                        </span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-line bg-surface-2/60">
                <td className="px-4 py-3 text-xs text-muted" colSpan={2}>
                  {t.purchases.linesLabel}: {purchase.lines.length} ({t.purchases.qty}: {totalQty})
                </td>
                <td className="px-3 py-3 text-end text-xs font-semibold text-ink">
                  {t.purchases.total}
                </td>
                <td className="num px-4 py-3 text-end text-sm font-semibold text-ink">
                  {formatMoney(purchase.totalCostUsdCents, 'USD', lang)}
                </td>
              </tr>
              {taxTotal > 0 ? (
                <tr className="border-t border-line/70 bg-surface-2/40">
                  <td colSpan={3} className="px-4 py-2 text-end text-xs text-muted">
                    {f.taxRow}
                    {taxRateLabel ? ` (${taxRateLabel})` : ''}
                  </td>
                  <td className="num px-4 py-2 text-end text-xs font-medium text-ink">
                    {formatMoney(taxTotal, 'USD', lang)}
                  </td>
                </tr>
              ) : null}
              {landedTotal > 0 ? (
                <tr className="border-t border-line/70 bg-surface-2/40">
                  <td colSpan={3} className="px-4 py-2 text-end text-xs text-muted">
                    {f.landedRow}
                  </td>
                  <td className="num px-4 py-2 text-end text-xs font-medium text-ink">
                    {formatMoney(landedTotal, 'USD', lang)}
                  </td>
                </tr>
              ) : null}
              {landedTotal > 0 || taxTotal > 0 ? (
                <tr className="border-t border-line bg-surface-2/60">
                  <td colSpan={3} className="px-4 py-3 text-end text-xs font-semibold text-ink">
                    {taxTotal > 0 ? f.totalWithTax : f.grandTotal}
                  </td>
                  <td className="num px-4 py-3 text-end text-sm font-semibold text-ink">
                    {formatMoney(grandTotal, 'USD', lang)}
                  </td>
                </tr>
              ) : null}
              {returnsTotal > 0 ? (
                <tr className="border-t border-line/70 bg-surface-2/40">
                  <td colSpan={3} className="px-4 py-2 text-end text-xs text-muted">
                    {strings.returns.returnsTotalRow}
                  </td>
                  <td className="num px-4 py-2 text-end text-xs font-medium text-danger">
                    −{formatMoney(returnsTotal, 'USD', lang)}
                  </td>
                </tr>
              ) : null}
            </tfoot>
          </table>
        </div>

        {landedTotal > 0 && purchase.landedCostNote ? (
          <div className="border-t border-line px-4 py-3">
            <p className="text-xs font-medium text-muted">{f.landedNote}</p>
            <p className="mt-1 whitespace-pre-wrap text-xs text-ink">
              {purchase.landedCostNote}
            </p>
          </div>
        ) : null}

        {purchase.note ? (
          <div className="border-t border-line p-4">
            <p className="text-xs font-medium text-muted">{t.purchases.note}</p>
            <p className="mt-1 whitespace-pre-wrap text-xs text-ink">
              {purchase.note}
            </p>
          </div>
        ) : null}

        {/* Purchase returns (hidden while none exist and no load error) */}
        {returnsList.length > 0 || returnsError !== null ? (
          <div className="border-t border-line p-4">
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <h2 className="flex items-center gap-2 font-display text-sm font-semibold text-ink">
                <RotateCcw className="size-4 text-brand" aria-hidden="true" />
                {strings.returns.sectionTitle}
              </h2>
              {returnsList.length > 0 ? (
                <Badge tone="warning" className="num">
                  {returnsList.length}
                </Badge>
              ) : null}
              {returnsList.length === 0 ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void loadReturns()}
                  className="ms-auto h-8"
                >
                  {strings.common.retry}
                </Button>
              ) : null}
            </div>
            {returnsError !== null ? (
              <p
                role="alert"
                className="flex items-center gap-2 rounded-control bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                <CircleAlert className="size-4 shrink-0" aria-hidden="true" />
                {returnsError}
              </p>
            ) : null}
            {returnsList.length > 0 ? (
              <ul className="space-y-2">
                {returnsList.map((ret) => {
                  const reasonText = returnReasonLabel(ret.reason, strings, lang)
                  const itemsSummary = ret.items
                    .map((item) => {
                      const unitLabel = UNIT_LABELS[item.unit]?.[lang] ?? item.unit
                      return `${displayName(item, lang, item.sku)} × ${formatQty(item.qty, lang)} ${unitLabel}`
                    })
                    .join(' · ')
                  return (
                    <li
                      key={ret.id}
                      className="rounded-control border border-line bg-surface-2/40 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              dir="ltr"
                              className="num inline-flex items-center rounded-control border border-line bg-surface px-2 py-1 text-xs font-semibold text-ink"
                            >
                              {ret.returnNo}
                            </span>
                            <span className="num text-xs text-muted">
                              {formatBusinessDate(ret.businessDate, lang)}
                            </span>
                            <span className="num text-xs font-semibold text-ink">
                              {formatMoney(ret.totalUsdCents, 'USD', lang)}
                            </span>
                          </div>
                          <p className="mt-2 text-xs text-muted" title={itemsSummary}>
                            {itemsSummary}
                          </p>
                          {reasonText || ret.note ? (
                            <p className="mt-1 text-xs text-muted">
                              {reasonText ? (
                                <>
                                  <span className="font-medium text-ink">
                                    {strings.returns.debitNote.reason}:
                                  </span>{' '}
                                  {reasonText}
                                </>
                              ) : null}
                              {reasonText && ret.note ? ' · ' : null}
                              {ret.note ? (
                                <span className="whitespace-pre-wrap">{ret.note}</span>
                              ) : null}
                            </p>
                          ) : null}
                        </div>
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Printer className="size-4" />}
                          onClick={() => handlePrintDebitNote(ret)}
                          className="shrink-0"
                        >
                          {strings.returns.printDebitNote}
                        </Button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="border-t border-line p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="font-display text-sm font-semibold text-ink">
              {t.purchases.payments}
            </h2>
          </div>
          {payments.length === 0 ? (
            <p className="rounded-control border border-dashed border-line bg-surface-2/40 px-3 py-4 text-center text-xs text-muted">
              {t.purchases.paymentsEmpty}
            </p>
          ) : (
            <ul className="divide-y divide-line/70 overflow-hidden rounded-control border border-line">
              {payments.map((payment) => (
                <li key={payment.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="num text-xs font-medium text-ink">
                      {formatMoney(payment.amountUsdCents, 'USD', lang)}
                      <span
                        className={cn(
                          'ms-2 text-xs font-normal',
                          payment.offsetSaleId ? 'font-medium text-accent' : 'text-muted',
                        )}
                      >
                        {payment.offsetSaleId
                          ? lang === 'ar'
                            ? 'مقاصة فاتورة بيع'
                            : 'Sale offset'
                          : payment.method === 'shamcash'
                            ? t.history.methodShamcash
                            : t.history.methodCash}
                      </span>
                    </p>
                    <p className="text-xs text-muted">
                      <span className="num">{formatTimestamp(payment.paidAt, lang)}</span>
                      {payment.offsetReceiptNo
                        ? ` · ${payment.offsetReceiptNo}`
                        : payment.reference
                          ? ` · ${payment.reference}`
                          : ''}
                      {payment.note ? ` · ${payment.note}` : ''}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    className="text-danger hover:bg-danger-soft"
                    onClick={() => void handleVoidPayment(payment)}
                    disabled={voidingId === payment.id}
                  >
                    {t.purchases.voidPayment}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {returnModalOpen ? (
        <PurchaseReturnModal
          open={returnModalOpen}
          purchase={purchase}
          onClose={() => setReturnModalOpen(false)}
          onChanged={async () => {
            await onChanged()
            await loadReturns()
          }}
        />
      ) : null}

      <Modal
        open={paymentOpen}
        onClose={() => {
          if (!paymentSubmitting) setPaymentOpen(false)
        }}
        size="sm"
        dismissible={!paymentSubmitting}
        title={t.purchases.addPayment}
        description={
          <>
            {purchase.supplierName} · {t.purchases.remaining}:{' '}
            <span className="num">{formatMoney(purchase.balanceUsdCents, 'USD', lang)}</span>
          </>
        }
        closeLabel={t.purchases.cancel}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setPaymentOpen(false)}
              disabled={paymentSubmitting}
            >
              {t.purchases.cancel}
            </Button>
            <Button type="submit" form="supplier-payment-form" loading={paymentSubmitting}>
              {t.purchases.savePayment}
            </Button>
          </>
        }
      >
        <form
          id="supplier-payment-form"
          onSubmit={(event) => void submitPayment(event)}
          noValidate
          className="space-y-4"
        >
          <Field label={t.purchases.paymentAmount} htmlFor="supplier-payment-amount">
            <Input
              id="supplier-payment-amount"
              inputMode="decimal"
              autoComplete="off"
              value={paymentAmount}
              onChange={(event) => setPaymentAmount(event.target.value)}
              className="num"
              data-autofocus
            />
          </Field>
          <Field label={t.purchases.paymentMethod} htmlFor="supplier-payment-method">
            <Select
              id="supplier-payment-method"
              value={paymentMethod}
              onChange={(event) => setPaymentMethod(event.target.value as PaymentMethod)}
            >
              <option value="cash">{t.checkout.cash}</option>
              <option value="shamcash">{t.checkout.shamcash}</option>
            </Select>
          </Field>
          <Field label={t.purchases.paymentReference} htmlFor="supplier-payment-reference">
            <Input
              id="supplier-payment-reference"
              value={paymentReference}
              onChange={(event) => setPaymentReference(event.target.value)}
              maxLength={100}
              autoComplete="off"
            />
          </Field>
          <Field label={t.purchases.paymentNote} htmlFor="supplier-payment-note">
            <Input
              id="supplier-payment-note"
              value={paymentNote}
              onChange={(event) => setPaymentNote(event.target.value)}
              maxLength={1000}
              autoComplete="off"
            />
          </Field>
          {paymentError ? (
            <p role="alert" className="flex items-start gap-2 text-xs text-danger">
              <CircleAlert className="mt-1 size-4 shrink-0" aria-hidden="true" />
              <span>{paymentError}</span>
            </p>
          ) : null}
        </form>
      </Modal>
    </div>
  )
}
