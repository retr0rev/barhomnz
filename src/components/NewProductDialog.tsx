/**
 * Create a product from inside a purchase receipt.
 *
 * Receiving stock for something the shop has never carried should not force a
 * detour through Inventory: the cashier types the new item's name/SKU right in
 * the line, the product is created (stock 0 — the receipt adds it) and the
 * line is selected.
 */
import { useState, type FormEvent } from 'react'
import { useI18n } from '../i18n'
import { productsApi, type ProductSummary } from '../lib/api'
import { kgInputToGrams } from '../lib/inventory'
import { Button, Icon, IconButton } from './ui'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

type DialogUnit = 'piece' | 'dozen' | 'set' | 'pack' | 'kg' | 'carton'

export function NewProductDialog({
  initialCostUsdCents,
  onCancel,
  onCreated,
}: {
  initialCostUsdCents: number | null
  onCancel: () => void
  onCreated: (product: ProductSummary) => void
}) {
  const { t } = useI18n()
  const [sku, setSku] = useState('')
  const [nameAr, setNameAr] = useState('')
  const [nameEn, setNameEn] = useState('')
  const [unit, setUnit] = useState<DialogUnit>('piece')
  const [weight, setWeight] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!nameAr.trim() && !nameEn.trim()) {
      setError(t.purchases.errNewName)
      return
    }
    let weightGrams: number | null = null
    if (unit === 'kg' && weight.trim() !== '') {
      try {
        weightGrams = kgInputToGrams(weight)
      } catch {
        setError(t.inventory.errWeight)
        return
      }
    }

    setSaving(true)
    setError(null)
    try {
      const product = await productsApi.create({
        sku: sku.trim() || undefined,
        nameAr: nameAr.trim() || null,
        nameEn: nameEn.trim() || null,
        unit,
        costUsdCents: initialCostUsdCents ?? 0,
        weightGrams,
        onHand: 0,
      })
      onCreated(product)
    } catch {
      setError(t.purchases.errNewCreate)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={t.purchases.newProduct}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onCancel()
      }}
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="w-full max-w-md space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop animate-dialog-in"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink">{t.purchases.newProduct}</h2>
            <p className="mt-0.5 text-xs text-slate-500">{t.purchases.newProductHint}</p>
          </div>
          <IconButton aria-label={t.purchases.cancel} onClick={onCancel} disabled={saving}>
            <Icon name="close" className="h-4 w-4" />
          </IconButton>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-slate-600">{t.purchases.sku}</span>
            <input
              autoFocus
              value={sku}
              onChange={(event) => setSku(event.target.value)}
              placeholder={t.purchases.skuAutoPlaceholder}
              className={`${INPUT_CLASS} font-mono`}
            />
            <span className="block text-xs text-slate-500">{t.purchases.skuAutoHint}</span>
          </label>
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-slate-600">{t.purchases.unitLabel}</span>
            <select
              value={unit}
              onChange={(event) => {
                const next = event.target.value as DialogUnit
                setUnit(next)
                if (next !== 'kg') setWeight('')
              }}
              className={INPUT_CLASS}
            >
              <option value="piece">{t.units.piece}</option>
              <option value="dozen">{t.units.dozen}</option>
              <option value="set">{t.units.set}</option>
              <option value="pack">{t.units.pack}</option>
              <option value="kg">{t.units.kg}</option>
              <option value="carton">{t.units.carton}</option>
            </select>
          </label>
          {unit === 'kg' ? (
            <label className="space-y-1.5 sm:col-span-2">
              <span className="text-xs font-medium text-slate-600">{t.inventory.weightKg}</span>
              <input
                inputMode="decimal"
                value={weight}
                onChange={(event) => setWeight(event.target.value)}
                placeholder={t.inventory.weightPlaceholder}
                className={INPUT_CLASS}
              />
            </label>
          ) : null}
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-slate-600">{t.purchases.nameAr}</span>
            <input
              value={nameAr}
              onChange={(event) => setNameAr(event.target.value)}
              className={INPUT_CLASS}
              dir="rtl"
            />
          </label>
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-slate-600">{t.purchases.nameEn}</span>
            <input
              value={nameEn}
              onChange={(event) => setNameEn(event.target.value)}
              className={INPUT_CLASS}
              dir="ltr"
            />
          </label>
        </div>

        {error ? (
          <p role="alert" className="text-sm text-rose-600">
            {error}
          </p>
        ) : null}

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button variant="secondary" onClick={onCancel} disabled={saving}>
            {t.purchases.cancel}
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? t.purchases.creating : t.purchases.createProduct}
          </Button>
        </div>
      </form>
    </div>
  )
}
