/**
 * Stock-adjustment drawer (Task 7, spec C16): shows the current quantity,
 * takes a signed delta + a mandatory reason (+ optional note), previews
 * the resulting quantity, and posts via `productsApi.adjust`. The server
 * is authoritative — a `422 INSUFFICIENT_STOCK` response shows the
 * server's message verbatim. On success the parent refreshes the
 * product list and KPIs.
 *
 * Idempotency: one `clientRequestId` per drawer intent. Retrying after an
 * error reuses the same key (the server replays instead of double-moving
 * stock); a successful submit or a reopen generates a fresh key.
 */
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { AdjustmentReason } from '../../shared/types'
import { ApiRequestError, newClientRequestId, productsApi, type ProductSummary } from '../lib/api'
import { productBaseUnit } from '../lib/units'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Button, Icon, IconButton, useEscapeKey } from './ui'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const REASON_KEYS: Record<AdjustmentReason, 'reasonCountCorrection' | 'reasonDamage' | 'reasonLoss' | 'reasonReturnToSupplier'> = {
  count_correction: 'reasonCountCorrection',
  damage: 'reasonDamage',
  loss: 'reasonLoss',
  return_to_supplier: 'reasonReturnToSupplier',
}

const REASONS: AdjustmentReason[] = [
  'count_correction',
  'damage',
  'loss',
  'return_to_supplier',
]

/** Product name with cross-language fallback (spec §5). */
function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

interface AdjustDrawerProps {
  product: ProductSummary | null
  onClose: () => void
  /** Called after a successful adjustment; parent refreshes list + KPIs. */
  onAdjusted: (updated: ProductSummary) => void
}

export function AdjustDrawer({ product, onClose, onAdjusted }: AdjustDrawerProps) {
  const { t, lang } = useI18n()
  const [delta, setDelta] = useState('')
  const [reason, setReason] = useState<AdjustmentReason>('count_correction')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  // One idempotency key per drawer intent; regenerated on open/success.
  const clientRequestIdRef = useRef<string | null>(null)

  // Reset the form whenever a different product is opened in the drawer.
  useEffect(() => {
    if (product) {
      setDelta('')
      setReason('count_correction')
      setNote('')
      setError(null)
      setSubmitting(false)
      clientRequestIdRef.current = newClientRequestId()
    }
  }, [product?.id])

  // Esc closes the drawer unless a submit is in flight (Task 16 a11y).
  // `close` is a hoisted function declaration defined below.
  useEscapeKey(product !== null, close)

  if (!product) return null

  // Narrowed copy for the async submit closure below.
  const targetProduct = product
  const name = displayName(product, lang, product.sku)

  const trimmedDelta = delta.trim()
  const deltaValue = /^-?\d+$/.test(trimmedDelta) ? Number(trimmedDelta) : null
  const resultingQty =
    deltaValue !== null && Number.isSafeInteger(deltaValue) ? product.onHand + deltaValue : null

  function close() {
    if (!submitting) onClose()
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (deltaValue === null || deltaValue === 0 || !Number.isSafeInteger(deltaValue)) {
      setError(t.adjust.errDelta)
      return
    }

    setSubmitting(true)
    setError(null)
    try {
      const clientRequestId = clientRequestIdRef.current ?? newClientRequestId()
      clientRequestIdRef.current = clientRequestId
      const updated = await productsApi.adjust(targetProduct.id, {
        clientRequestId,
        delta: deltaValue,
        reason,
        note: note.trim() || null,
      })
      // Successful close/reopen must use a fresh key.
      clientRequestIdRef.current = null
      onAdjusted(updated)
    } catch (err) {
      // Retry after an error reuses `clientRequestIdRef` (idempotent).
      // Show the server message for a 422 (INSUFFICIENT_STOCK) verbatim;
      // fall back to a localized generic message otherwise.
      if (err instanceof ApiRequestError && err.status === 422) {
        setError(err.message || t.adjust.errInsufficient)
      } else if (err instanceof ApiRequestError && err.code === 'INSUFFICIENT_STOCK') {
        setError(err.message || t.adjust.errInsufficient)
      } else {
        setError(t.adjust.errSubmit)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40"
      role="dialog"
      aria-modal="true"
      aria-label={t.adjust.title}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="absolute inset-y-0 end-0 flex w-full max-w-md flex-col border-s border-border bg-card shadow-xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-ink">{t.adjust.title}</h2>
            <p className="mt-0.5 truncate text-sm text-slate-500">
              {name} (<span className="tabular-nums">{product.sku}</span>)
            </p>
          </div>
          <IconButton aria-label={t.adjust.cancel} onClick={close} disabled={submitting}>
            <Icon name="close" className="h-4 w-4" />
          </IconButton>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
          <div className="rounded-lg bg-slate-50 px-4 py-3 text-sm">
            <span className="text-slate-600">{t.adjust.currentQty}:</span>{' '}
            <span className="font-semibold tabular-nums text-ink">{product.onHand}</span>{' '}
            <span className="text-slate-500">{t.units[productBaseUnit(product)]}</span>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="adjust-delta" className="text-xs font-medium text-slate-600">
              {t.adjust.delta}
            </label>
            <input
              id="adjust-delta"
              type="number"
              step={1}
              inputMode="numeric"
              value={delta}
              onChange={(event) => setDelta(event.target.value)}
              placeholder="−2"
              className={INPUT_CLASS}
              autoFocus
            />
            <p className="text-xs text-slate-500">{t.adjust.deltaHint}</p>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="adjust-reason" className="text-xs font-medium text-slate-600">
              {t.adjust.reason}
            </label>
            <select
              id="adjust-reason"
              required
              value={reason}
              onChange={(event) => setReason(event.target.value as AdjustmentReason)}
              className={INPUT_CLASS}
            >
              {REASONS.map((value) => (
                <option key={value} value={value}>
                  {t.adjust[REASON_KEYS[value]]}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="adjust-note" className="text-xs font-medium text-slate-600">
              {t.adjust.note}
            </label>
            <textarea
              id="adjust-note"
              rows={3}
              maxLength={1000}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t.adjust.notePlaceholder}
              className={INPUT_CLASS}
            />
          </div>

          <div
            className={`flex items-center justify-between rounded-lg px-4 py-3 text-sm ${
              resultingQty !== null && resultingQty < 0
                ? 'bg-rose-50 text-rose-700'
                : 'bg-slate-50 text-slate-600'
            }`}
          >
            <span>{t.adjust.resultingQty}</span>
            <span className="font-semibold tabular-nums text-ink">
              {resultingQty === null ? '—' : resultingQty}
            </span>
          </div>

          {error ? (
            <p role="alert" className="text-sm text-rose-600">
              {error}
            </p>
          ) : null}
        </div>

        <footer className="flex items-center justify-end gap-2 border-t border-border px-5 py-4">
          <Button variant="secondary" onClick={close} disabled={submitting}>
            {t.adjust.cancel}
          </Button>
          <Button type="submit" disabled={submitting}>
            {submitting ? t.adjust.submitting : t.adjust.submit}
          </Button>
        </footer>
      </form>
    </div>
  )
}
