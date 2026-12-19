/**
 * New purchase order modal: supplier, optional expected date, notes and item
 * lines (product + quantity + allowed unit + unit cost in USD).
 */
import { useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Building2,
  Check,
  CircleAlert,
  PackagePlus,
  PackageSearch,
  Plus,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'
import type { ProductUnit } from '../../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  purchaseOrdersApi,
  type ProductSummary,
  type PurchaseOrderDetailDto,
  type SupplierDto,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import { cn } from '../../lib/cn'
import { UNIT_LABELS } from '../../lib/constants'
import {
  formatMoney,
  formatNumber,
  formatQty,
  parseMoneyInput,
  parseQtyInput,
  toMajorInput,
} from '../../lib/format'
import {
  defaultProductUnit,
  productBaseUnit,
  productUnitFactor,
  productUnitOptions,
} from '../../lib/units'
import { useI18n } from '../../i18n'
import { fill, tr } from '../../i18n/v2/tr'
import purchasesStrings from '../../i18n/v2/purchases'
import { Button, Field, Input, Modal, Select, Textarea } from '../kit'
import {
  displayName,
  expectedDateToMs,
  SectionTitle,
  type PurchasesStrings,
} from './helpers'

interface LineDraft {
  key: number
  productId: string
  qty: string
  unit: ProductUnit
  unitCost: string
}

type LineField = 'product' | 'qty' | 'unit' | 'cost'

interface LineError {
  field: LineField
  message: string
}

interface NewOrderErrors {
  supplier?: string
  expectedDate?: string
  items?: string
  lines: Record<number, LineError>
}

const EMPTY_ERRORS: NewOrderErrors = { lines: {} }

function prefillCost(product: ProductSummary, unit: ProductUnit): string {
  const factor = productUnitFactor(product, unit) ?? 1
  const cents = (product.costUsdCents ?? 0) * factor
  return cents > 0 ? toMajorInput(cents, 'USD') : ''
}

function linePreview(line: LineDraft): number | null {
  const rawQty = line.qty.trim()
  const rawCost = line.unitCost.trim()
  if (rawQty === '' || rawCost === '') return null
  const qty = parseQtyInput(rawQty)
  const cost = parseMoneyInput(rawCost, 'USD')
  const ok =
    Number.isFinite(qty) &&
    Number.isInteger(qty) &&
    qty > 0 &&
    Number.isFinite(cost) &&
    cost >= 0
  return ok ? qty * cost : null
}

function orderErrorText(err: unknown, s: PurchasesStrings): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'SUPPLIER_NOT_FOUND') return s.orders.newModal.errSupplierMissing
    if (err.code === 'PRODUCT_NOT_FOUND') return s.orders.newModal.errProductMissing
    if (err.code === 'INVALID_UNIT') return s.orders.newModal.errUnitServer
  }
  return s.orders.newModal.errSubmit
}

export interface NewPurchaseOrderInitialItem {
  productId: number
  qty: number
  unit?: ProductUnit
  unitCostUsdCents?: number
}

/** Build the initial line drafts (blank line, or prefill from a reorder link). */
function buildInitialLines(
  products: ProductSummary[],
  initialItems: NewPurchaseOrderInitialItem[] | undefined,
  nextKey: () => number,
): LineDraft[] {
  if (!initialItems || initialItems.length === 0) {
    return [{ key: nextKey(), productId: '', qty: '1', unit: 'piece', unitCost: '' }]
  }
  const seeds: LineDraft[] = []
  for (const item of initialItems) {
    const product = products.find((entry) => entry.id === item.productId)
    if (!product) continue
    const fallbackUnit = defaultProductUnit(product)
    const unit =
      item.unit && productUnitFactor(product, item.unit) !== null ? item.unit : fallbackUnit
    const qty =
      Number.isFinite(item.qty) && item.qty > 0 ? Math.max(1, Math.trunc(item.qty)) : 1
    const explicit = item.unitCostUsdCents
    const cents =
      typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0
        ? Math.trunc(explicit)
        : (product.costUsdCents ?? 0) * (productUnitFactor(product, unit) ?? 1)
    seeds.push({
      key: nextKey(),
      productId: String(product.id),
      qty: String(qty),
      unit,
      unitCost: cents > 0 ? toMajorInput(cents, 'USD') : '',
    })
  }
  if (seeds.length === 0) {
    return [{ key: nextKey(), productId: '', qty: '1', unit: 'piece', unitCost: '' }]
  }
  return seeds
}

export function NewPurchaseOrderModal({
  suppliers,
  products,
  initialItems,
  onClose,
  onCreated,
  onGoToSuppliers,
  onGoToProducts,
}: {
  suppliers: SupplierDto[]
  products: ProductSummary[]
  initialItems?: NewPurchaseOrderInitialItem[]
  onClose: () => void
  onCreated: (created: PurchaseOrderDetailDto) => void
  onGoToSuppliers: () => void
  onGoToProducts: () => void
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.orders.newModal

  const keyRef = useRef(2)
  const requestIdRef = useRef(newClientRequestId())
  const [supplierId, setSupplierId] = useState('')
  const [expectedDate, setExpectedDate] = useState('')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<LineDraft[]>(() =>
    buildInitialLines(products, initialItems, () => keyRef.current++),
  )
  const [errors, setErrors] = useState<NewOrderErrors>(EMPTY_ERRORS)
  const [saving, setSaving] = useState(false)

  const collator = useMemo(
    () => new Intl.Collator(lang === 'ar' ? 'ar' : 'en'),
    [lang],
  )
  const activeSuppliers = useMemo(
    () =>
      suppliers
        .filter((entry) => entry.active !== false)
        .sort((a, b) => collator.compare(a.name, b.name) || a.id - b.id),
    [suppliers, collator],
  )
  const sortedProducts = useMemo(
    () =>
      [...products].sort(
        (a, b) =>
          collator.compare(displayName(a, lang, a.sku), displayName(b, lang, b.sku)) ||
          a.id - b.id,
      ),
    [products, collator, lang],
  )
  const productsById = useMemo(() => {
    const map = new Map<string, ProductSummary>()
    for (const product of products) map.set(String(product.id), product)
    return map
  }, [products])

  const parsedLines = useMemo(
    () =>
      lines.map((line) => {
        const product = productsById.get(line.productId) ?? null
        const total = linePreview(line)
        return { line, product, total }
      }),
    [lines, productsById],
  )
  const subtotal = parsedLines.reduce((sum, entry) => sum + (entry.total ?? 0), 0)
  const canCreate = activeSuppliers.length > 0 && products.length > 0

  function clearError(key: 'supplier' | 'expectedDate' | 'items') {
    setErrors((prev) => (prev[key] ? { ...prev, [key]: undefined } : prev))
  }

  function clearLineError(key: number) {
    setErrors((prev) => {
      if (!prev.lines[key]) return prev
      const nextLines = { ...prev.lines }
      delete nextLines[key]
      return { ...prev, lines: nextLines }
    })
  }

  function updateLine(key: number, patch: Partial<LineDraft>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
    clearLineError(key)
  }

  function addLine() {
    const key = keyRef.current++
    setLines((prev) => [...prev, { key, productId: '', qty: '1', unit: 'piece', unitCost: '' }])
    clearError('items')
  }

  function removeLine(key: number) {
    setLines((prev) => prev.filter((line) => line.key !== key))
    setErrors((prev) => {
      const nextLines = { ...prev.lines }
      delete nextLines[key]
      return { ...prev, lines: nextLines }
    })
  }

  function handleProductChange(key: number, value: string) {
    const product = value === '' ? null : productsById.get(value) ?? null
    if (!product) {
      updateLine(key, { productId: '', unit: 'piece', unitCost: '' })
      return
    }
    const unit = defaultProductUnit(product)
    updateLine(key, { productId: value, unit, unitCost: prefillCost(product, unit) })
  }

  function handleUnitChange(key: number, unit: ProductUnit) {
    const line = lines.find((entry) => entry.key === key)
    const product = line ? productsById.get(line.productId) ?? null : null
    updateLine(key, product ? { unit, unitCost: prefillCost(product, unit) } : { unit })
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (saving) return

    const nextErrors: NewOrderErrors = { lines: {} }
    if (!supplierId || !activeSuppliers.some((entry) => String(entry.id) === supplierId)) {
      nextErrors.supplier = s.supplierRequired
    }
    if (expectedDate.trim() !== '' && expectedDateToMs(expectedDate) === null) {
      nextErrors.expectedDate = s.expectedDateInvalid
    }
    if (lines.length === 0) {
      nextErrors.items = s.errItems
    }

    const items: Array<{
      productId: number
      qty: number
      unit: ProductUnit
      unitCostUsdCents: number
    }> = []
    const lineErrors: Record<number, LineError> = {}
    let firstLineErrorId: string | null = null

    for (const entry of parsedLines) {
      const { line, product } = entry
      const rawQty = line.qty.trim()
      const rawCost = line.unitCost.trim()
      const qty = rawQty === '' ? Number.NaN : parseQtyInput(rawQty)
      const cost = rawCost === '' ? Number.NaN : parseMoneyInput(rawCost, 'USD')

      let field: LineField | null = null
      let message = ''
      if (!product) {
        field = 'product'
        message = s.errProduct
      } else if (productUnitFactor(product, line.unit) === null) {
        field = 'unit'
        message = s.errUnit
      } else if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
        field = 'qty'
        message = s.errQty
      } else if (!Number.isFinite(cost) || cost < 0) {
        field = 'cost'
        message = s.errCost
      }

      if (field) {
        lineErrors[line.key] = { field, message }
        if (!firstLineErrorId) firstLineErrorId = `po-line-${line.key}-${field}`
      } else if (product) {
        items.push({
          productId: product.id,
          qty: Math.trunc(qty),
          unit: line.unit,
          unitCostUsdCents: cost,
        })
      }
    }
    nextErrors.lines = lineErrors

    const hasErrors =
      Boolean(nextErrors.supplier || nextErrors.expectedDate || nextErrors.items) ||
      Object.keys(lineErrors).length > 0
    if (hasErrors) {
      setErrors(nextErrors)
      let focusId: string | null = null
      if (nextErrors.supplier) focusId = 'po-supplier'
      else if (nextErrors.expectedDate) focusId = 'po-expected'
      else if (lines.length === 0) focusId = 'po-add-line'
      else if (firstLineErrorId) focusId = firstLineErrorId
      if (focusId) {
        const id = focusId
        requestAnimationFrame(() => document.getElementById(id)?.focus())
      }
      return
    }

    setErrors(EMPTY_ERRORS)
    setSaving(true)
    try {
      const created = await purchaseOrdersApi.create({
        clientRequestId: requestIdRef.current,
        supplierId: Number(supplierId),
        expectedAt: expectedDate.trim() !== '' ? expectedDate.trim() : null,
        notes: notes.trim() || null,
        items,
      })
      onCreated(created)
    } catch (err) {
      if (!isAmbiguousSaleError(err)) requestIdRef.current = newClientRequestId()
      toast.error(orderErrorText(err, strings))
    } finally {
      setSaving(false)
    }
  }

  const gridCols =
    'sm:grid-cols-[minmax(0,1fr)_76px_104px_112px_84px_32px]'

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      dismissible={!saving}
      title={s.title}
      description={s.description}
      icon={<PackagePlus className="size-5" />}
      closeLabel={strings.common.close}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            {strings.common.cancel}
          </Button>
          <Button
            type="submit"
            form="new-purchase-order-form"
            loading={saving}
            icon={<Check className="size-4" />}
            disabled={!canCreate}
          >
            {s.submit}
          </Button>
        </>
      }
    >
      <form
        id="new-purchase-order-form"
        onSubmit={(e) => void handleSubmit(e)}
        noValidate
        className="space-y-5"
      >
        <section>
          <SectionTitle>{s.sectionInfo}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={s.supplier} required error={errors.supplier} htmlFor="po-supplier">
              {activeSuppliers.length === 0 ? (
                <div className="flex flex-col gap-3 rounded-2xl border border-dashed border-line bg-surface-2/50 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-start gap-2.5">
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
                      <Building2 className="size-[18px]" aria-hidden="true" />
                    </span>
                    <div>
                      <p className="text-[12.5px] font-medium text-ink">{s.noSuppliersTitle}</p>
                      <p className="mt-0.5 text-[11.5px] leading-5 text-muted">
                        {s.noSuppliersDescription}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    icon={<Plus className="size-4" />}
                    onClick={onGoToSuppliers}
                    className="shrink-0"
                  >
                    {s.goAddSupplier}
                  </Button>
                </div>
              ) : (
                <Select
                  id="po-supplier"
                  value={supplierId}
                  onChange={(e) => {
                    setSupplierId(e.target.value)
                    clearError('supplier')
                  }}
                  invalid={!!errors.supplier}
                  data-autofocus
                >
                  <option value="">{s.supplierPlaceholder}</option>
                  {activeSuppliers.map((entry) => (
                    <option key={entry.id} value={String(entry.id)}>
                      {entry.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field
              label={s.expectedDate}
              error={errors.expectedDate}
              htmlFor="po-expected"
              hint={s.expectedDateHint}
            >
              <Input
                id="po-expected"
                type="date"
                value={expectedDate}
                onChange={(e) => {
                  setExpectedDate(e.target.value)
                  clearError('expectedDate')
                }}
                className="num"
                invalid={!!errors.expectedDate}
              />
            </Field>
          </div>

          <Field
            label={s.notes}
            htmlFor="po-notes"
            hint={s.notesHint}
            className="mt-4"
          >
            <Textarea
              id="po-notes"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={s.notesPlaceholder}
              className="min-h-[70px]"
              maxLength={1000}
            />
          </Field>
        </section>

        <section>
          <SectionTitle>{s.sectionItems}</SectionTitle>

          {products.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-line bg-surface-2/50 px-5 py-6 text-center">
              <span className="mx-auto flex size-11 items-center justify-center rounded-2xl bg-brand-soft text-brand">
                <PackageSearch className="size-5" aria-hidden="true" />
              </span>
              <p className="mt-2.5 text-[12.5px] font-medium text-ink">{s.noProductsTitle}</p>
              <p className="mx-auto mt-0.5 max-w-sm text-[11.5px] leading-5 text-muted">
                {s.noProductsDescription}
              </p>
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus className="size-4" />}
                onClick={onGoToProducts}
                className="mt-3"
              >
                {s.goAddProduct}
              </Button>
            </div>
          ) : (
            <>
              <div
                className={cn(
                  'mb-2 hidden gap-2 px-1 text-[11px] font-medium text-muted sm:grid',
                  gridCols,
                )}
              >
                <span>{s.colProduct}</span>
                <span>{s.colQty}</span>
                <span>{s.colUnit}</span>
                <span>{s.colUnitCost}</span>
                <span className="text-end">{s.colTotal}</span>
                <span aria-hidden="true" />
              </div>

              {lines.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-line bg-surface-2/40 px-4 py-5 text-center text-[12px] leading-5 text-muted">
                  {s.emptyLines}
                </div>
              ) : (
                <ul className="space-y-2">
                  {parsedLines.map(({ line, product, total }, index) => {
                    const err = errors.lines[line.key]
                    const rowNumber = index + 1
                    const unitOptions = product
                      ? productUnitOptions(product)
                      : [{ unit: 'piece' as ProductUnit, factor: 1 }]
                    return (
                      <li
                        key={line.key}
                        className={cn(
                          'rounded-2xl border p-2.5',
                          err
                            ? 'border-danger/40 bg-danger-soft/30'
                            : 'border-line bg-surface-2/40',
                        )}
                      >
                        <div
                          className={cn(
                            'grid gap-2 sm:items-center',
                            gridCols,
                          )}
                        >
                          <Select
                            id={`po-line-${line.key}-product`}
                            aria-label={fill(s.productAria, { n: rowNumber })}
                            value={line.productId}
                            onChange={(e) => handleProductChange(line.key, e.target.value)}
                            invalid={err?.field === 'product'}
                          >
                            <option value="">{s.productPlaceholder}</option>
                            {sortedProducts.map((entry) => (
                              <option key={entry.id} value={String(entry.id)}>
                                {`${displayName(entry, lang, entry.sku)} — ${entry.sku} · ${s.stockLabel} ${formatQty(entry.onHand, lang)} ${UNIT_LABELS[productBaseUnit(entry)][lang]}`}
                              </option>
                            ))}
                          </Select>
                          <Input
                            id={`po-line-${line.key}-qty`}
                            aria-label={fill(s.qtyAria, { n: rowNumber })}
                            inputMode="numeric"
                            className="num text-center"
                            value={line.qty}
                            onChange={(e) => updateLine(line.key, { qty: e.target.value })}
                            placeholder="1"
                            invalid={err?.field === 'qty'}
                            autoComplete="off"
                          />
                          <Select
                            id={`po-line-${line.key}-unit`}
                            aria-label={fill(s.unitAria, { n: rowNumber })}
                            value={line.unit}
                            disabled={!product}
                            onChange={(e) =>
                              handleUnitChange(line.key, e.target.value as ProductUnit)
                            }
                            invalid={err?.field === 'unit'}
                          >
                            {unitOptions.map((option) => (
                              <option key={option.unit} value={option.unit}>
                                {UNIT_LABELS[option.unit][lang]}
                              </option>
                            ))}
                          </Select>
                          <Input
                            id={`po-line-${line.key}-cost`}
                            aria-label={fill(s.costAria, { n: rowNumber })}
                            inputMode="decimal"
                            className="num"
                            leading={
                              <span
                                className="text-[12px] font-medium text-muted"
                                aria-hidden="true"
                              >
                                $
                              </span>
                            }
                            value={line.unitCost}
                            onChange={(e) => updateLine(line.key, { unitCost: e.target.value })}
                            placeholder="0.00"
                            invalid={err?.field === 'cost'}
                            autoComplete="off"
                          />
                          <span
                            dir="ltr"
                            className="num hidden text-end text-[12.5px] font-semibold text-ink sm:block"
                          >
                            {total === null ? (
                              <span className="font-normal text-muted">—</span>
                            ) : (
                              formatMoney(total, 'USD', lang)
                            )}
                          </span>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.removeAria, { n: rowNumber })}
                            title={s.removeTitle}
                            onClick={() => removeLine(line.key)}
                            className="justify-self-end text-muted hover:bg-danger-soft hover:text-danger"
                          >
                            <Trash2 className="size-4" />
                          </Button>
                        </div>
                        {err ? (
                          <p className="mt-1.5 flex items-center gap-1 px-1 text-[11.5px] leading-5 text-danger">
                            <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                            {err.message}
                          </p>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}

              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button
                  id="po-add-line"
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="size-4" />}
                  onClick={addLine}
                >
                  {s.addLine}
                </Button>
                <span className="text-[11px] leading-5 text-muted">{s.costHint}</span>
              </div>
              {errors.items ? (
                <p
                  role="alert"
                  className="mt-2 flex items-center gap-1.5 text-[11.5px] leading-5 text-danger"
                >
                  <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
                  {errors.items}
                </p>
              ) : null}
            </>
          )}
        </section>

        {products.length > 0 ? (
          <div className="flex justify-end">
            <div className="w-full rounded-2xl border border-line bg-surface-2/60 p-4 sm:w-[310px]">
              <div className="flex items-center justify-between text-[12px] leading-5 text-muted">
                <span>{s.subtotal}</span>
                <span className="num text-ink">{formatMoney(subtotal, 'USD', lang)}</span>
              </div>
              <div className="mt-1.5 flex items-center justify-between text-[12px] leading-5 text-muted">
                <span>{s.itemsCount}</span>
                <span className="num text-ink">{formatNumber(lines.length, 0, 0, lang)}</span>
              </div>
              <div className="mt-2.5 flex items-center justify-between border-t border-line pt-2.5">
                <span className="text-[12.5px] font-semibold text-ink">{s.total}</span>
                <span className="num font-display text-[18px] font-semibold leading-7 text-ink">
                  {formatMoney(subtotal, 'USD', lang)}
                </span>
              </div>
            </div>
          </div>
        ) : null}
      </form>
    </Modal>
  )
}
