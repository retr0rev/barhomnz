/**
 * Sales history panel (Task 12) + refund dialog (Task 14 UI).
 *
 * Lists `GET /api/sales` for a business-date range, newest first, and offers
 * per-row actions:
 * - Print: the 80mm thermal receipt (`printReceipt`).
 * - Download PDF: `generateReceiptPdf` + a blob download link.
 * - Refund: full-sale reversal through `POST /api/sales/:id/refunds`.
 *
 * Receipts always render from the immutable sale snapshot via
 * `saleToReceiptDto`; after a refund the row's print/PDF actions switch to
 * the refund variant (`refundToReceiptDto`, `kind: 'refund'`,
 * `originalReceiptNo`). A refund uses one `clientRequestId` per dialog
 * intent — retries reuse it, a new dialog or a success regenerates it.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ReceiptDto, SaleDto } from '../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  refundsApi,
  salesApi,
  type RefundDto,
} from '../lib/api'
import { formatMoneyMinor } from '../lib/format'
import { generateReceiptPdf } from '../lib/pdf'
import { printReceipt, type ReceiptPrintOptions } from '../lib/receipt'
import { refundToReceiptDto, saleToReceiptDto } from '../lib/receiptFromSale'
import { useI18n } from '../i18n'
import { Badge, Button, Icon, IconButton, useEscapeKey } from './ui'

const INPUT_CLASS =
  'rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

/** Today's local calendar date (`YYYY-MM-DD`) for the default range. */
function localToday(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** Middle-truncate long ShamCash numbers while keeping both ends visible. */
function truncateMiddle(value: string, max = 14): string {
  if (value.length <= max) return value
  const tail = Math.ceil((max - 1) / 2)
  const head = max - 1 - tail
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

/** `HH:MM` from a UTC ISO timestamp, or null when not parseable. */
function timeFromIso(value: string): string | null {
  return /^\d{2}:\d{2}$/.test(value.slice(11, 16)) ? value.slice(11, 16) : null
}

export interface SalesHistoryProps {
  open: boolean
  onClose: () => void
  /** Called after a successful refund; the POS refreshes its product list. */
  onRefunded?: () => void
}

interface DateRange {
  from: string
  to: string
}

export function SalesHistory({ open, onClose, onRefunded }: SalesHistoryProps) {
  const { t, lang } = useI18n()

  const [from, setFrom] = useState(localToday)
  const [to, setTo] = useState(localToday)
  const [applied, setApplied] = useState<DateRange>(() => ({
    from: localToday(),
    to: localToday(),
  }))
  const [sales, setSales] = useState<SaleDto[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [pdfBusyId, setPdfBusyId] = useState<number | null>(null)

  // Refunds recorded in this session, keyed by sale id (for the refund
  // receipt variant + the inline "Refunded" state).
  const [refunds, setRefunds] = useState<Record<number, RefundDto>>({})
  const [refundSale, setRefundSale] = useState<SaleDto | null>(null)
  const [refundRequestId, setRefundRequestId] = useState('')
  const [shamcashConfirmed, setShamcashConfirmed] = useState(false)
  const [externalRef, setExternalRef] = useState('')
  const [refundSubmitting, setRefundSubmitting] = useState(false)
  const [refundError, setRefundError] = useState<string | null>(null)

  const load = useCallback(
    async (range: DateRange) => {
      setLoading(true)
      setLoadError(null)
      try {
        const rows = await salesApi.list({
          from: range.from || undefined,
          to: range.to || undefined,
        })
        setSales(Array.isArray(rows) ? rows : [])
      } catch {
        setLoadError(t.history.loadError)
      } finally {
        setLoading(false)
      }
    },
    [t],
  )

  useEffect(() => {
    if (!open) return
    void load(applied)
  }, [open, applied, load])

  function isRefunded(sale: SaleDto): boolean {
    return sale.status === 'refunded' || refunds[sale.id] !== undefined
  }

  function receiptFor(sale: SaleDto): ReceiptDto {
    const refund = refunds[sale.id]
    return refund ? refundToReceiptDto(refund, sale) : saleToReceiptDto(sale)
  }

  function printOptions(sale: SaleDto): ReceiptPrintOptions {
    return isRefunded(sale)
      ? { lang, kind: 'refund', originalReceiptNo: sale.receiptNo }
      : { lang }
  }

  function handlePrint(sale: SaleDto): void {
    setActionError(null)
    printReceipt(receiptFor(sale), printOptions(sale))
  }

  async function handleDownloadPdf(sale: SaleDto): Promise<void> {
    setPdfBusyId(sale.id)
    setActionError(null)
    try {
      const blob = await generateReceiptPdf(receiptFor(sale), printOptions(sale))
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `receipt-${sale.receiptNo}.pdf`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch {
      setActionError(t.history.errGeneric)
    } finally {
      setPdfBusyId(null)
    }
  }

  function openRefund(sale: SaleDto): void {
    setRefundSale(sale)
    // One idempotency key per refund intent: retries inside this dialog
    // reuse it; a success or a fresh dialog generates a new one.
    setRefundRequestId(newClientRequestId())
    setShamcashConfirmed(false)
    setExternalRef('')
    setRefundError(null)
    setActionError(null)
  }

  function closeRefund(): void {
    if (!refundSubmitting) {
      setRefundSale(null)
    }
  }

  function refundErrorMessage(error: unknown): string {
    if (error instanceof ApiRequestError) {
      switch (error.code) {
        case 'NO_OPEN_SHIFT':
          return t.history.errNoOpenShift
        case 'ALREADY_REFUNDED':
          return t.history.errAlreadyRefunded
        case 'SHAMCASH_REFUND_NOT_CONFIRMED':
          return t.history.errShamcashNotConfirmed
        default:
          return t.history.errGeneric
      }
    }
    return t.history.errGeneric
  }

  async function confirmRefund(): Promise<void> {
    if (!refundSale) return
    const sale = refundSale
    const isShamcash = sale.paymentMethod === 'shamcash'
    if (isShamcash && !shamcashConfirmed) {
      setRefundError(t.history.errShamcashNotConfirmed)
      return
    }

    setRefundSubmitting(true)
    setRefundError(null)
    try {
      const refund = await refundsApi.create(sale.id, {
        clientRequestId: refundRequestId,
        shamcashSentConfirmed: isShamcash ? true : undefined,
        externalRef: externalRef.trim() || null,
      })
      setRefunds((previous) => ({ ...previous, [sale.id]: refund }))
      setRefundSale(null)
      setRefundRequestId(newClientRequestId())
      setSuccessMessage(t.history.refundSuccess)
      await load(applied)
      onRefunded?.()
    } catch (error) {
      if (
        error instanceof ApiRequestError &&
        error.code === 'ALREADY_REFUNDED'
      ) {
        void load(applied)
      }
      setRefundError(refundErrorMessage(error))
    } finally {
      setRefundSubmitting(false)
    }
  }

  // Esc closes the topmost surface only: the refund dialog when it is open,
  // otherwise the history drawer itself (Task 16 a11y).
  useEscapeKey(open && refundSale !== null, closeRefund)
  useEscapeKey(open && refundSale === null, onClose)

  if (!open) return null

  const refundTotal =
    refundSale !== null
      ? formatMoneyMinor(refundSale.totalDueMinor, refundSale.paymentCurrency, lang)
      : ''
  const refundMethod =
    refundSale?.paymentMethod === 'shamcash'
      ? t.history.methodShamcash
      : t.history.methodCash
  const confirmDisabled =
    refundSubmitting ||
    (refundSale?.paymentMethod === 'shamcash' && !shamcashConfirmed)

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40"
      role="dialog"
      aria-modal="true"
      aria-label={t.history.title}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !refundSale) onClose()
      }}
    >
      <div className="absolute inset-y-0 end-0 flex w-full max-w-2xl flex-col border-s border-border bg-card shadow-xl">
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">{t.history.title}</h2>
            {successMessage ? (
              <p role="status" className="mt-0.5 text-sm text-emerald-700">
                {successMessage}
              </p>
            ) : null}
          </div>
          <IconButton aria-label={t.history.close} onClick={onClose}>
            <Icon name="close" className="h-4 w-4" />
          </IconButton>
        </header>

        <div className="flex flex-wrap items-end gap-2 border-b border-border px-5 py-3">
          <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
            {t.history.dateFrom}
            <input
              type="date"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
            {t.history.dateTo}
            <input
              type="date"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              className={INPUT_CLASS}
            />
          </label>
          <Button
            variant="secondary"
            className="px-3 py-2 text-xs"
            onClick={() => setApplied({ from, to })}
          >
            {t.history.apply}
          </Button>
          <Button
            variant="ghost"
            className="px-3 py-2 text-xs"
            onClick={() => void load(applied)}
            disabled={loading}
          >
            {t.history.refresh}
          </Button>
        </div>

        <div className="flex-1 overflow-y-auto">
          {actionError ? (
            <p role="alert" className="px-5 pt-3 text-sm text-rose-600">
              {actionError}
            </p>
          ) : null}

          {loading ? (
            <div className="space-y-2 px-5 py-3">
              {Array.from({ length: 4 }, (_, index) => (
                <div
                  key={index}
                  className="h-20 animate-pulse rounded-lg border border-border bg-slate-50"
                />
              ))}
            </div>
          ) : loadError ? (
            <div className="px-5 py-10 text-center">
              <p className="text-sm font-medium text-rose-600">{loadError}</p>
              <Button
                variant="secondary"
                className="mt-3 px-3 py-1.5 text-xs"
                onClick={() => void load(applied)}
              >
                {t.history.refresh}
              </Button>
            </div>
          ) : sales.length === 0 ? (
            <div className="px-5 py-16 text-center">
              <p className="text-sm font-medium text-slate-500">{t.history.noSales}</p>
            </div>
          ) : (
            <ul className="divide-y divide-border">
              {sales.map((sale) => {
                const refunded = isRefunded(sale)
                const methodLabel =
                  sale.paymentMethod === 'shamcash'
                    ? t.history.methodShamcash
                    : t.history.methodCash
                const itemCount = sale.lines.reduce(
                  (sum, line) => sum + (Number.isFinite(line.qty) ? line.qty : 0),
                  0,
                )
                const shamcashNo = sale.shamcashReceiptNo?.trim() ?? ''
                const time = timeFromIso(sale.createdAt)
                return (
                  <li key={sale.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold tabular-nums text-ink">
                            {sale.receiptNo}
                          </span>
                          <Badge tone="neutral">{methodLabel}</Badge>
                          {refunded ? (
                            <Badge tone="warning">{t.history.statusRefunded}</Badge>
                          ) : null}
                          {shamcashNo ? (
                            <span
                              dir="ltr"
                              title={shamcashNo}
                              className="rounded bg-slate-100 px-1.5 py-0.5 text-xs tabular-nums text-slate-600"
                            >
                              {truncateMiddle(shamcashNo)}
                            </span>
                          ) : null}
                        </div>
                        <p className="text-xs text-slate-500">
                          <span className="tabular-nums">{sale.businessDate}</span>
                          {time ? <span className="tabular-nums"> · {time}</span> : null}
                          {' · '}
                          <span className="tabular-nums">{itemCount}</span>{' '}
                          {t.history.items}
                        </p>
                      </div>
                      <span className="text-sm font-semibold tabular-nums text-ink">
                        {formatMoneyMinor(sale.totalDueMinor, sale.paymentCurrency, lang)}
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        className="px-2.5 py-1 text-xs"
                        onClick={() => handlePrint(sale)}
                      >
                        {t.history.print}
                      </Button>
                      <Button
                        variant="secondary"
                        className="px-2.5 py-1 text-xs"
                        onClick={() => void handleDownloadPdf(sale)}
                        disabled={pdfBusyId === sale.id}
                      >
                        {t.history.downloadPdf}
                      </Button>
                      {!refunded ? (
                        <Button
                          variant="danger"
                          className="px-2.5 py-1 text-xs"
                          onClick={() => openRefund(sale)}
                        >
                          {t.history.refund}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      {refundSale ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-label={t.history.refundTitle}
          onMouseDown={(event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) closeRefund()
          }}
        >
          <div className="w-full max-w-sm space-y-4 rounded-xl border border-border bg-card p-5 shadow-xl">
            <div>
              <h3 className="text-base font-semibold text-ink">
                {t.history.refundTitle}
              </h3>
              <p className="mt-1 text-sm text-slate-500">{t.history.refundBody}</p>
            </div>

            <dl className="space-y-1.5 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <SummaryRow label={t.history.receiptNo} value={refundSale.receiptNo} />
              <SummaryRow label={t.history.total} value={refundTotal} />
              <SummaryRow label={t.history.method} value={refundMethod} />
            </dl>

            {refundSale.paymentMethod === 'shamcash' ? (
              <div className="space-y-3">
                <label className="flex items-start gap-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    checked={shamcashConfirmed}
                    onChange={(event) => setShamcashConfirmed(event.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary/30"
                  />
                  <span>{t.history.shamcashSentConfirm}</span>
                </label>
                <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
                  {t.history.externalRef}
                  <input
                    type="text"
                    maxLength={100}
                    value={externalRef}
                    onChange={(event) => setExternalRef(event.target.value)}
                    className={`w-full ${INPUT_CLASS}`}
                  />
                </label>
              </div>
            ) : null}

            {refundError ? (
              <p role="alert" className="text-sm text-rose-600">
                {refundError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button
                variant="secondary"
                onClick={closeRefund}
                disabled={refundSubmitting}
              >
                {t.history.cancel}
              </Button>
              <Button
                variant="danger"
                onClick={() => void confirmRefund()}
                disabled={confirmDisabled}
              >
                {t.history.confirmRefund}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-slate-600">{label}</dt>
      <dd className="font-medium tabular-nums text-ink">{value}</dd>
    </div>
  )
}
