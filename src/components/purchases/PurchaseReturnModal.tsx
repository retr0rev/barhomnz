/**
 * Purchase return (debit note) modal.
 *
 * Loads the existing returns for this purchase to compute how much of each
 * invoice line is still returnable, lets the user enter return quantities
 * (entered units, integer ≥ 0), a global reason and a note, then posts
 * `purchaseReturnsApi.create`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { CircleAlert, RotateCcw, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  newClientRequestId,
  purchaseReturnsApi,
  type PurchaseDto,
  type PurchaseLineDto,
  type PurchaseReturnDto,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import { UNIT_LABELS } from '../../lib/constants'
import { formatMoney, formatQty, normalizeDigits } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Button, Field, Input, Modal, Select, Skeleton, Textarea } from '../kit'
import {
  displayName,
  errorMessage,
  RETURN_REASON_CODES,
  type PurchasesStrings,
} from './helpers'

/**
 * The purchase line DTO is expected to carry the purchase-item id so returns
 * can reference it (`purchaseItemId`, or `id`/`itemId` from additive backends).
 */
type PurchaseLineWithItemId = PurchaseLineDto & {
  id?: number
  itemId?: number
  purchaseItemId?: number
}

export function resolvePurchaseItemId(line: PurchaseLineDto): number | null {
  const candidate = line as PurchaseLineWithItemId
  const raw = candidate.purchaseItemId ?? candidate.id ?? candidate.itemId
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 ? raw : null
}

/** Parse an entered return quantity: blank → 0, digits only, else null. */
function parseReturnQty(raw: string): number | null {
  const normalized = normalizeDigits(raw ?? '').trim()
  if (normalized === '') return 0
  if (!/^\d+$/.test(normalized)) return null
  const value = Number(normalized)
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function extractRemainingQty(details: unknown): number | null {
  if (details && typeof details === 'object' && 'remainingQty' in details) {
    const value = (details as { remainingQty?: unknown }).remainingQty
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value)
    }
  }
  return null
}

function returnErrorText(err: unknown, s: PurchasesStrings['returns']['modal']): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'RETURN_QTY_EXCEEDS') return s.errQtyExceedsGeneric
    if (err.code === 'INSUFFICIENT_STOCK') return s.errInsufficientStock
    if (err.code === 'INVALID_RETURN_LINES') return s.errInvalidLines
    if (err.code === 'PURCHASE_NOT_FOUND') return s.errPurchaseNotFound
  }
  return s.errSubmit
}

export function PurchaseReturnModal({
  open,
  onClose,
  purchase,
  onChanged,
}: {
  open: boolean
  onClose: () => void
  purchase: PurchaseDto
  onChanged: () => void | Promise<void>
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.returns.modal

  const [returnsList, setReturnsList] = useState<PurchaseReturnDto[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [qtyByIndex, setQtyByIndex] = useState<Record<number, string>>({})
  const [lineErrors, setLineErrors] = useState<Record<number, string>>({})
  const [reason, setReason] = useState('')
  const [reasonOther, setReasonOther] = useState('')
  const [note, setNote] = useState('')
  const [formError, setFormError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const requestIdRef = useRef(newClientRequestId())
  const loadReqRef = useRef(0)

  const loadReturns = useCallback(async () => {
    const req = ++loadReqRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const rows = await purchaseReturnsApi.list({ purchaseId: purchase.id })
      if (req !== loadReqRef.current) return
      setReturnsList(rows)
    } catch (err) {
      if (req !== loadReqRef.current) return
      setReturnsList([])
      setLoadError(errorMessage(err) || s.loadError)
    } finally {
      if (req === loadReqRef.current) setLoading(false)
    }
  }, [purchase.id, s.loadError])

  useEffect(() => {
    if (!open) return
    setQtyByIndex({})
    setLineErrors({})
    setReason('')
    setReasonOther('')
    setNote('')
    setFormError(null)
    setSubmitting(false)
    requestIdRef.current = newClientRequestId()
    void loadReturns()
  }, [open, purchase.id, loadReturns])

  useEffect(() => {
    return () => {
      loadReqRef.current += 1
    }
  }, [])

  const returnedByItem = useMemo(() => {
    const map = new Map<number, number>()
    for (const ret of returnsList) {
      for (const item of ret.items) {
        map.set(item.purchaseItemId, (map.get(item.purchaseItemId) ?? 0) + item.qty)
      }
    }
    return map
  }, [returnsList])

  const lineViews = useMemo(
    () =>
      purchase.lines.map((line, index) => {
        const itemId = resolvePurchaseItemId(line)
        const returned = itemId !== null ? returnedByItem.get(itemId) ?? 0 : 0
        const remaining = Math.max(0, line.qty - returned)
        return { line, index, itemId, returned, remaining }
      }),
    [purchase.lines, returnedByItem],
  )

  const returnableLines = lineViews.filter((view) => view.itemId !== null && view.remaining > 0)
  const hasUnknownIds = lineViews.some((view) => view.itemId === null && view.remaining > 0)
  const allReturned = lineViews.length > 0 && lineViews.every((view) => view.remaining <= 0)

  const preview = useMemo(() => {
    let lines = 0
    let units = 0
    let totalCents = 0
    for (const view of lineViews) {
      if (view.itemId === null) continue
      const qty = parseReturnQty(qtyByIndex[view.index] ?? '')
      if (qty === null || qty <= 0 || qty > view.remaining) continue
      lines += 1
      units += qty
      totalCents += qty * view.line.unitCostUsdCents
    }
    return { lines, units, totalCents }
  }, [lineViews, qtyByIndex])

  function setQty(index: number, value: string) {
    setQtyByIndex((prev) => ({ ...prev, [index]: value }))
    setLineErrors((prev) => {
      if (!prev[index]) return prev
      const next = { ...prev }
      delete next[index]
      return next
    })
    if (formError) setFormError(null)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting || loading || loadError !== null) return

    const nextErrors: Record<number, string> = {}
    const payloadLines: Array<{ purchaseItemId: number; qty: number }> = []

    for (const view of lineViews) {
      const raw = qtyByIndex[view.index] ?? ''
      const qty = parseReturnQty(raw)
      if (qty === null) {
        nextErrors[view.index] = s.qtyInvalid
        continue
      }
      if (qty === 0) continue
      if (view.itemId === null) {
        nextErrors[view.index] = s.missingLineIds
        continue
      }
      if (qty > view.remaining) {
        nextErrors[view.index] = fill(s.qtyExceeds, {
          remaining: formatQty(view.remaining, lang),
        })
        continue
      }
      payloadLines.push({ purchaseItemId: view.itemId, qty })
    }

    if (Object.keys(nextErrors).length > 0) {
      setLineErrors(nextErrors)
      setFormError(null)
      const firstBad = lineViews.find((view) => nextErrors[view.index])
      if (firstBad) {
        const targetId = `return-qty-${firstBad.index}`
        requestAnimationFrame(() => document.getElementById(targetId)?.focus())
      }
      return
    }

    if (payloadLines.length === 0) {
      setLineErrors({})
      setFormError(s.nothingSelected)
      return
    }

    setLineErrors({})
    setFormError(null)
    setSubmitting(true)

    const chosenReason =
      reason === 'other' ? reasonOther.trim() || 'other' : reason.trim()
    const trimmedNote = note.trim()

    try {
      const created = await purchaseReturnsApi.create({
        clientRequestId: requestIdRef.current,
        purchaseId: purchase.id,
        lines: payloadLines,
        reason: chosenReason ? chosenReason.slice(0, 120) : undefined,
        note: trimmedNote ? trimmedNote.slice(0, 500) : undefined,
      })
      requestIdRef.current = newClientRequestId()
      toast.success(fill(s.toastSuccess, { returnNo: created.returnNo }))
      await loadReturns()
      await onChanged()
      onClose()
    } catch (err) {
      if (!isAmbiguousSaleError(err)) requestIdRef.current = newClientRequestId()
      if (err instanceof ApiRequestError && err.code === 'RETURN_QTY_EXCEEDS') {
        const remaining = extractRemainingQty(err.details)
        const message =
          remaining !== null
            ? fill(s.errQtyExceeds, { remaining: formatQty(remaining, lang) })
            : s.errQtyExceedsGeneric
        toast.error(message)
        setFormError(message)
        void loadReturns()
      } else {
        const message = returnErrorText(err, s)
        toast.error(message)
        setFormError(message)
      }
    } finally {
      setSubmitting(false)
    }
  }

  if (!open) return null

  const canAttempt = returnableLines.length > 0 && loadError === null && !loading
  const reasonOptions = RETURN_REASON_CODES.map((code) => ({
    code,
    label: strings.returns.reasons[code],
  }))

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose()
      }}
      size="xl"
      dismissible={!submitting}
      title={s.title}
      description={fill(s.description, {
        id: purchase.id,
        supplier: purchase.supplierName || '—',
      })}
      icon={<RotateCcw className="size-5" />}
      closeLabel={strings.common.close}
      footer={
        <>
          {formError ? (
            <p
              role="alert"
              className="me-auto inline-flex max-w-full items-start gap-1.5 text-start text-[11.5px] font-medium leading-5 text-danger"
            >
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{formError}</span>
            </p>
          ) : null}
          <Button
            variant="secondary"
            onClick={onClose}
            disabled={submitting}
          >
            {strings.common.cancel}
          </Button>
          <Button
            type="submit"
            form="purchase-return-form"
            loading={submitting}
            disabled={!canAttempt}
          >
            {submitting ? s.submitting : s.submit}
          </Button>
        </>
      }
    >
      {loading ? (
        <div className="space-y-3" aria-label={s.loading} role="status">
          <Skeleton className="h-20 w-full rounded-2xl" />
          <Skeleton className="h-14 w-full rounded-xl" />
          <Skeleton className="h-14 w-full rounded-xl" />
          <Skeleton className="ms-auto h-20 w-56 rounded-2xl" />
        </div>
      ) : loadError !== null ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-danger/20 bg-danger-soft px-4 py-3 text-[12px] text-danger"
        >
          <span className="inline-flex items-center gap-1.5">
            <TriangleAlert className="size-4 shrink-0" aria-hidden="true" />
            {loadError}
          </span>
          <Button variant="secondary" size="sm" onClick={() => void loadReturns()}>
            {s.retry}
          </Button>
        </div>
      ) : (
        <form id="purchase-return-form" onSubmit={(event) => void handleSubmit(event)} noValidate className="space-y-5">
          {allReturned ? (
            <div
              role="status"
              className="flex items-start gap-2 rounded-2xl border border-line bg-brand-soft px-4 py-3 text-[12px] leading-5 text-brand"
            >
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{s.allReturned}</span>
            </div>
          ) : null}

          {!allReturned && hasUnknownIds ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-2xl bg-warning-soft px-4 py-3 text-[12px] leading-5 text-warning ring-1 ring-inset ring-warning/25"
            >
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{s.missingLineIds}</span>
            </div>
          ) : null}

          <div className="thin-scroll overflow-x-auto rounded-2xl border border-line">
            <table className="w-full min-w-[680px] text-start">
              <thead>
                <tr className="bg-surface-2 text-[10.5px] text-muted">
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">
                    {s.cols.product}
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-start font-medium">
                    {s.cols.unit}
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-end font-medium">
                    {s.cols.original}
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-end font-medium">
                    {s.cols.returned}
                  </th>
                  <th scope="col" className="px-2 py-2.5 text-end font-medium">
                    {s.cols.remaining}
                  </th>
                  <th scope="col" className="px-3 py-2.5 text-start font-medium">
                    {s.cols.returnQty}
                  </th>
                </tr>
              </thead>
              <tbody>
                {lineViews.map((view) => {
                  const name = displayName(view.line, lang, view.line.sku)
                  const unitLabel = UNIT_LABELS[view.line.unit]?.[lang] ?? view.line.unit
                  const err = lineErrors[view.index]
                  const disabled =
                    submitting || view.itemId === null || view.remaining <= 0
                  return (
                    <tr key={view.index} className="border-t border-line/60 align-top">
                      <td className="px-3 py-2.5">
                        <p className="text-[12px] font-medium leading-5 text-ink">{name}</p>
                        {view.line.sku ? (
                          <p dir="ltr" className="num mt-0.5 text-[10px] leading-4 text-muted">
                            {view.line.sku}
                          </p>
                        ) : null}
                        <p className="num mt-0.5 text-[10.5px] leading-4 text-muted">
                          {formatMoney(view.line.unitCostUsdCents, 'USD', lang)} / {unitLabel}
                        </p>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2.5 text-[11.5px] text-ink">
                        {unitLabel}
                      </td>
                      <td className="num whitespace-nowrap px-2 py-2.5 text-end text-[11.5px] text-ink">
                        {formatQty(view.line.qty, lang)}
                      </td>
                      <td className="num whitespace-nowrap px-2 py-2.5 text-end text-[11.5px] text-muted">
                        {formatQty(view.returned, lang)}
                      </td>
                      <td
                        className={`num whitespace-nowrap px-2 py-2.5 text-end text-[11.5px] font-medium ${
                          view.remaining > 0 ? 'text-ink' : 'text-muted'
                        }`}
                      >
                        {formatQty(view.remaining, lang)}
                      </td>
                      <td className="px-3 py-2.5">
                        <Input
                          id={`return-qty-${view.index}`}
                          aria-label={fill(s.qtyAria, { product: name })}
                          inputMode="numeric"
                          className="num h-9 w-24 text-center"
                          value={qtyByIndex[view.index] ?? ''}
                          disabled={disabled}
                          placeholder="0"
                          invalid={!!err}
                          onChange={(event) => setQty(view.index, event.target.value)}
                          autoComplete="off"
                        />
                        {err ? (
                          <p
                            role="alert"
                            className="mt-1 flex max-w-[190px] items-start gap-1 text-[10.5px] leading-4 text-danger"
                          >
                            <CircleAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                            <span>{err}</span>
                          </p>
                        ) : null}
                      </td>
                    </tr>
                  )
                })}
                {lineViews.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-3 py-6 text-center text-[12px] text-muted">
                      {strings.orders.drawer.noItems}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-4">
              <Field label={s.reason} htmlFor="purchase-return-reason">
                <Select
                  id="purchase-return-reason"
                  value={reason}
                  disabled={submitting || !canAttempt}
                  onChange={(event) => {
                    setReason(event.target.value)
                    if (formError) setFormError(null)
                  }}
                >
                  <option value="">{s.reasonPlaceholder}</option>
                  {reasonOptions.map((option) => (
                    <option key={option.code} value={option.code}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>
              {reason === 'other' ? (
                <Field label={s.reasonOther} htmlFor="purchase-return-reason-other">
                  <Input
                    id="purchase-return-reason-other"
                    value={reasonOther}
                    maxLength={120}
                    disabled={submitting}
                    onChange={(event) => setReasonOther(event.target.value)}
                    placeholder={s.reasonOtherPlaceholder}
                    autoComplete="off"
                  />
                </Field>
              ) : null}
            </div>
            <Field label={s.note} htmlFor="purchase-return-note">
              <Textarea
                id="purchase-return-note"
                rows={3}
                maxLength={500}
                value={note}
                disabled={submitting || !canAttempt}
                onChange={(event) => setNote(event.target.value)}
                placeholder={s.notePlaceholder}
                className="min-h-[96px]"
              />
            </Field>
          </div>

          <div className="flex justify-end">
            <div className="w-full rounded-2xl border border-line bg-surface-2/60 p-4 sm:w-[320px]">
              {preview.lines > 0 ? (
                <p className="num mb-1.5 text-[11px] leading-4 text-muted">
                  {fill(s.summary, {
                    lines: preview.lines,
                    qty: formatQty(preview.units, lang),
                  })}
                </p>
              ) : null}
              <div className="flex items-center justify-between gap-3">
                <span className="text-[12.5px] font-semibold text-ink">{s.totalPreview}</span>
                <span className="num font-display text-[18px] font-semibold leading-7 text-ink">
                  {formatMoney(preview.totalCents, 'USD', lang)}
                </span>
              </div>
              <p className="mt-1.5 text-[11px] leading-5 text-muted">{s.totalHint}</p>
            </div>
          </div>
        </form>
      )}
    </Modal>
  )
}
