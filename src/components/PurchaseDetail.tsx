/**
 * Full receipt view for one purchase (opening stock, supplier deliveries)
 * with 1.4 edit/delete and supplier payment voucher management.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { PaymentMethod } from '../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  purchasesApi,
  supplierPaymentsApi,
  type PurchaseDto,
  type SupplierPaymentDto,
} from '../lib/api'
import { usdInputToCents } from '../lib/inventory'
import { formatUsdCents } from '../lib/format'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Badge, Button, Icon } from './ui'

const DATE_LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-SY-u-nu-latn',
}

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function formatTimestamp(value: string, lang: Lang): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(DATE_LOCALES[lang], {
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(date)
}

function MetaTile({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-lg border border-border bg-canvas/50 px-3 py-2">
      <p className="text-[11px] font-medium text-slate-500">{label}</p>
      <p className={`mt-0.5 truncate text-sm text-ink ${mono ? 'font-mono' : ''}`} title={value}>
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
  const [payments, setPayments] = useState<SupplierPaymentDto[]>([])
  const [actionError, setActionError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [voidingId, setVoidingId] = useState<number | null>(null)
  const deleteRequestIdRef = useRef(newClientRequestId())

  useEffect(() => {
    deleteRequestIdRef.current = newClientRequestId()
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

  const totalQty = purchase.lines.reduce(
    (sum, line) => sum + (Number.isFinite(line.baseQty) ? line.baseQty : line.qty),
    0,
  )
  const backIcon = lang === 'ar' ? 'chevron-right' : 'chevron-left'
  const statusLabel =
    purchase.paymentStatus === 'paid'
      ? t.purchases.paymentStatusPaid
      : purchase.paymentStatus === 'partial'
        ? t.purchases.paymentStatusPartial
        : t.purchases.paymentStatusUnpaid

  async function handleDelete() {
    if (deleting) return
    if (!window.confirm(`${t.purchases.deleteConfirm}\n\n${purchase.supplierName}`)) return
    setDeleting(true)
    setActionError(null)
    setNotice(null)
    try {
      await purchasesApi.remove(purchase.id, deleteRequestIdRef.current)
      onDeleted()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'INSUFFICIENT_STOCK') {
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
    if (!window.confirm(`${t.purchases.voidPaymentConfirm}\n\n${formatUsdCents(payment.amountUsdCents, lang)}`)) {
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

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-4 lg:p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button variant="ghost" className="px-2.5 py-1.5 text-sm" onClick={onBack}>
          <Icon name={backIcon} className="h-4 w-4" />
          {t.purchases.backToList}
        </Button>
        <span className="text-xs text-slate-400">{t.purchases.receiptDetail}</span>
      </div>

      <section className="overflow-hidden rounded-xl border border-border bg-card shadow-card">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b border-border p-5">
          <div className="flex min-w-0 items-start gap-3">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary ring-1 ring-inset ring-primary/20">
              <Icon name="purchases" className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate text-lg font-semibold text-ink">{purchase.supplierName}</h1>
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <Badge tone="neutral">
                  {t.purchases.receiptNo} {purchase.id}
                </Badge>
                {purchase.invoiceRef ? (
                  <Badge tone="neutral">
                    {t.purchases.invoice} {purchase.invoiceRef}
                  </Badge>
                ) : null}
                <Badge tone="success">{formatTimestamp(purchase.receivedAt, lang)}</Badge>
                <Badge tone={paymentBadgeTone(purchase.paymentStatus)}>{statusLabel}</Badge>
              </div>
            </div>
          </div>
          <div className="text-end">
            <p className="text-xs font-medium text-slate-500">{t.purchases.total}</p>
            <p className="text-2xl font-semibold tabular-nums text-ink">
              {formatUsdCents(purchase.totalCostUsdCents, lang)}
            </p>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
          <Button variant="secondary" className="px-3 py-1.5 text-xs" onClick={onEdit}>
            {t.inventory.edit}
          </Button>
          <Button
            variant="ghost"
            className="px-3 py-1.5 text-xs text-rose-600 hover:bg-rose-50"
            onClick={() => void handleDelete()}
            disabled={deleting}
          >
            {t.purchases.deletePurchase}
          </Button>
          <Button
            variant="secondary"
            className="ms-auto px-3 py-1.5 text-xs"
            onClick={openPayment}
            disabled={purchase.balanceUsdCents <= 0}
          >
            {t.purchases.addPayment}
          </Button>
        </div>

        <div className="grid gap-2 p-4 sm:grid-cols-3">
          <MetaTile label={t.purchases.supplier} value={purchase.supplierName} />
          <MetaTile
            label={t.purchases.invoiceRef}
            value={purchase.invoiceRef ?? '—'}
            mono={Boolean(purchase.invoiceRef)}
          />
          <MetaTile label={t.purchases.actor} value={purchase.actor ?? '—'} />
          <MetaTile label={t.purchases.paid} value={formatUsdCents(purchase.paidUsdCents, lang)} />
          <MetaTile
            label={t.purchases.remaining}
            value={formatUsdCents(purchase.balanceUsdCents, lang)}
          />
          {purchase.updatedAt ? (
            <MetaTile
              label={t.purchases.updatedAt}
              value={`${formatTimestamp(purchase.updatedAt, lang)}${purchase.updatedBy ? ` · ${purchase.updatedBy}` : ''}`}
            />
          ) : null}
        </div>

        {actionError ? (
          <p role="alert" className="px-4 pb-3 text-sm text-rose-600">
            {actionError}
          </p>
        ) : null}
        {notice ? (
          <p role="status" className="px-4 pb-3 text-sm text-emerald-700">
            {notice}
          </p>
        ) : null}

        <div className="border-t border-border">
          <table className="w-full text-sm">
            <thead className="bg-canvas/60 text-[11px] text-slate-500">
              <tr>
                <th scope="col" className="px-4 py-2 text-start font-medium">
                  {t.purchases.product}
                </th>
                <th scope="col" className="px-3 py-2 text-end font-medium">
                  {t.purchases.qty}
                </th>
                <th scope="col" className="px-3 py-2 text-end font-medium">
                  {t.purchases.unitCost}
                </th>
                <th scope="col" className="px-4 py-2 text-end font-medium">
                  {t.purchases.lineTotal}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {purchase.lines.map((line, index) => (
                <tr key={`${line.productId}-${index}`} className="transition-colors hover:bg-canvas/50">
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-ink">{displayName(line, lang, line.sku)}</p>
                    <p className="font-mono text-[11px] text-slate-400">{line.sku}</p>
                  </td>
                  <td className="px-3 py-2.5 text-end tabular-nums text-slate-700">
                    {line.qty} {t.units[line.unit] ?? line.unit}
                    {line.unitFactor > 1 && line.baseQty ? (
                      <span className="block text-[10px] text-slate-400">
                        = {line.baseQty}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-3 py-2.5 text-end tabular-nums text-slate-700">
                    {formatUsdCents(line.unitCostUsdCents, lang)}
                  </td>
                  <td className="px-4 py-2.5 text-end font-medium tabular-nums text-ink">
                    {formatUsdCents(line.lineTotalUsdCents, lang)}
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-border bg-canvas/60">
                <td className="px-4 py-3 text-xs text-slate-500" colSpan={2}>
                  {t.purchases.linesLabel}: {purchase.lines.length} ({t.purchases.qty}: {totalQty})
                </td>
                <td className="px-3 py-3 text-end text-sm font-semibold text-ink">
                  {t.purchases.total}
                </td>
                <td className="px-4 py-3 text-end text-base font-semibold tabular-nums text-ink">
                  {formatUsdCents(purchase.totalCostUsdCents, lang)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {purchase.note ? (
          <div className="border-t border-border p-4">
            <p className="text-[11px] font-medium text-slate-500">{t.purchases.note}</p>
            <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-slate-700">
              {purchase.note}
            </p>
          </div>
        ) : null}

        <div className="border-t border-border p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">{t.purchases.payments}</h2>
          </div>
          {payments.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-slate-500">
              {t.purchases.paymentsEmpty}
            </p>
          ) : (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {payments.map((payment) => (
                <li key={payment.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                  <div className="min-w-0 flex-1">
                    <p className="font-medium tabular-nums text-ink">
                      {formatUsdCents(payment.amountUsdCents, lang)}
                      <span className="ms-2 text-xs font-normal text-slate-500">
                        {payment.method === 'shamcash'
                          ? t.history.methodShamcash
                          : t.history.methodCash}
                      </span>
                    </p>
                    <p className="text-xs text-slate-500">
                      <span className="tabular-nums">{formatTimestamp(payment.paidAt, lang)}</span>
                      {payment.reference ? ` · ${payment.reference}` : ''}
                      {payment.note ? ` · ${payment.note}` : ''}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    className="px-2 py-1 text-xs text-rose-600 hover:bg-rose-50"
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

      {paymentOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={t.purchases.addPayment}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !paymentSubmitting) {
              setPaymentOpen(false)
            }
          }}
        >
          <form
            onSubmit={(event) => void submitPayment(event)}
            className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in"
          >
            <h2 className="text-base font-semibold text-ink">{t.purchases.addPayment}</h2>
            <p className="text-xs text-slate-500">
              {purchase.supplierName} · {t.purchases.remaining}:{' '}
              <span className="tabular-nums">
                {formatUsdCents(purchase.balanceUsdCents, lang)}
              </span>
            </p>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.purchases.paymentAmount}</span>
              <input
                inputMode="decimal"
                autoComplete="off"
                value={paymentAmount}
                onChange={(event) => setPaymentAmount(event.target.value)}
                className={INPUT_CLASS}
                autoFocus
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.purchases.paymentMethod}</span>
              <select
                value={paymentMethod}
                onChange={(event) => setPaymentMethod(event.target.value as PaymentMethod)}
                className={INPUT_CLASS}
              >
                <option value="cash">{t.checkout.cash}</option>
                <option value="shamcash">{t.checkout.shamcash}</option>
              </select>
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.purchases.paymentReference}</span>
              <input
                value={paymentReference}
                onChange={(event) => setPaymentReference(event.target.value)}
                maxLength={100}
                className={INPUT_CLASS}
              />
            </label>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-slate-600">{t.purchases.paymentNote}</span>
              <input
                value={paymentNote}
                onChange={(event) => setPaymentNote(event.target.value)}
                maxLength={1000}
                className={INPUT_CLASS}
              />
            </label>
            {paymentError ? (
              <p role="alert" className="text-sm text-rose-600">
                {paymentError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button
                variant="secondary"
                onClick={() => setPaymentOpen(false)}
                disabled={paymentSubmitting}
              >
                {t.purchases.cancel}
              </Button>
              <Button type="submit" disabled={paymentSubmitting}>
                {t.purchases.savePayment}
              </Button>
            </div>
          </form>
        </div>
      ) : null}
    </div>
  )
}
