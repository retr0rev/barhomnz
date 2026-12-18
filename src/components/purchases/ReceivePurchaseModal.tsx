/**
 * Receive shipment modal: per-item remaining quantity inputs (default = full
 * remaining), optional note, converted to a standard purchase invoice on the
 * server which updates stock and cost.
 */
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { CircleAlert, CircleCheck, Info, PackageCheck, Truck } from 'lucide-react'
import { toast } from 'sonner'
import {
  ApiRequestError,
  newClientRequestId,
  purchaseOrdersApi,
  type PurchaseOrderDetailDto,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import { cn } from '../../lib/cn'
import { UNIT_LABELS } from '../../lib/constants'
import { formatNumber, formatQty, parseQtyInput } from '../../lib/format'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Button, EmptyState, Field, Input, Modal, Textarea } from '../kit'
import { displayName, poItemsLabel, type PurchasesStrings } from './helpers'

function receiveErrorText(err: unknown, s: PurchasesStrings): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'PO_NOT_FOUND') return s.orders.receiveModal.errNotFound
    if (err.code === 'PO_ALREADY_CANCELLED') return s.orders.receiveModal.errCancelled
    if (err.code === 'PO_FULLY_RECEIVED') return s.orders.receiveModal.errFullyReceived
    if (err.code === 'PO_RECEIVE_EXCEEDS') return s.orders.receiveModal.errExceeds
    if (err.code === 'PO_NOTHING_RECEIVED') return s.orders.receiveModal.nothing
  }
  return s.orders.receiveModal.errSubmit
}

export function ReceivePurchaseModal({
  detail,
  onClose,
  onDone,
}: {
  detail: PurchaseOrderDetailDto
  onClose: () => void
  onDone: (updated: PurchaseOrderDetailDto) => void
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.orders.receiveModal

  const outstanding = useMemo(
    () =>
      detail.items
        .map((item) => ({
          item,
          remaining: Math.max(0, item.qty - item.qtyReceived),
        }))
        .filter((entry) => entry.remaining > 0),
    [detail.items],
  )

  const requestIdRef = useRef(newClientRequestId())
  const [qtyByItem, setQtyByItem] = useState<Record<number, string>>(() => {
    const init: Record<number, string> = {}
    for (const { item, remaining } of outstanding) {
      init[item.id] = String(remaining)
    }
    return init
  })
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<Record<number, string>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const preview = outstanding.map(({ item, remaining }) => {
    const raw = (qtyByItem[item.id] ?? '').trim()
    const parsed = raw === '' ? 0 : parseQtyInput(raw)
    const valid =
      Number.isFinite(parsed) &&
      Number.isInteger(parsed) &&
      parsed >= 0 &&
      parsed <= remaining
    return { item, remaining, qty: valid ? Math.trunc(parsed) : null }
  })
  const receivingCount = preview.filter((entry) => (entry.qty ?? 0) > 0).length
  const totalUnits = preview.reduce((sum, entry) => sum + (entry.qty ?? 0), 0)
  const allReceived = outstanding.length === 0

  function setQty(itemId: number, value: string) {
    setQtyByItem((prev) => ({ ...prev, [itemId]: value }))
    setErrors((prev) => {
      if (!prev[itemId]) return prev
      const next = { ...prev }
      delete next[itemId]
      return next
    })
    if (formError) setFormError(null)
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const nextErrors: Record<number, string> = {}
    const payload: Array<{ purchaseOrderItemId: number; qty: number }> = []

    for (const { item, remaining } of outstanding) {
      const raw = (qtyByItem[item.id] ?? '').trim()
      if (raw === '') continue
      const parsed = parseQtyInput(raw)
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0) {
        nextErrors[item.id] = s.qtyInvalid
        continue
      }
      if (parsed > remaining) {
        nextErrors[item.id] = fill(s.qtyExceeds, { remaining: formatQty(remaining, lang) })
        continue
      }
      if (parsed > 0) {
        payload.push({ purchaseOrderItemId: item.id, qty: Math.trunc(parsed) })
      }
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      const firstBad = outstanding.find(({ item }) => nextErrors[item.id])
      if (firstBad) {
        const targetId = firstBad.item.id
        requestAnimationFrame(() => document.getElementById(`receive-qty-${targetId}`)?.focus())
      }
      return
    }

    if (payload.length === 0) {
      setErrors({})
      setFormError(s.nothing)
      const first = outstanding[0]
      if (first) {
        const targetId = first.item.id
        requestAnimationFrame(() => document.getElementById(`receive-qty-${targetId}`)?.focus())
      }
      return
    }

    setErrors({})
    setFormError(null)
    setSaving(true)
    try {
      const updated = await purchaseOrdersApi.receive(detail.purchaseOrder.id, {
        clientRequestId: requestIdRef.current,
        items: payload,
        note: note.trim() || null,
      })
      onDone(updated)
    } catch (err) {
      if (!isAmbiguousSaleError(err)) requestIdRef.current = newClientRequestId()
      toast.error(receiveErrorText(err, strings))
    } finally {
      setSaving(false)
    }
  }

  const poNo = detail.purchaseOrder.poNo
  const supplierName = detail.purchaseOrder.supplierName || s.noSupplier

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      dismissible={!saving}
      title={s.title}
      description={allReceived ? poNo : `${poNo} — ${supplierName}`}
      icon={<Truck className="size-5" />}
      closeLabel={strings.common.close}
      footer={
        allReceived ? (
          <Button variant="secondary" onClick={onClose}>
            {strings.common.close}
          </Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onClose} disabled={saving}>
              {strings.common.cancel}
            </Button>
            <Button
              type="submit"
              form="receive-purchase-form"
              loading={saving}
              icon={<PackageCheck className="size-4" />}
            >
              {s.confirm}
            </Button>
          </>
        )
      }
    >
      {allReceived ? (
        <EmptyState
          compact
          icon={<CircleCheck className="size-5" />}
          title={s.allReceivedTitle}
          description={s.allReceivedDescription}
        />
      ) : (
        <form
          id="receive-purchase-form"
          onSubmit={(e) => void handleSubmit(e)}
          noValidate
          className="space-y-4"
        >
          <div className="flex items-start gap-2.5 rounded-xl border border-info/20 bg-info-soft px-3.5 py-3 text-[11.5px] leading-5 text-info">
            <Info className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>{s.info}</p>
          </div>

          <ul className="space-y-3">
            {outstanding.map(({ item, remaining }, index) => {
              const unitLabel = UNIT_LABELS[item.unit]?.[lang] ?? item.unit
              return (
                <li key={item.id} className="rounded-2xl border border-line bg-surface-2/40 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] font-medium leading-5 text-ink">
                        {displayName(item, lang, item.sku)}
                      </p>
                      {item.sku ? (
                        <p
                          dir="ltr"
                          className="num mt-0.5 text-[10.5px] leading-4 text-muted"
                        >
                          {item.sku}
                        </p>
                      ) : null}
                      <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] leading-5 text-muted">
                        <span>
                          {s.required}{' '}
                          <span className="num font-medium text-ink">
                            {formatQty(item.qty, lang)} {unitLabel}
                          </span>
                        </span>
                        <span>
                          {s.receivedBefore}{' '}
                          <span className="num font-medium text-ink">
                            {formatQty(item.qtyReceived, lang)}
                          </span>
                        </span>
                        <span>
                          {s.remaining}{' '}
                          <span className="num font-semibold text-brand">
                            {formatQty(remaining, lang)} {unitLabel}
                          </span>
                        </span>
                      </div>
                    </div>
                    <Field
                      label={s.qtyLabel}
                      htmlFor={`receive-qty-${item.id}`}
                      error={errors[item.id]}
                      className="w-[168px] shrink-0"
                    >
                      <Input
                        id={`receive-qty-${item.id}`}
                        inputMode="numeric"
                        className="num text-center"
                        value={qtyByItem[item.id] ?? ''}
                        onChange={(e) => setQty(item.id, e.target.value)}
                        placeholder="0"
                        invalid={!!errors[item.id]}
                        data-autofocus={index === 0 ? true : undefined}
                        autoComplete="off"
                      />
                    </Field>
                  </div>
                </li>
              )
            })}
          </ul>

          <Field label={s.note} htmlFor="receive-note">
            <Textarea
              id="receive-note"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={s.notePlaceholder}
              className="min-h-[70px]"
              maxLength={1000}
            />
          </Field>

          <div className="rounded-2xl border border-brand/15 bg-brand-soft/60 px-4 py-3.5">
            <div className="flex items-start gap-2.5">
              <PackageCheck
                className="mt-0.5 size-[18px] shrink-0 text-brand"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <p
                  role="status"
                  aria-live="polite"
                  className="text-[12.5px] font-medium leading-5 text-ink"
                >
                  {fill(s.summary, {
                    receiving: formatNumber(receivingCount, 0, 0, lang),
                    total: poItemsLabel(outstanding.length, lang),
                  })}
                </p>
                {totalUnits > 0 ? (
                  <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                    {fill(s.unitsHint, { qty: formatQty(totalUnits, lang) })}
                  </p>
                ) : null}
              </div>
            </div>
          </div>

          {formError ? (
            <p
              role="alert"
              className={cn(
                'flex items-start gap-1.5 rounded-xl border border-danger/20 bg-danger-soft px-3.5 py-2.5 text-[11.5px] leading-5 text-danger',
              )}
            >
              <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {formError}
            </p>
          ) : null}
        </form>
      )}
    </Modal>
  )
}
