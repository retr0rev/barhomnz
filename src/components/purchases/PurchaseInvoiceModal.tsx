/**
 * Purchase invoice create/edit modal — a restyled port of the legacy
 * `src/pages/Purchases.tsx` receiving form, preserving its validation,
 * idempotency-key lifecycle and ambiguous-failure handling:
 *
 * - One `newClientRequestId()` is generated per form intent and sent with the
 *   request. A **definitive** 4xx rejection leaves the form editable and the
 *   next edit regenerates the key (so a corrected retry never replays the old
 *   purchase). A network/5xx/unknown failure may have posted, so the form
 *   locks until the frozen payload is retried (same key) or explicitly
 *   discarded.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  Building2,
  Check,
  CircleAlert,
  PackageSearch,
  Plus,
  ReceiptText,
  Trash2,
} from 'lucide-react'
import type { ProductUnit } from '../../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  purchasesApi,
  type ProductSummary,
  type PurchaseDto,
  type PurchaseInput,
  type PurchaseUpdateInput,
  type SupplierDto,
} from '../../lib/api'
import { isAmbiguousSaleError } from '../../lib/checkout'
import { centsToUsdInput } from '../../lib/inventory'
import { cn } from '../../lib/cn'
import { UNIT_LABELS } from '../../lib/constants'
import {
  formatMoney,
  formatNumber,
  formatQty,
  parseMoneyInput,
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
import { Button, Field, Input, Modal, Segmented, Select, Textarea } from '../kit'
import { NewProductDialog } from '../NewProductDialog'
import { SectionTitle, displayName, isoLocalDate, type PurchasesStrings } from './helpers'

interface LineDraft {
  key: number
  productId: string
  qty: string
  unit: ProductUnit
  unitCost: string
}

let lineKeySeed = 0

function blankLine(): LineDraft {
  lineKeySeed += 1
  return { key: lineKeySeed, productId: '', qty: '1', unit: 'piece', unitCost: '' }
}

/** Parse a USD input into integer cents with string math — no float money. */
function parseUsdToCents(raw: string): number | null {
  const value = raw.trim()
  if (!value) return null
  if (!/^\d+(?:\.\d{0,2})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : null
}

function parseQty(raw: string): number | null {
  const value = raw.trim()
  if (!/^\d+$/.test(value)) return null
  const qty = Number(value)
  return Number.isSafeInteger(qty) && qty > 0 ? qty : null
}

/** Parse a tax percentage input ("15", "7.5", blank = 0) to basis points (0..10000). */
function parseTaxRateToBp(raw: string): number | null {
  const value = raw.trim()
  if (!value) return 0
  if (!/^\d+(?:\.\d{0,2})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  const bp = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(bp) && bp >= 0 && bp <= 10000 ? bp : null
}

/** Format stored basis points as a compact percent input ("1500" -> "15"). */
function taxRateBpToInput(bp: number | undefined): string {
  const safe =
    typeof bp === 'number' && Number.isFinite(bp)
      ? Math.max(0, Math.min(10000, Math.trunc(bp)))
      : 0
  if (safe === 0) return ''
  return (safe / 100).toFixed(2).replace(/\.?0+$/, '')
}

type PendingPurchaseRequest =
  | { kind: 'create'; payload: PurchaseInput }
  | { kind: 'edit'; id: number; payload: PurchaseUpdateInput }

function invoiceSubmitError(err: unknown, strings: PurchasesStrings): string {
  const f = strings.invoices.form
  if (err instanceof ApiRequestError) {
    if (err.code === 'PRODUCT_NOT_FOUND') return f.errProductMissing
    if (err.code === 'INVALID_UNIT') return f.errUnitServer
    if (err.code === 'SUPPLIER_NOT_FOUND') return f.errSupplierMissing
    if (err.code === 'PURCHASE_NOT_FOUND') return f.errPurchaseMissing
    if (err.code === 'INSUFFICIENT_STOCK') return f.errInsufficientStock
    if (err.code === 'PAID_EXCEEDS_TOTAL') return f.errPaidExceeds
    if (err.code === 'PURCHASE_HAS_PAYMENTS') return f.errHasPayments
    if (err.code === 'PURCHASE_HAS_RETURNS') return f.errHasReturns
    if (err.code === 'SUPPLIER_CHANGE_BLOCKED') return f.errSupplierChangePaid
  }
  return f.errSubmit
}

export function PurchaseInvoiceModal({
  purchase,
  suppliers,
  products,
  onClose,
  onSaved,
  onGoToSuppliers,
  onGoToProducts,
  onProductCreated,
}: {
  purchase: PurchaseDto | null
  suppliers: SupplierDto[]
  products: ProductSummary[]
  onClose: () => void
  onSaved: (result: { mode: 'create' | 'edit'; purchase: PurchaseDto }) => void
  onGoToSuppliers: () => void
  onGoToProducts: () => void
  onProductCreated: (product: ProductSummary) => void
}) {
  const { lang } = useI18n()
  const strings = tr(purchasesStrings, lang)
  const s = strings.invoices.form

  const [supplierId, setSupplierId] = useState(purchase ? String(purchase.supplierId) : '')
  const [invoiceRef, setInvoiceRef] = useState(purchase?.invoiceRef ?? '')
  const [note, setNote] = useState(purchase?.note ?? '')
  const [receivedDate, setReceivedDate] = useState(() =>
    purchase ? isoLocalDate(purchase.receivedAt) : isoLocalDate(),
  )
  const [landedAmount, setLandedAmount] = useState(() => {
    const cents = purchase?.landedCostUsdCents ?? 0
    return cents > 0 ? toMajorInput(cents, 'USD') : ''
  })
  const [landedMethod, setLandedMethod] = useState<'value' | 'qty'>(
    purchase?.landedCostMethod === 'qty' ? 'qty' : 'value',
  )
  const [landedNote, setLandedNote] = useState(purchase?.landedCostNote ?? '')
  const [taxRate, setTaxRate] = useState(() => taxRateBpToInput(purchase?.taxRateBp))
  const [lines, setLines] = useState<LineDraft[]>(() =>
    purchase
      ? purchase.lines.map((line) => {
          lineKeySeed += 1
          return {
            key: lineKeySeed,
            productId: String(line.productId),
            qty: String(line.qty),
            unit: line.unit ?? 'piece',
            unitCost: centsToUsdInput(line.unitCostUsdCents),
          }
        })
      : [blankLine()],
  )
  const [clientRequestId, setClientRequestId] = useState(() => newClientRequestId())
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [pendingUnknown, setPendingUnknown] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState(false)
  const pendingRequestRef = useRef<PendingPurchaseRequest | null>(null)
  const definitiveFailureRef = useRef(false)
  const focusLineKeyRef = useRef<number | null>(null)
  const pendingPanelRef = useRef<HTMLDivElement>(null)
  const [creatingFor, setCreatingFor] = useState<number | null>(null)

  const locked = submitting || pendingUnknown

  const collator = useMemo(() => new Intl.Collator(lang === 'ar' ? 'ar' : 'en'), [lang])
  // Keep the currently selected supplier visible even if it was later archived
  // (otherwise editing an old invoice would show an empty select).
  const activeSuppliers = useMemo(
    () =>
      suppliers
        .filter((entry) => entry.active !== false || String(entry.id) === supplierId)
        .sort((a, b) => collator.compare(a.name, b.name) || a.id - b.id),
    [suppliers, collator, supplierId],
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

  const parsedLines = useMemo(
    () =>
      lines.map((line) => {
        const qty = parseQty(line.qty)
        const cost = parseUsdToCents(line.unitCost)
        const lineTotal = qty !== null && cost !== null ? qty * cost : null
        const product = products.find((entry) => String(entry.id) === line.productId)
        const factor = product ? productUnitFactor(product, line.unit) : null
        const allowed = product ? productUnitFactor(product, line.unit) !== null : true
        const baseQty = qty !== null && factor !== null ? qty * factor : null
        return { line, product, qty, cost, lineTotal, allowed, factor, baseQty }
      }),
    [lines, products],
  )

  const totalUsdCents = parsedLines.reduce((sum, entry) => sum + (entry.lineTotal ?? 0), 0)

  const landedParsed = useMemo(() => {
    const raw = landedAmount.trim()
    if (raw === '') return { cents: 0 as number, error: null as string | null }
    const cents = parseMoneyInput(raw, 'USD')
    if (!Number.isFinite(cents) || cents < 0 || !Number.isSafeInteger(cents)) {
      return { cents: null as number | null, error: s.landedErr }
    }
    return { cents, error: null as string | null }
  }, [landedAmount, s.landedErr])
  const landedCents = landedParsed.cents ?? 0
  const taxRateBp = useMemo(() => parseTaxRateToBp(taxRate), [taxRate])
  const taxRateError = taxRateBp === null ? s.taxErr : null
  // Same half-up integer formula as the server (tax on pre-landed subtotal).
  const taxUsdCents =
    taxRateBp === null ? 0 : Math.floor((totalUsdCents * taxRateBp + 5000) / 10000)
  const grandTotalUsdCents = totalUsdCents + landedCents + taxUsdCents
  const taxRateLabel = taxRateBp !== null && taxRateBp > 0 ? `${taxRateBp / 100}%` : ''

  // A payload edit after a definitive rejection is a new intent: drop the old
  // idempotency key so the corrected retry cannot replay the rejected receipt.
  const formSignature = [
    purchase ? `edit:${purchase.id}` : 'new',
    supplierId,
    invoiceRef,
    note,
    receivedDate,
    landedAmount,
    landedMethod,
    landedNote,
    taxRate,
    ...lines.map(
      (line) => `${line.key}:${line.productId}:${line.qty}:${line.unit}:${line.unitCost}`,
    ),
  ].join('|')
  useEffect(() => {
    if (!definitiveFailureRef.current) return
    definitiveFailureRef.current = false
    setClientRequestId(newClientRequestId())
    setFormError(null)
  }, [formSignature])

  // Bring the cursor to the product picker of a line just added below.
  useEffect(() => {
    const key = focusLineKeyRef.current
    if (key === null) return
    focusLineKeyRef.current = null
    const field = document.getElementById(`purchase-product-${key}`)
    if (field instanceof HTMLSelectElement) field.focus()
  }, [lines])

  // Bring the frozen-retry panel into view when an ambiguous failure locks the form.
  useEffect(() => {
    if (!pendingUnknown) return
    pendingPanelRef.current?.scrollIntoView({ block: 'nearest' })
  }, [pendingUnknown])

  function updateLine(key: number, patch: Partial<LineDraft>) {
    setLines((previous) =>
      previous.map((line) => (line.key === key ? { ...line, ...patch } : line)),
    )
  }

  function addLine() {
    const line = blankLine()
    focusLineKeyRef.current = line.key
    setLines((previous) => [...previous, line])
  }

  function removeLine(key: number) {
    setLines((previous) => previous.filter((line) => line.key !== key))
  }

  /** Pick a catalog product; fill the cost from its last known cost. */
  function handleProductChange(lineKey: number, productId: string) {
    const product = products.find((entry) => String(entry.id) === productId)
    const line = lines.find((entry) => entry.key === lineKey)
    const unit = product ? defaultProductUnit(product) : ('piece' as ProductUnit)
    const patch: Partial<LineDraft> = { productId, unit }
    const factor = product ? (productUnitFactor(product, unit) ?? 1) : 1
    const knownCost = (product?.costUsdCents ?? 0) * factor
    if (line && line.unitCost.trim() === '' && knownCost > 0) {
      patch.unitCost = centsToUsdInput(knownCost)
    }
    updateLine(lineKey, patch)
  }

  /** Change the receiving unit; clear a stale base-unit cost hint only. */
  function handleUnitChange(lineKey: number, unit: ProductUnit) {
    const line = lines.find((entry) => entry.key === lineKey)
    const product = products.find((entry) => String(entry.id) === line?.productId)
    const patch: Partial<LineDraft> = { unit }
    if (product && line && line.unitCost.trim() === '') {
      const factor = productUnitFactor(product, unit) ?? 1
      const knownCost = (product.costUsdCents ?? 0) * factor
      if (knownCost > 0) patch.unitCost = centsToUsdInput(knownCost)
    }
    updateLine(lineKey, patch)
  }

  /** A product created inside the invoice is selected on its line at once. */
  function handleProductCreated(product: ProductSummary) {
    onProductCreated(product)
    if (creatingFor !== null) {
      const lineKey = creatingFor
      const line = lines.find((entry) => entry.key === lineKey)
      const unit = defaultProductUnit(product)
      const patch: Partial<LineDraft> = { productId: String(product.id), unit }
      const factor = productUnitFactor(product, unit) ?? 1
      const knownCost = (product.costUsdCents ?? 0) * factor
      if (line && line.unitCost.trim() === '' && knownCost > 0) {
        patch.unitCost = centsToUsdInput(knownCost)
      }
      updateLine(lineKey, patch)
    }
    setCreatingFor(null)
  }

  function validate(): string | null {
    if (!supplierId) return s.errSupplier
    if (lines.length === 0) return s.errItems
    for (const entry of parsedLines) {
      if (!entry.line.productId || !entry.product) return s.errProduct
      if (!entry.allowed) return s.errUnit
      if (entry.qty === null) return s.errQty
      if (entry.cost === null) return s.errCost
    }
    if (landedParsed.error) return landedParsed.error
    if (taxRateError) return taxRateError
    return null
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked) return
    const invalid = validate()
    if (invalid) {
      setFormError(invalid)
      return
    }

    const sharedFields = {
      clientRequestId,
      supplierId: Number(supplierId),
      invoiceRef: invoiceRef.trim() || null,
      note: note.trim() || null,
      ...(receivedDate ? { receivedDate } : {}),
      lines: parsedLines.map((entry) => ({
        productId: Number(entry.line.productId),
        qty: entry.qty as number,
        unit: entry.line.unit,
        unitCostUsdCents: entry.cost as number,
      })),
      // Always sent (even when 0) so a patch can clear a previous landed cost.
      landedCost: {
        amountUsdCents: landedParsed.cents ?? 0,
        method: landedMethod,
        note: landedNote.trim() || null,
      },
      // Always sent (even when 0) so an edit can clear a previous tax rate.
      taxRateBp: taxRateBp ?? 0,
    }
    const request: PendingPurchaseRequest = purchase
      ? { kind: 'edit', id: purchase.id, payload: sharedFields }
      : { kind: 'create', payload: sharedFields }
    // Freeze the exact payload for this intent; retries resend it verbatim.
    pendingRequestRef.current = request
    await runPurchaseRequest(request)
  }

  async function runPurchaseRequest(request: PendingPurchaseRequest): Promise<void> {
    if (submitting) return
    setSubmitting(true)
    setFormError(null)
    try {
      const saved =
        request.kind === 'edit'
          ? await purchasesApi.update(request.id, request.payload)
          : await purchasesApi.create(request.payload)
      setPendingUnknown(false)
      setDiscardConfirm(false)
      onSaved({ mode: request.kind, purchase: saved })
    } catch (err) {
      if (isAmbiguousSaleError(err)) {
        pendingRequestRef.current = request
        setPendingUnknown(true)
      } else {
        definitiveFailureRef.current = true
        pendingRequestRef.current = null
        setPendingUnknown(false)
        setDiscardConfirm(false)
        setFormError(invoiceSubmitError(err, strings))
      }
    } finally {
      setSubmitting(false)
    }
  }

  function retryFrozenPurchase(): void {
    const frozen = pendingRequestRef.current
    if (frozen === null || submitting) return
    setDiscardConfirm(false)
    void runPurchaseRequest(frozen)
  }

  function discardFrozenPurchase(): void {
    if (submitting) return
    if (!discardConfirm) {
      setDiscardConfirm(true)
      return
    }
    pendingRequestRef.current = null
    setPendingUnknown(false)
    setDiscardConfirm(false)
    definitiveFailureRef.current = false
    setClientRequestId(newClientRequestId())
    setFormError(null)
  }

  const gridCols = 'sm:grid-cols-[minmax(0,1fr)_72px_100px_108px_82px_32px]'
  const dismissible = !locked && creatingFor === null

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      dismissible={dismissible}
      title={purchase ? s.editTitle : s.createTitle}
      description={purchase ? s.editDescription : s.createDescription}
      icon={<ReceiptText className="size-5" />}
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
          <Button variant="secondary" onClick={onClose} disabled={locked}>
            {strings.common.cancel}
          </Button>
          <Button
            type="submit"
            form="invoice-form"
            loading={submitting}
            icon={<Check className="size-4" />}
            disabled={locked || products.length === 0}
          >
            {submitting ? s.submitting : purchase ? s.saveEdit : s.submit}
          </Button>
        </>
      }
    >
      <form
        id="invoice-form"
        onSubmit={(event) => void handleSubmit(event)}
        onKeyDown={(event) => {
          // Ctrl/Cmd+Enter posts the receipt without reaching for the button.
          if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault()
            event.currentTarget.requestSubmit()
          }
        }}
        noValidate
        className="space-y-5"
      >
        <section>
          <SectionTitle>{s.sectionInfo}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label={s.supplier} required htmlFor="purchase-supplier">
              {activeSuppliers.length === 0 ? (
                <div className="flex flex-col gap-2.5 rounded-2xl border border-dashed border-line bg-surface-2/50 p-3.5">
                  <div className="flex items-start gap-2">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand">
                      <Building2 className="size-4" aria-hidden="true" />
                    </span>
                    <div>
                      <p className="text-[12px] font-medium text-ink">{s.noSuppliersTitle}</p>
                      <p className="mt-0.5 text-[11px] leading-5 text-muted">
                        {s.noSuppliersDescription}
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Plus className="size-4" />}
                    onClick={onGoToSuppliers}
                    className="self-start"
                  >
                    {s.goAddSupplier}
                  </Button>
                </div>
              ) : (
                <Select
                  id="purchase-supplier"
                  value={supplierId}
                  disabled={locked}
                  onChange={(event) => setSupplierId(event.target.value)}
                >
                  <option value="">{s.supplierPlaceholder}</option>
                  {activeSuppliers.map((entry) => (
                    <option key={entry.id} value={entry.id}>
                      {entry.name}
                    </option>
                  ))}
                </Select>
              )}
            </Field>

            <Field label={s.invoiceRef} htmlFor="purchase-invoice">
              <Input
                id="purchase-invoice"
                maxLength={100}
                value={invoiceRef}
                disabled={locked}
                onChange={(event) => setInvoiceRef(event.target.value)}
                placeholder={s.invoiceRefPlaceholder}
                autoComplete="off"
              />
            </Field>

            <Field label={s.receivedDate} htmlFor="purchase-received-date">
              <Input
                id="purchase-received-date"
                type="date"
                value={receivedDate}
                disabled={locked}
                onChange={(event) => setReceivedDate(event.target.value)}
                className="num"
              />
            </Field>
          </div>

          <Field label={s.note} htmlFor="purchase-note" className="mt-4">
            <Textarea
              id="purchase-note"
              rows={2}
              maxLength={1000}
              value={note}
              disabled={locked}
              onChange={(event) => setNote(event.target.value)}
              placeholder={s.notePlaceholder}
              className="min-h-[70px]"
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
                  {parsedLines.map(({ line, product, baseQty, lineTotal }, index) => {
                    const rowNumber = index + 1
                    const unitOptions = product
                      ? productUnitOptions(product)
                      : [{ unit: 'piece' as ProductUnit, factor: 1 }]
                    const baseUnit = product ? productBaseUnit(product) : 'piece'
                    return (
                      <li
                        key={line.key}
                        className="rounded-2xl border border-line bg-surface-2/40 p-2.5"
                      >
                        <div className={cn('grid grid-cols-2 gap-2 sm:items-center', gridCols)}>
                          <div className="col-span-2 sm:col-span-1">
                            <div className="flex items-center gap-1.5">
                              <div className="min-w-0 flex-1">
                                <Select
                                  id={`purchase-product-${line.key}`}
                                  aria-label={fill(s.productAria, { n: rowNumber })}
                                  value={line.productId}
                                  disabled={locked}
                                  onChange={(event) =>
                                    handleProductChange(line.key, event.target.value)
                                  }
                                >
                                  <option value="">{s.productPlaceholder}</option>
                                  {sortedProducts.map((entry) => (
                                    <option key={entry.id} value={entry.id}>
                                      {`${displayName(entry, lang, entry.sku)} (${entry.sku})`}
                                    </option>
                                  ))}
                                </Select>
                              </div>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={fill(s.newProductAria, { n: rowNumber })}
                                title={s.newProductTitle}
                                icon={<Plus className="size-4" />}
                                onClick={() => setCreatingFor(line.key)}
                                disabled={locked}
                                className="shrink-0 text-muted hover:text-ink"
                              />
                            </div>
                          </div>

                          <Input
                            id={`purchase-qty-${line.key}`}
                            aria-label={fill(s.qtyAria, { n: rowNumber })}
                            inputMode="numeric"
                            className="num text-center"
                            value={line.qty}
                            disabled={locked}
                            onChange={(event) =>
                              updateLine(line.key, { qty: event.target.value })
                            }
                            placeholder={s.colQty}
                            autoComplete="off"
                          />

                          <Select
                            id={`purchase-unit-${line.key}`}
                            aria-label={fill(s.unitAria, { n: rowNumber })}
                            value={line.unit}
                            disabled={locked || !product}
                            onChange={(event) =>
                              handleUnitChange(line.key, event.target.value as ProductUnit)
                            }
                          >
                            {unitOptions.map((option) => (
                              <option key={option.unit} value={option.unit}>
                                {UNIT_LABELS[option.unit][lang]}
                              </option>
                            ))}
                          </Select>

                          <Input
                            id={`purchase-cost-${line.key}`}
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
                            disabled={locked}
                            onChange={(event) =>
                              updateLine(line.key, { unitCost: event.target.value })
                            }
                            placeholder="0.00"
                            autoComplete="off"
                          />

                          <span
                            dir="ltr"
                            className="num hidden text-end text-[12.5px] font-semibold text-ink sm:block"
                          >
                            {lineTotal === null ? (
                              <span className="font-normal text-muted">—</span>
                            ) : (
                              formatMoney(lineTotal, 'USD', lang)
                            )}
                          </span>

                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={fill(s.removeAria, { n: rowNumber })}
                            title={s.removeTitle}
                            icon={<Trash2 className="size-4" />}
                            onClick={() => removeLine(line.key)}
                            disabled={locked}
                            className="justify-self-end text-muted hover:bg-danger-soft hover:text-danger"
                          />
                        </div>
                        {baseQty !== null && line.unit !== baseUnit ? (
                          <p className="num mt-1.5 px-1 text-[10.5px] leading-4 text-muted">
                            = {formatQty(baseQty, lang)} {UNIT_LABELS[baseUnit][lang]}
                          </p>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              )}

              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
                <Button
                  id="invoice-add-line"
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="size-4" />}
                  onClick={addLine}
                  disabled={locked}
                >
                  {s.addLine}
                </Button>
                <span className="text-[11px] leading-5 text-muted">{s.costHint}</span>
              </div>
            </>
          )}
        </section>

        <section>
          <SectionTitle>{s.sectionLanded}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <Field
              label={s.landedAmount}
              htmlFor="purchase-landed-amount"
              error={landedParsed.error}
              hint={s.landedHint}
            >
              <Input
                id="purchase-landed-amount"
                inputMode="decimal"
                className="num"
                leading={
                  <span className="text-[12px] font-medium text-muted" aria-hidden="true">
                    $
                  </span>
                }
                value={landedAmount}
                disabled={locked}
                onChange={(event) => setLandedAmount(event.target.value)}
                placeholder={s.landedAmountPlaceholder}
                invalid={!!landedParsed.error}
                autoComplete="off"
              />
            </Field>

            <div className="space-y-4">
              <Field label={s.landedMethod}>
                <Segmented<'value' | 'qty'>
                  value={landedMethod}
                  onChange={(value) => {
                    if (!locked) setLandedMethod(value)
                  }}
                  fullWidth
                  options={[
                    { value: 'value', label: s.landedMethodValue },
                    { value: 'qty', label: s.landedMethodQty },
                  ]}
                />
              </Field>
              <Field label={s.landedNote} htmlFor="purchase-landed-note">
                <Input
                  id="purchase-landed-note"
                  maxLength={300}
                  value={landedNote}
                  disabled={locked}
                  onChange={(event) => setLandedNote(event.target.value)}
                  placeholder={s.landedNotePlaceholder}
                  autoComplete="off"
                />
              </Field>
            </div>
          </div>
        </section>

        <section>
          <SectionTitle>{s.taxSection}</SectionTitle>
          <div className="grid gap-4 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
            <Field
              label={s.taxRate}
              htmlFor="purchase-tax-rate"
              error={taxRateError}
              hint={s.taxHint}
            >
              <Input
                id="purchase-tax-rate"
                inputMode="decimal"
                className="num"
                trailing={
                  <span className="text-[12px] font-medium text-muted" aria-hidden="true">
                    %
                  </span>
                }
                value={taxRate}
                disabled={locked}
                onChange={(event) => setTaxRate(event.target.value)}
                placeholder={s.taxRatePlaceholder}
                invalid={!!taxRateError}
                autoComplete="off"
              />
            </Field>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 self-end pb-1 text-[12px] leading-5 text-muted">
              <span>
                {s.taxAmount}:{' '}
                <span className="num font-medium text-ink">
                  {formatMoney(taxUsdCents, 'USD', lang)}
                </span>
              </span>
              <span>
                {s.totalWithTax}:{' '}
                <span className="num font-semibold text-ink">
                  {formatMoney(grandTotalUsdCents, 'USD', lang)}
                </span>
              </span>
            </div>
          </div>
        </section>

        <div className="flex justify-end">
          <div className="w-full rounded-2xl border border-line bg-surface-2/60 p-4 sm:w-[310px]">
            <div className="flex items-center justify-between text-[12px] leading-5 text-muted">
              <span>{s.subtotal}</span>
              <span className="num text-ink">{formatMoney(totalUsdCents, 'USD', lang)}</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[12px] leading-5 text-muted">
              <span>{s.landedRow}</span>
              <span className="num text-ink">{formatMoney(landedCents, 'USD', lang)}</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[12px] leading-5 text-muted">
              <span>
                {s.taxRow}
                {taxRateLabel ? ` (${taxRateLabel})` : ''}
              </span>
              <span className="num text-ink">{formatMoney(taxUsdCents, 'USD', lang)}</span>
            </div>
            <div className="mt-1.5 flex items-center justify-between text-[12px] leading-5 text-muted">
              <span>{s.itemsCount}</span>
              <span className="num text-ink">{formatNumber(lines.length, 0, 0, lang)}</span>
            </div>
            <div className="mt-2.5 flex items-center justify-between border-t border-line pt-2.5">
              <span className="text-[12.5px] font-semibold text-ink">
                {taxUsdCents > 0
                  ? s.totalWithTax
                  : landedCents > 0
                    ? s.grandTotal
                    : s.total}
              </span>
              <span className="num font-display text-[18px] font-semibold leading-7 text-ink">
                {formatMoney(grandTotalUsdCents, 'USD', lang)}
              </span>
            </div>
          </div>
        </div>

        {pendingUnknown ? (
          <div
            ref={pendingPanelRef}
            role="alert"
            aria-live="assertive"
            className="space-y-2 rounded-xl bg-warning-soft px-3.5 py-3 ring-1 ring-inset ring-warning/25"
          >
            <p className="text-[12.5px] font-medium text-ink">{s.lockedTitle}</p>
            <p className="text-[11.5px] leading-5 text-muted">{s.lockedHint}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={retryFrozenPurchase} disabled={submitting} size="sm">
                {submitting ? s.submitting : s.retrySame}
              </Button>
              <Button
                variant="secondary"
                onClick={discardFrozenPurchase}
                disabled={submitting}
                size="sm"
              >
                {discardConfirm ? s.discardConfirm : s.discard}
              </Button>
            </div>
          </div>
        ) : null}

        <p className="text-[11px] leading-5 text-muted">{s.submitHint}</p>
      </form>

      {creatingFor !== null ? (
        <NewProductDialog
          initialCostUsdCents={
            parsedLines.find((entry) => entry.line.key === creatingFor)?.cost ?? null
          }
          onCancel={() => setCreatingFor(null)}
          onCreated={handleProductCreated}
        />
      ) : null}
    </Modal>
  )
}
