/**
 * Sales history panel + customer returns dialog (1.4 partial returns).
 *
 * Lists `GET /api/sales` and `GET /api/returns` for a business-date range.
 * Each row can print the original receipt, print its latest return receipt,
 * or open the return dialog with the remaining returnable quantities.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import type {
  ProductUnit,
  ReceiptDto,
  ReturnReason,
  SaleDto,
  SaleLineDto,
} from '../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  refundsApi,
  salesApi,
  type RefundDto,
} from '../lib/api'
import { formatBusinessDate, formatItemCount, formatMoneyMinor } from '../lib/format'
import { generateReceiptPdf } from '../lib/pdf'
import { printReceipt, type ReceiptPrintOptions } from '../lib/receipt'
import {
  formatSaleTime,
  refundToReceiptDto,
  saleToReceiptDto,
} from '../lib/receiptFromSale'
import { useI18n } from '../i18n'
import { saveBlob } from '../lib/download'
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

export interface SalesHistoryProps {
  open: boolean
  onClose: () => void
  /** Called after a successful return; the POS refreshes its product list. */
  onRefunded?: () => void
}

interface DateRange {
  from: string
  to: string
}

interface LineReturnState {
  line: SaleLineDto
  returnedQty: number
  remainingQty: number
  remainingUsdCents: number
  remainingMinor: number
}

interface ReturnDraftLine {
  qty: string
  restock: boolean
}

function baseUnitOf(unit: ProductUnit): 'piece' | 'kg' {
  return unit === 'kg' ? 'kg' : 'piece'
}

/** Remaining returnable state of every line of a sale (quantities in base units). */
function lineStatesForSale(sale: SaleDto, returns: RefundDto[]): LineReturnState[] {
  const prior = new Map<number, { qty: number; usd: number; minor: number }>()
  for (const refund of returns) {
    for (const item of refund.items) {
      const current = prior.get(item.saleItemId) ?? { qty: 0, usd: 0, minor: 0 }
      current.qty += item.qty
      current.usd += item.refundUsdCents
      current.minor += item.refundPaymentMinor
      prior.set(item.saleItemId, current)
    }
  }
  return sale.lines.map((line) => {
    const used = prior.get(line.id) ?? { qty: 0, usd: 0, minor: 0 }
    const soldBaseQty = line.baseQty > 0 ? line.baseQty : line.qty
    return {
      line,
      returnedQty: used.qty,
      remainingQty: Math.max(soldBaseQty - used.qty, 0),
      remainingUsdCents: Math.max(line.netLineTotalUsdCents - used.usd, 0),
      remainingMinor: Math.max(line.netLineTotalMinor - used.minor, 0),
    }
  })
}

function returnLinePreview(
  state: LineReturnState,
  requestedQty: number,
): { usd: number; minor: number } | null {
  if (
    !Number.isSafeInteger(requestedQty) ||
    requestedQty < 0 ||
    requestedQty > state.remainingQty ||
    state.remainingQty <= 0
  ) {
    return null
  }
  if (requestedQty === 0) return { usd: 0, minor: 0 }
  const usd =
    requestedQty === state.remainingQty
      ? state.remainingUsdCents
      : Math.floor((state.remainingUsdCents * requestedQty) / state.remainingQty)
  const minor =
    requestedQty === state.remainingQty
      ? state.remainingMinor
      : Math.floor((state.remainingMinor * requestedQty) / state.remainingQty)
  return { usd, minor }
}

const REASON_KEYS = [
  ['changed_mind', 'reasonChangedMind'],
  ['defective', 'reasonDefective'],
  ['wrong_item', 'reasonWrongItem'],
  ['other', 'reasonOther'],
] as const

export function SalesHistory({ open, onClose, onRefunded }: SalesHistoryProps) {
  const { t, lang } = useI18n()

  const [from, setFrom] = useState(localToday)
  const [to, setTo] = useState(localToday)
  const [applied, setApplied] = useState<DateRange>(() => ({
    from: localToday(),
    to: localToday(),
  }))
  const [sales, setSales] = useState<SaleDto[]>([])
  const [returns, setReturns] = useState<RefundDto[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [pdfBusyId, setPdfBusyId] = useState<number | null>(null)

  const [returnSale, setReturnSale] = useState<SaleDto | null>(null)
  const [returnSaleHistory, setReturnSaleHistory] = useState<RefundDto[]>([])
  const [returnDrafts, setReturnDrafts] = useState<Record<number, ReturnDraftLine>>({})
  const [returnReason, setReturnReason] = useState<ReturnReason>('changed_mind')
  const [returnNote, setReturnNote] = useState('')
  const [returnRequestId, setReturnRequestId] = useState('')
  const [shamcashConfirmed, setShamcashConfirmed] = useState(false)
  const [externalRef, setExternalRef] = useState('')
  const [returnSubmitting, setReturnSubmitting] = useState(false)
  const [returnError, setReturnError] = useState<string | null>(null)

  const load = useCallback(
    async (range: DateRange) => {
      setLoading(true)
      setLoadError(null)
      try {
        const [rows, returnRows] = await Promise.all([
          salesApi.list({
            from: range.from || undefined,
            to: range.to || undefined,
          }),
          // Returns belong to the sale regardless of the range: a return
          // made today for an old sale must still reduce its remaining qty.
          refundsApi.list(),
        ])
        setSales(Array.isArray(rows) ? rows : [])
        setReturns(Array.isArray(returnRows) ? returnRows : [])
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

  const returnsBySale = useMemo(() => {
    const map = new Map<number, RefundDto[]>()
    for (const refund of returns) {
      const list = map.get(refund.saleId)
      if (list) list.push(refund)
      else map.set(refund.saleId, [refund])
    }
    return map
  }, [returns])

  function returnsForSale(saleId: number): RefundDto[] {
    return returnsBySale.get(saleId) ?? []
  }

  function receiptForSale(sale: SaleDto): ReceiptDto {
    return saleToReceiptDto(sale)
  }

  function handlePrint(sale: SaleDto): void {
    setActionError(null)
    printReceipt(receiptForSale(sale), { lang } satisfies ReceiptPrintOptions)
  }

  function handlePrintReturn(sale: SaleDto, refund: RefundDto): void {
    setActionError(null)
    printReceipt(refundToReceiptDto(refund, sale), {
      lang,
      kind: 'refund',
      originalReceiptNo: sale.receiptNo,
    })
  }

  async function handleDownloadPdf(sale: SaleDto): Promise<void> {
    setPdfBusyId(sale.id)
    setActionError(null)
    try {
      const blob = await generateReceiptPdf(receiptForSale(sale), { lang })
      await saveBlob(blob, `receipt-${sale.receiptNo}.pdf`)
    } catch {
      setActionError(t.history.errGeneric)
    } finally {
      setPdfBusyId(null)
    }
  }

  function openReturn(sale: SaleDto): void {
    const history = returnsForSale(sale.id)
    const states = lineStatesForSale(sale, history)
    const drafts: Record<number, ReturnDraftLine> = {}
    for (const state of states) {
      if (state.remainingQty <= 0) continue
      drafts[state.line.id] = {
        qty: String(state.remainingQty),
        restock: true,
      }
    }
    setReturnSale(sale)
    setReturnSaleHistory(history)
    setReturnDrafts(drafts)
    setReturnReason('changed_mind')
    setReturnNote('')
    setReturnRequestId(newClientRequestId())
    setShamcashConfirmed(false)
    setExternalRef('')
    setReturnError(null)
    setActionError(null)
  }

  function closeReturn(): void {
    if (!returnSubmitting) setReturnSale(null)
  }

  function returnErrorMessage(error: unknown): string {
    if (error instanceof ApiRequestError) {
      switch (error.code) {
        case 'NO_OPEN_SHIFT':
          return t.history.errNoOpenShift
        case 'ALREADY_REFUNDED':
          return t.history.errAlreadyRefunded
        case 'SHAMCASH_REFUND_NOT_CONFIRMED':
          return t.history.errShamcashNotConfirmed
        case 'RETURN_WINDOW_EXPIRED':
          return t.history.errReturnWindow
        case 'RETURN_QTY_EXCEEDS':
        case 'INVALID_RETURN_LINES':
          return t.history.errReturnQty
        default:
          return t.history.errGeneric
      }
    }
    return t.history.errGeneric
  }

  const returnStates = useMemo(() => {
    if (!returnSale) return []
    return lineStatesForSale(returnSale, returnSaleHistory)
  }, [returnSale, returnSaleHistory])

  const returnPreview = useMemo(() => {
    let totalMinor = 0
    let valid = false
    let hasInvalid = false
    for (const state of returnStates) {
      if (state.remainingQty <= 0) continue
      const draft = returnDrafts[state.line.id]
      if (!draft) continue
      const text = draft.qty.trim()
      if (text === '') continue
      if (!/^\d+$/.test(text)) {
        hasInvalid = true
        continue
      }
      const qty = Number(text)
      const preview = returnLinePreview(state, qty)
      if (preview === null) {
        hasInvalid = true
        continue
      }
      if (qty > 0) valid = true
      totalMinor += preview.minor
    }
    return { totalMinor, valid, hasInvalid }
  }, [returnStates, returnDrafts])

  async function confirmReturn(): Promise<void> {
    if (!returnSale || returnSubmitting) return
    const sale = returnSale
    const lines: Array<{ saleItemId: number; qty: number; restock: boolean }> = []
    for (const state of returnStates) {
      if (state.remainingQty <= 0) continue
      const draft = returnDrafts[state.line.id]
      if (!draft) continue
      const text = draft.qty.trim()
      if (text === '' || text === '0') continue
      const qty = Number(text)
      if (!/^\d+$/.test(text) || qty > state.remainingQty) {
        setReturnError(t.history.errReturnQty)
        return
      }
      if (qty > 0) lines.push({ saleItemId: state.line.id, qty, restock: draft.restock })
    }
    if (lines.length === 0) {
      setReturnError(t.history.errNothingToReturn)
      return
    }
    const isShamcash = sale.paymentMethod === 'shamcash'
    if (isShamcash && !shamcashConfirmed) {
      setReturnError(t.history.errShamcashNotConfirmed)
      return
    }

    setReturnSubmitting(true)
    setReturnError(null)
    try {
      await refundsApi.create(sale.id, {
        clientRequestId: returnRequestId,
        lines,
        reason: returnReason,
        note: returnNote.trim() || null,
        shamcashSentConfirmed: isShamcash ? true : undefined,
        externalRef: externalRef.trim() || null,
      })
      setReturnSale(null)
      setReturnRequestId(newClientRequestId())
      setSuccessMessage(t.history.returnSuccess)
      await load(applied)
      onRefunded?.()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'ALREADY_REFUNDED') {
        void load(applied)
      }
      setReturnError(returnErrorMessage(error))
    } finally {
      setReturnSubmitting(false)
    }
  }

  useEscapeKey(open && returnSale !== null, closeReturn)
  useEscapeKey(open && returnSale === null, onClose)

  if (!open) return null

  const confirmDisabled =
    returnSubmitting ||
    !returnPreview.valid ||
    returnPreview.hasInvalid ||
    (returnSale?.paymentMethod === 'shamcash' && !shamcashConfirmed)

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40"
      role="dialog"
      aria-modal="true"
      aria-label={t.history.title}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !returnSale) onClose()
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
                const saleReturns = returnsForSale(sale.id)
                const states = lineStatesForSale(sale, saleReturns)
                const hasReturns = saleReturns.length > 0
                const fullyReturned =
                  sale.status === 'refunded' ||
                  (hasReturns && states.every((state) => state.remainingQty === 0))
                const partiallyReturned = hasReturns && !fullyReturned
                const latestReturn = saleReturns[0]
                const methodLabel =
                  sale.paymentMethod === 'shamcash'
                    ? t.history.methodShamcash
                    : t.history.methodCash
                const itemCount = sale.lines.reduce(
                  (sum, line) =>
                    sum + (Number.isFinite(line.baseQty) ? line.baseQty : line.qty),
                  0,
                )
                const shamcashNo = sale.shamcashReceiptNo?.trim() ?? ''
                const time = formatSaleTime(sale)
                return (
                  <li key={sale.id} className="px-5 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold tabular-nums text-ink">
                            {sale.receiptNo}
                          </span>
                          <Badge tone="neutral">{methodLabel}</Badge>
                          {fullyReturned ? (
                            <Badge tone="warning">{t.history.statusRefunded}</Badge>
                          ) : null}
                          {partiallyReturned ? (
                            <Badge tone="warning">{t.history.statusPartiallyRefunded}</Badge>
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
                          <span className="tabular-nums">
                            {formatBusinessDate(sale.businessDate, lang)}
                          </span>
                          {time ? <span className="tabular-nums">، {time}</span> : null}
                          {'، '}
                          {formatItemCount(itemCount, lang)}
                        </p>
                      </div>
                      <span className="text-sm font-semibold tabular-nums text-ink">
                        {formatMoneyMinor(sale.totalDueMinor, sale.paymentCurrency, lang)}
                      </span>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        className="min-h-9 px-2.5 py-2 text-xs"
                        onClick={() => handlePrint(sale)}
                      >
                        {t.history.print}
                      </Button>
                      <Button
                        variant="secondary"
                        className="min-h-9 px-2.5 py-2 text-xs"
                        onClick={() => void handleDownloadPdf(sale)}
                        disabled={pdfBusyId === sale.id}
                      >
                        {t.history.downloadPdf}
                      </Button>
                      {!fullyReturned ? (
                        <Button
                          variant="dangerGhost"
                          className="min-h-9 px-2.5 py-2 text-xs"
                          onClick={() => openReturn(sale)}
                        >
                          {t.history.returnItems}
                        </Button>
                      ) : null}
                      {latestReturn ? (
                        <Button
                          variant="secondary"
                          className="min-h-9 px-2.5 py-2 text-xs"
                          onClick={() => handlePrintReturn(sale, latestReturn)}
                        >
                          {t.history.printReturn}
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

      {returnSale ? (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/50 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-label={t.history.returnTitle}
          onMouseDown={(event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) closeReturn()
          }}
        >
          <div className="max-h-[90vh] w-full max-w-xl space-y-4 overflow-y-auto rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in">
            <div>
              <h3 className="text-base font-semibold text-ink">{t.history.returnTitle}</h3>
              <p className="mt-1 text-sm text-slate-500">{t.history.returnBody}</p>
            </div>

            <dl className="space-y-1.5 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <SummaryRow label={t.history.receiptNo} value={returnSale.receiptNo} />
              <SummaryRow
                label={t.history.returnTotal}
                value={formatMoneyMinor(
                  returnPreview.totalMinor,
                  returnSale.paymentCurrency,
                  lang,
                )}
              />
            </dl>

            <div className="space-y-2">
              {returnStates
                .filter((state) => state.remainingQty > 0)
                .map((state) => {
                  const draft = returnDrafts[state.line.id] ?? { qty: '0', restock: true }
                  const qty = /^\d+$/.test(draft.qty.trim()) ? Number(draft.qty) : 0
                  const preview = returnLinePreview(state, qty)
                  const invalid =
                    draft.qty.trim() !== '' &&
                    (!/^\d+$/.test(draft.qty.trim()) || preview === null)
                  const name =
                    (lang === 'ar' ? state.line.nameAr : state.line.nameEn) ||
                    state.line.nameAr ||
                    state.line.nameEn ||
                    state.line.sku
                  const baseUnit = baseUnitOf(state.line.unit)
                  return (
                    <div
                      key={state.line.id}
                      className="space-y-2 rounded-lg border border-border p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-ink">{name}</p>
                          <p className="text-xs text-slate-500">
                            {t.history.soldAs}:{' '}
                            <span className="tabular-nums">
                              {state.line.qty} {t.units[state.line.unit]}
                              {state.line.unitFactor > 1 && state.line.baseQty > 0
                                ? ` (${state.line.baseQty} ${t.units[baseUnit]})`
                                : ''}
                            </span>
                          </p>
                          <p className="text-xs text-slate-500">
                            {t.history.returnAvailable}:{' '}
                            <span className="tabular-nums">
                              {state.remainingQty} {t.units[baseUnit]}
                            </span>
                          </p>
                          <p className="text-[11px] text-slate-400">
                            {t.history.returnUnitHint}
                          </p>
                        </div>
                        <span className="text-sm font-semibold tabular-nums text-ink">
                          {preview ? formatMoneyMinor(preview.minor, returnSale.paymentCurrency, lang) : '—'}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="flex items-center gap-2 text-xs text-slate-600">
                          {t.history.returnQty}
                          <span className="inline-flex items-center gap-1.5">
                            <input
                              inputMode="numeric"
                              value={draft.qty}
                              onChange={(event) =>
                                setReturnDrafts((previous) => ({
                                  ...previous,
                                  [state.line.id]: { ...draft, qty: event.target.value },
                                }))
                              }
                              className="h-8 w-20 rounded-md border border-border bg-card px-2 text-end text-sm tabular-nums text-ink focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30"
                            />
                            <span className="text-[11px] text-slate-500">
                              {t.units[baseUnit]}
                            </span>
                          </span>
                        </label>
                        <label className="flex items-center gap-2 text-xs text-slate-600">
                          <input
                            type="checkbox"
                            checked={draft.restock}
                            onChange={(event) =>
                              setReturnDrafts((previous) => ({
                                ...previous,
                                [state.line.id]: {
                                  ...draft,
                                  restock: event.target.checked,
                                },
                              }))
                            }
                            className="h-4 w-4 rounded border-border text-primary focus:ring-primary/30"
                          />
                          {t.history.restock}
                        </label>
                      </div>
                      {invalid ? (
                        <p className="text-xs text-rose-600">{t.history.errReturnQty}</p>
                      ) : null}
                    </div>
                  )
                })}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
                {t.history.returnReason}
                <select
                  value={returnReason}
                  onChange={(event) => setReturnReason(event.target.value as ReturnReason)}
                  className={INPUT_CLASS}
                >
                  {REASON_KEYS.map(([value, key]) => (
                    <option key={value} value={value}>
                      {t.history[key]}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
                {t.history.returnNote}
                <input
                  value={returnNote}
                  maxLength={500}
                  onChange={(event) => setReturnNote(event.target.value)}
                  className={INPUT_CLASS}
                />
              </label>
            </div>

            {returnSale.paymentMethod === 'shamcash' ? (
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

            {returnError ? (
              <p role="alert" className="text-sm text-rose-600">
                {returnError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" onClick={closeReturn} disabled={returnSubmitting}>
                {t.history.cancel}
              </Button>
              <Button
                variant="danger"
                onClick={() => void confirmReturn()}
                disabled={confirmDisabled}
              >
                {t.history.confirmReturn}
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
