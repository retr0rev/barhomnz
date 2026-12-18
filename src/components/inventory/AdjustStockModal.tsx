/**
 * Adjust stock modal for the Inventory page (Barhomnz 2.0).
 *
 * Maps the four UI kinds to the server adjustment reasons
 * (`ADJUSTMENT_KIND_REASONS`) and previews the resulting balance live.
 */
import { useMemo, useState, type FormEvent } from 'react'
import { Check, SlidersHorizontal } from 'lucide-react'
import { toast } from 'sonner'
import {
  newClientRequestId,
  productsApi,
  type AdjustInput,
  type ProductSummary,
} from '../../lib/api'
import { cn } from '../../lib/cn'
import {
  ADJUSTMENT_KINDS,
  ADJUSTMENT_KIND_LABELS,
  ADJUSTMENT_KIND_REASONS,
  UNIT_LABELS,
  type AdjustmentKind,
} from '../../lib/constants'
import { fill, tr } from '../../i18n/v2/tr'
import { formatQty, parseQtyInput } from '../../lib/format'
import { productBaseUnit } from '../../lib/units'
import { useI18n } from '../../i18n'
import strings from '../../i18n/v2/inventory'
import { Button, Field, Input, Modal, Segmented, Select, Textarea } from '../kit'

function localizedName(product: ProductSummary, lang: 'ar' | 'en'): string {
  const name =
    lang === 'en'
      ? product.nameEn ?? product.nameAr
      : product.nameAr ?? product.nameEn
  return name && name.trim() ? name : product.sku
}

function stockUnitLabel(product: ProductSummary, lang: 'ar' | 'en'): string {
  return tr(UNIT_LABELS[productBaseUnit(product)], lang)
}

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message
  if (typeof err === 'string' && err) return err
  return fallback
}

export interface AdjustStockModalProps {
  products: ProductSummary[]
  initialProductId: number | null
  onClose: () => void
  onSaved: (productName: string, delta: number) => void
}

export function AdjustStockModal({
  products,
  initialProductId,
  onClose,
  onSaved,
}: AdjustStockModalProps) {
  const { lang } = useI18n()
  const t = tr(strings, lang)
  const s = t.adjust

  const sorted = useMemo(() => {
    const collator = new Intl.Collator(lang === 'en' ? 'en' : 'ar')
    return [...products].sort(
      (a, b) =>
        collator.compare(localizedName(a, lang), localizedName(b, lang)) ||
        a.id - b.id,
    )
  }, [products, lang])

  const initialValid =
    initialProductId !== null && products.some((p) => p.id === initialProductId)
  const initialProduct =
    initialValid && initialProductId !== null
      ? products.find((p) => p.id === initialProductId) ?? null
      : null

  const [productId, setProductId] = useState<number | null>(
    initialValid ? initialProductId : null,
  )
  const [kind, setKind] = useState<AdjustmentKind>('adjustment')
  const [afterInput, setAfterInput] = useState(() =>
    initialProduct ? String(initialProduct.onHand) : '',
  )
  const [damageInput, setDamageInput] = useState('')
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState<{ product?: string; qty?: string }>({})
  const [saving, setSaving] = useState(false)

  const selected =
    productId !== null ? products.find((p) => p.id === productId) ?? null : null
  const current = selected?.onHand ?? 0
  const isDamage = kind === 'damage'
  const unitLabel = selected ? stockUnitLabel(selected, lang) : ''

  const rawInput = isDamage ? damageInput : afterInput
  const qtyNum =
    rawInput.trim() === '' ? Number.NaN : parseQtyInput(rawInput)
  const qtyValid =
    Number.isFinite(qtyNum) && Number.isInteger(qtyNum) && qtyNum >= 0
  const deltaNum =
    selected && qtyValid ? (isDamage ? -qtyNum : qtyNum - current) : null
  const nextNum = selected && deltaNum !== null ? current + deltaNum : null

  function handleProductChange(value: string) {
    const id = value === '' ? null : Number(value)
    const nextId = id !== null && Number.isFinite(id) ? id : null
    setProductId(nextId)
    const product =
      nextId !== null ? products.find((p) => p.id === nextId) ?? null : null
    setAfterInput(product ? String(product.onHand) : '')
    setDamageInput('')
    setErrors({})
  }

  function handleKindChange(next: AdjustmentKind) {
    setKind(next)
    setErrors((prev) => (prev.qty ? { ...prev, qty: undefined } : prev))
  }

  function validateQty(): { ok: true; qty: number } | { ok: false; message: string } {
    if (rawInput.trim() === '') {
      return {
        ok: false,
        message: isDamage ? s.errors.qtyRequiredDamage : s.errors.qtyRequiredActual,
      }
    }
    if (!qtyValid) {
      return { ok: false, message: s.errors.qtyInteger }
    }
    if (isDamage) {
      if (qtyNum <= 0) {
        return { ok: false, message: s.errors.damagePositive }
      }
      if (qtyNum > current) {
        return {
          ok: false,
          message: fill(s.errors.damageExceeds, { stock: formatQty(current, lang) }),
        }
      }
      return { ok: true, qty: qtyNum }
    }
    if (qtyNum === current) {
      return { ok: false, message: s.errors.noChange }
    }
    return { ok: true, qty: qtyNum }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    if (!selected) {
      setErrors({ product: s.errors.productRequired })
      requestAnimationFrame(() => document.getElementById('adjust-product')?.focus())
      return
    }

    const result = validateQty()
    if (!result.ok) {
      setErrors({ qty: result.message })
      requestAnimationFrame(() => document.getElementById('adjust-qty')?.focus())
      return
    }

    const delta = isDamage ? -result.qty : result.qty - current
    const resulting = current + delta
    if (delta === 0) {
      setErrors({ qty: s.errors.noChange })
      requestAnimationFrame(() => document.getElementById('adjust-qty')?.focus())
      return
    }
    if (resulting < 0) {
      setErrors({ qty: s.errors.negativeResult })
      requestAnimationFrame(() => document.getElementById('adjust-qty')?.focus())
      return
    }

    setErrors({})
    setSaving(true)
    try {
      await productsApi.adjust(selected.id, {
        clientRequestId: newClientRequestId(),
        delta,
        reason: ADJUSTMENT_KIND_REASONS[kind] as AdjustInput['reason'],
        note: note.trim() || null,
      })
      onSaved(localizedName(selected, lang), delta)
    } catch (err) {
      toast.error(errorMessage(err, t.errors.saveFailed))
    } finally {
      setSaving(false)
    }
  }

  const qtyHint = selected
    ? isDamage
      ? fill(s.qtyDamageHint, {
          stock: formatQty(current, lang),
          unit: unitLabel,
        })
      : kind === 'opening'
        ? s.qtyOpeningHint
        : kind === 'other'
          ? s.qtyOtherHint
          : s.qtyAdjustHint
    : undefined

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      dismissible={!saving}
      title={s.title}
      description={s.description}
      icon={<SlidersHorizontal className="size-5" />}
      closeLabel={t.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {s.cancel}
          </Button>
          <Button
            type="submit"
            form="adjust-stock-form"
            loading={saving}
            icon={<Check className="size-4" />}
          >
            {isDamage ? s.submitDamage : s.submitAdjust}
          </Button>
        </>
      }
    >
      <form
        id="adjust-stock-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-4"
      >
        <Field label={s.productLabel} required error={errors.product} htmlFor="adjust-product">
          <Select
            id="adjust-product"
            value={productId === null ? '' : String(productId)}
            onChange={(e) => handleProductChange(e.target.value)}
            invalid={!!errors.product}
            data-autofocus={productId === null ? true : undefined}
          >
            <option value="">{s.productPlaceholder}</option>
            {sorted.map((p) => (
              <option key={p.id} value={String(p.id)}>
                {fill(s.productOption, {
                  name: localizedName(p, lang),
                  sku: p.sku,
                  stock: formatQty(p.onHand, lang),
                  unit: stockUnitLabel(p, lang),
                })}
              </option>
            ))}
          </Select>
        </Field>

        <Field label={s.kindLabel} htmlFor="adjust-kind">
          <div id="adjust-kind" role="group" aria-label={s.kindAria}>
            <Segmented<AdjustmentKind>
              value={kind}
              onChange={handleKindChange}
              options={ADJUSTMENT_KINDS.map((value) => ({
                value,
                label: tr(ADJUSTMENT_KIND_LABELS[value], lang),
              }))}
              fullWidth
            />
          </div>
          <p className="mt-1 text-[11.5px] leading-5 text-muted">{s.kindHints[kind]}</p>
        </Field>

        <Field
          label={isDamage ? s.qtyDamageLabel : s.qtyActualLabel}
          required
          error={errors.qty}
          htmlFor="adjust-qty"
          hint={qtyHint}
        >
          <Input
            id="adjust-qty"
            inputMode="numeric"
            className="num"
            value={rawInput}
            onChange={(e) => {
              if (isDamage) setDamageInput(e.target.value)
              else setAfterInput(e.target.value)
              setErrors((prev) => (prev.qty ? { ...prev, qty: undefined } : prev))
            }}
            placeholder={
              isDamage
                ? s.qtyDamagePlaceholder
                : selected
                  ? formatQty(current, lang)
                  : s.qtyActualPlaceholderEmpty
            }
            invalid={!!errors.qty}
            data-autofocus={productId !== null ? true : undefined}
            autoComplete="off"
          />
        </Field>

        {selected ? (
          <div className="rounded-2xl border border-brand/15 bg-brand-soft/60 px-4 py-3.5">
            <div className="grid grid-cols-3 text-center">
              <div className="px-2">
                <p className="text-[11px] leading-4 text-muted">{s.previewCurrent}</p>
                <p className="num mt-1 font-display text-[20px] font-semibold leading-7 text-ink">
                  {formatQty(current, lang)}
                  <span className="ms-1 text-[10.5px] font-normal text-muted">
                    {unitLabel}
                  </span>
                </p>
              </div>
              <div className="border-x border-line/70 px-2">
                <p className="text-[11px] leading-4 text-muted">{s.previewChange}</p>
                <p
                  className={cn(
                    'mt-1 flex items-center justify-center gap-1 font-display text-[14.5px] font-semibold leading-7',
                    deltaNum === null || deltaNum === 0
                      ? 'text-muted'
                      : deltaNum > 0
                        ? 'text-success'
                        : 'text-danger',
                  )}
                >
                  {deltaNum === null ? (
                    '—'
                  ) : deltaNum === 0 ? (
                    s.noChange
                  ) : deltaNum > 0 ? (
                    <>
                      {s.increase}{' '}
                      <span className="num" dir="ltr">
                        +{formatQty(deltaNum, lang)}
                      </span>
                    </>
                  ) : (
                    <>
                      {s.decrease}{' '}
                      <span className="num" dir="ltr">
                        −{formatQty(Math.abs(deltaNum), lang)}
                      </span>
                    </>
                  )}
                </p>
              </div>
              <div className="px-2">
                <p className="text-[11px] leading-4 text-muted">{s.previewAfter}</p>
                <p
                  className={cn(
                    'num mt-1 font-display text-[20px] font-semibold leading-7',
                    nextNum !== null && nextNum < 0 ? 'text-danger' : 'text-ink',
                  )}
                >
                  {nextNum === null ? '—' : formatQty(nextNum, lang)}
                  {nextNum !== null ? (
                    <span className="ms-1 text-[10.5px] font-normal text-muted">
                      {unitLabel}
                    </span>
                  ) : null}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <div className="rounded-2xl border border-dashed border-line bg-surface-2/50 px-4 py-6 text-center text-[12px] leading-6 text-muted">
            {s.previewPlaceholder}
          </div>
        )}

        <Field label={s.noteLabel} htmlFor="adjust-note">
          <Textarea
            id="adjust-note"
            rows={2}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={s.notePlaceholder}
            className="min-h-[70px]"
            maxLength={240}
          />
        </Field>
      </form>
    </Modal>
  )
}
