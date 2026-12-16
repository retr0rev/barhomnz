/**
 * Purchases page (Task 8): product-first receiving form + recent history.
 *
 * Product-first copy: products are created in Inventory before they can be
 * received here, so an empty `productsApi.list()` (the Task 5 stub until the
 * Task 6 UI wave lands) shows a "create products first" empty state instead
 * of a broken form.
 *
 * One `newClientRequestId()` is generated per form intent. It is shown
 * beside the form and frozen into the submitted payload. A **definitive**
 * 4xx rejection leaves the form editable: the next edit is a new intent and
 * regenerates the key (so a corrected retry never replays the old
 * purchase). A network/5xx/unknown failure may have posted, so the form
 * locks and the cashier must retry the frozen payload (same key) or
 * explicitly discard it — the documented escape hatch for checking the
 * history first.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { ProductUnit } from '../../shared/types'
import {
  ApiRequestError,
  newClientRequestId,
  productsApi,
  purchasesApi,
  suppliersApi,
  type ProductSummary,
  type PurchaseDto,
  type PurchaseInput,
  type PurchaseUpdateInput,
  type SupplierDto,
} from '../lib/api'
import { isAmbiguousSaleError } from '../lib/checkout'
import { centsToUsdInput } from '../lib/inventory'
import { formatUsdCents } from '../lib/format'
import {
  defaultProductUnit,
  productBaseUnit,
  productUnitFactor,
  productUnitOptions,
} from '../lib/units'
import { useI18n } from '../i18n'
import type { Lang } from '../i18n/en'
import { Badge, Button, Icon, IconButton, PageHeader } from '../components/ui'
import { PurchaseDetail } from '../components/PurchaseDetail'
import { OpeningImport } from '../components/OpeningImport'
import { NewProductDialog } from '../components/NewProductDialog'

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30'

const DATE_LOCALES: Record<Lang, string> = {
  en: 'en-US',
  ar: 'ar-SY-u-nu-latn',
}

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

/** Product/purchase-line name with cross-language fallback (spec §5). */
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
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

/**
 * Parse a USD input into integer cents with string math — no float money.
 * Returns null for empty or invalid input (max 2 decimals).
 */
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

function isoLocalDate(instant?: string): string {
  const date = instant ? new Date(instant) : new Date()
  if (Number.isNaN(date.getTime())) return isoLocalDate()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

type PendingPurchaseRequest =
  | { kind: 'create'; payload: PurchaseInput }
  | { kind: 'edit'; id: number; payload: PurchaseUpdateInput }

export function Purchases() {
  const { t, lang } = useI18n()

  const [suppliers, setSuppliers] = useState<SupplierDto[]>([])
  const [products, setProducts] = useState<ProductSummary[]>([])
  const [loadingData, setLoadingData] = useState(true)
  const [dataError, setDataError] = useState<string | null>(null)

  const [supplierId, setSupplierId] = useState('')
  const [invoiceRef, setInvoiceRef] = useState('')
  const [note, setNote] = useState('')
  const [receivedDate, setReceivedDate] = useState(() => isoLocalDate())
  const [editingPurchase, setEditingPurchase] = useState<PurchaseDto | null>(null)
  const [lines, setLines] = useState<LineDraft[]>(() => [blankLine()])
  const [clientRequestId, setClientRequestId] = useState(() => newClientRequestId())
  const [submitting, setSubmitting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  // Ambiguous-failure lifecycle (review I6): a network/5xx failure may have
  // posted, so the form locks until the frozen payload is retried/discarded.
  const [pendingUnknown, setPendingUnknown] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState(false)
  const pendingRequestRef = useRef<PendingPurchaseRequest | null>(null)
  const definitiveFailureRef = useRef(false)
  // Set by `addLine`: the product picker of the freshly added line takes
  // focus once React has painted it, so receiving never needs the mouse.
  const focusLineKeyRef = useRef<number | null>(null)

  const [history, setHistory] = useState<PurchaseDto[]>([])
  const [historyLoading, setHistoryLoading] = useState(true)
  const [historyError, setHistoryError] = useState<string | null>(null)
  // Receipt opened from the list; `null` shows the form + list again.
  const [detailId, setDetailId] = useState<number | null>(null)
  // Bulk opening-stock entry (paste from Excel) replaces the page.
  const [openingOpen, setOpeningOpen] = useState(false)
  // Line key whose "new product" dialog is open (`null` = closed).
  const [creatingFor, setCreatingFor] = useState<number | null>(null)

  const loadData = useCallback(async () => {
    setLoadingData(true)
    setDataError(null)
    try {
      const [nextSuppliers, nextProducts] = await Promise.all([
        suppliersApi.list(),
        productsApi.list(),
      ])
      setSuppliers(nextSuppliers)
      setProducts(nextProducts)
    } catch {
      setDataError(t.purchases.errLoad)
    } finally {
      setLoadingData(false)
    }
  }, [t])

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      setHistory(await purchasesApi.list())
    } catch {
      setHistoryError(t.purchases.errLoad)
    } finally {
      setHistoryLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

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

  // A payload edit after a definitive rejection is a new intent: drop the
  // old idempotency key so the corrected retry cannot replay the rejected
  // receipt. Ambiguous failures never set the flag (the form is locked).
  const formSignature = [
    editingPurchase ? `edit:${editingPurchase.id}` : 'new',
    supplierId,
    invoiceRef,
    note,
    receivedDate,
    ...lines.map(
      (line) =>
        `${line.key}:${line.productId}:${line.qty}:${line.unit}:${line.unitCost}`,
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

  const locked = submitting || pendingUnknown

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

  /** A product created inside the receipt is selected on its line at once. */
  function handleProductCreated(product: ProductSummary) {
    setProducts((previous) => [...previous, product])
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

  function resetForm() {
    setEditingPurchase(null)
    setSupplierId('')
    setInvoiceRef('')
    setNote('')
    setReceivedDate(isoLocalDate())
    setLines([blankLine()])
    setClientRequestId(newClientRequestId())
    setFormError(null)
    setSuccessMessage(null)
    pendingRequestRef.current = null
    definitiveFailureRef.current = false
    setPendingUnknown(false)
    setDiscardConfirm(false)
  }

  function openEditPurchase(purchase: PurchaseDto) {
    setEditingPurchase(purchase)
    setDetailId(null)
    setSupplierId(String(purchase.supplierId))
    setInvoiceRef(purchase.invoiceRef ?? '')
    setNote(purchase.note ?? '')
    setReceivedDate(isoLocalDate(purchase.receivedAt))
    setLines(
      purchase.lines.map((line) => {
        lineKeySeed += 1
        return {
          key: lineKeySeed,
          productId: String(line.productId),
          qty: String(line.qty),
          unit: line.unit ?? 'piece',
          unitCost: centsToUsdInput(line.unitCostUsdCents),
        }
      }),
    )
    setClientRequestId(newClientRequestId())
    setFormError(null)
    setSuccessMessage(null)
    pendingRequestRef.current = null
    definitiveFailureRef.current = false
    setPendingUnknown(false)
    setDiscardConfirm(false)
  }

  function validate(): string | null {
    if (!supplierId) return t.purchases.errSupplier
    if (lines.length === 0) return t.purchases.emptyLines
    for (const entry of parsedLines) {
      if (!entry.line.productId || !entry.product) return t.purchases.errProduct
      if (!entry.allowed) return t.purchases.errUnit
      if (entry.qty === null) return t.purchases.errQty
      if (entry.cost === null) return t.purchases.errCost
    }
    return null
  }

  function submitError(err: unknown): string {
    if (err instanceof ApiRequestError) {
      if (err.code === 'PRODUCT_NOT_FOUND') return t.purchases.errProductMissing
      if (err.code === 'INVALID_UNIT') return t.purchases.errUnit
      if (err.code === 'SUPPLIER_NOT_FOUND') return t.purchases.errSupplierMissing
      if (err.code === 'PURCHASE_NOT_FOUND') return t.purchases.errPurchaseMissing
      if (err.code === 'INSUFFICIENT_STOCK') return t.purchases.errInsufficientStock
      if (err.code === 'PAID_EXCEEDS_TOTAL') return t.purchases.errPaidExceeds
      if (err.code === 'PURCHASE_HAS_PAYMENTS') return t.purchases.errHasPayments
      if (err.code === 'SUPPLIER_CHANGE_BLOCKED') return t.purchases.errSupplierChangePaid
    }
    return t.purchases.errSubmit
  }

  async function refreshAfterMutation(): Promise<void> {
    await loadHistory()
    try {
      setProducts(await productsApi.list())
    } catch {
      // Keep the current catalog; the mutation itself already succeeded.
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (locked) return
    const invalid = validate()
    if (invalid) {
      setSuccessMessage(null)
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
    }
    const request: PendingPurchaseRequest = editingPurchase
      ? { kind: 'edit', id: editingPurchase.id, payload: sharedFields }
      : { kind: 'create', payload: sharedFields }
    // Freeze the exact payload for this intent; retries resend it verbatim.
    pendingRequestRef.current = request
    await runPurchaseRequest(request)
  }

  /**
   * Post one exact payload and route the outcome. Ambiguous failures keep
   * the payload frozen and lock the form; definitive 4xx failures unlock it
   * and arm key regeneration for the next edit.
   */
  async function runPurchaseRequest(request: PendingPurchaseRequest): Promise<void> {
    if (submitting) return
    setSubmitting(true)
    setFormError(null)
    setSuccessMessage(null)
    try {
      if (request.kind === 'edit') {
        await purchasesApi.update(request.id, request.payload)
      } else {
        await purchasesApi.create(request.payload)
      }
      setPendingUnknown(false)
      setDiscardConfirm(false)
      const wasEdit = request.kind === 'edit'
      resetForm()
      setSuccessMessage(wasEdit ? t.purchases.updated : t.purchases.posted)
      await refreshAfterMutation()
    } catch (err) {
      if (isAmbiguousSaleError(err)) {
        pendingRequestRef.current = request
        setPendingUnknown(true)
      } else {
        definitiveFailureRef.current = true
        pendingRequestRef.current = null
        setPendingUnknown(false)
        setDiscardConfirm(false)
        setFormError(submitError(err))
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

  const noProducts = !loadingData && products.length === 0
  const noSuppliers = !loadingData && suppliers.length === 0

  if (openingOpen) {
    return (
      <OpeningImport onClose={() => setOpeningOpen(false)} onImported={() => void loadHistory()} />
    )
  }

  const selectedPurchase =
    detailId === null ? null : history.find((purchase) => purchase.id === detailId) ?? null

  // A receipt replaces the whole page: the list is the index, this is the
  // document — so the back button reads as navigation, not as closing a popup.
  if (selectedPurchase) {
    return (
      <PurchaseDetail
        purchase={selectedPurchase}
        onBack={() => setDetailId(null)}
        onEdit={() => openEditPurchase(selectedPurchase)}
        onDeleted={() => {
          setDetailId(null)
          setSuccessMessage(t.purchases.deleted)
          void refreshAfterMutation()
        }}
        onChanged={refreshAfterMutation}
      />
    )
  }

  return (
    <div className="space-y-4 p-4 lg:p-6">
      <PageHeader
        title={t.purchases.title}
        subtitle={t.purchases.subtitle}
        actions={
          <Button variant="secondary" onClick={() => setOpeningOpen(true)}>
            <Icon name="plus" className="h-4 w-4" />
            {t.opening.title}
          </Button>
        }
      />

      {dataError ? (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
        >
          {dataError}
        </div>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)] lg:items-start">
        <section className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-ink">
              {editingPurchase ? t.purchases.editTitle : t.purchases.formTitle}
            </h2>
          </div>

          {noProducts ? (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">
              {t.purchases.noProducts} {t.purchases.noProductsHint}
            </p>
          ) : null}

          <form
              onSubmit={(event) => void handleSubmit(event)}
              onKeyDown={(event) => {
                // Ctrl/Cmd+Enter posts the receipt without reaching for the
                // button (the cashier's hands stay on the numeric keys).
                if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault()
                  event.currentTarget.requestSubmit()
                }
              }}
              className="space-y-4"
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1.5">
                  <label htmlFor="purchase-supplier" className="text-xs font-medium text-slate-600">
                    {t.purchases.supplier}
                  </label>
                  <select
                    id="purchase-supplier"
                    value={supplierId}
                    disabled={locked}
                    onChange={(event) => setSupplierId(event.target.value)}
                    className={INPUT_CLASS}
                  >
                    <option value="">{t.purchases.supplierPlaceholder}</option>
                    {suppliers.map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>
                        {supplier.name}
                      </option>
                    ))}
                  </select>
                  {noSuppliers ? (
                    <p className="text-xs text-amber-700">{t.purchases.noSuppliersHint}</p>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="purchase-invoice" className="text-xs font-medium text-slate-600">
                    {t.purchases.invoiceRef}
                  </label>
                  <input
                    id="purchase-invoice"
                    maxLength={100}
                    value={invoiceRef}
                    disabled={locked}
                    onChange={(event) => setInvoiceRef(event.target.value)}
                    placeholder={t.purchases.invoiceRefPlaceholder}
                    className={INPUT_CLASS}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="purchase-received-date" className="text-xs font-medium text-slate-600">
                    {t.purchases.receivedDate}
                  </label>
                  <input
                    id="purchase-received-date"
                    type="date"
                    value={receivedDate}
                    disabled={locked}
                    onChange={(event) => setReceivedDate(event.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="purchase-note" className="text-xs font-medium text-slate-600">
                  {t.purchases.note}
                </label>
                <input
                  id="purchase-note"
                  maxLength={1000}
                  value={note}
                  disabled={locked}
                  onChange={(event) => setNote(event.target.value)}
                  placeholder={t.purchases.notePlaceholder}
                  className={INPUT_CLASS}
                />
              </div>

              <div className="space-y-2">
                <span className="text-sm font-semibold text-ink">{t.purchases.lines}</span>

                {lines.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-border px-4 py-6 text-center text-sm text-slate-500">
                    {t.purchases.emptyLines}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {parsedLines.map(({ line, product, baseQty, lineTotal }) => {
                      const unitOptions = product
                        ? productUnitOptions(product)
                        : [{ unit: 'piece' as ProductUnit, factor: 1 }]
                      const baseUnit = product ? productBaseUnit(product) : 'piece'
                      return (
                        <li
                          key={line.key}
                          className="grid grid-cols-2 gap-2 rounded-lg border border-border p-2 sm:grid-cols-[minmax(0,1fr)_4.5rem_5.5rem_6.5rem_auto]"
                        >
                          <div className="col-span-2 sm:col-span-1">
                            <label htmlFor={`purchase-product-${line.key}`} className="sr-only">
                              {t.purchases.product}
                            </label>
                            <div className="flex items-center gap-1.5">
                              <select
                                id={`purchase-product-${line.key}`}
                                value={line.productId}
                                disabled={locked}
                                onChange={(event) =>
                                  handleProductChange(line.key, event.target.value)
                                }
                                className={`${INPUT_CLASS} min-w-0 flex-1`}
                              >
                                <option value="">{t.purchases.productPlaceholder}</option>
                                {products.map((product) => (
                                  <option key={product.id} value={product.id}>
                                    {displayName(product, lang, product.sku)} ({product.sku})
                                  </option>
                                ))}
                              </select>
                              {/* Receiving something the shop never carried:
                                  create it right here instead of leaving for
                                  Inventory and losing the receipt. */}
                              <IconButton
                                aria-label={t.purchases.newProduct}
                                title={t.purchases.newProduct}
                                onClick={() => setCreatingFor(line.key)}
                                disabled={locked}
                              >
                                <Icon name="plus" className="h-4 w-4" />
                              </IconButton>
                            </div>
                          </div>

                          <div>
                            <label htmlFor={`purchase-qty-${line.key}`} className="sr-only">
                              {t.purchases.qty}
                            </label>
                            <input
                              id={`purchase-qty-${line.key}`}
                              inputMode="numeric"
                              value={line.qty}
                              disabled={locked}
                              onChange={(event) =>
                                updateLine(line.key, { qty: event.target.value })
                              }
                              placeholder={t.purchases.qty}
                              className={INPUT_CLASS}
                            />
                          </div>

                          <div>
                            <label htmlFor={`purchase-unit-${line.key}`} className="sr-only">
                              {t.purchases.unitLabel}
                            </label>
                            <select
                              id={`purchase-unit-${line.key}`}
                              value={line.unit}
                              disabled={locked || !product}
                              onChange={(event) =>
                                handleUnitChange(line.key, event.target.value as ProductUnit)
                              }
                              className={INPUT_CLASS}
                            >
                              {unitOptions.map((option) => (
                                <option key={option.unit} value={option.unit}>
                                  {t.units[option.unit]}
                                </option>
                              ))}
                            </select>
                            {baseQty !== null && line.unit !== baseUnit ? (
                              <p className="mt-1 text-[10px] tabular-nums text-slate-400">
                                = {baseQty} {t.units[baseUnit]}
                              </p>
                            ) : null}
                          </div>

                          <div>
                            <label htmlFor={`purchase-cost-${line.key}`} className="sr-only">
                              {t.purchases.unitCost}
                            </label>
                            <input
                              id={`purchase-cost-${line.key}`}
                              inputMode="decimal"
                              value={line.unitCost}
                              disabled={locked}
                              onChange={(event) =>
                                updateLine(line.key, { unitCost: event.target.value })
                              }
                              placeholder={t.purchases.unitCost}
                              className={INPUT_CLASS}
                            />
                          </div>

                          <div className="col-span-2 flex items-center justify-between gap-2 sm:col-span-1 sm:justify-end">
                            <span
                              className="whitespace-nowrap text-sm tabular-nums text-slate-600"
                              title={t.purchases.lineTotal}
                            >
                              {lineTotal === null ? '—' : formatUsdCents(lineTotal, lang)}
                            </span>
                            <IconButton
                              aria-label={t.purchases.removeLine}
                              onClick={() => removeLine(line.key)}
                              disabled={locked}
                            >
                              <Icon name="trash" className="h-4 w-4" />
                            </IconButton>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>

              {/* The add-line control lives under the list (1.0): it is the
                  button a cashier hits most, and the bottom of the form is
                  where the hand already is after typing the last line. */}
              <Button
                variant="secondary"
                className="min-h-11 w-full border-dashed text-sm"
                onClick={addLine}
                disabled={locked}
              >
                <Icon name="plus" className="h-4 w-4" />
                {t.purchases.addLine}
              </Button>

              <div className="flex items-center justify-between border-t border-border pt-3 text-base font-semibold text-ink">
                <span>{t.purchases.total}</span>
                <span className="tabular-nums">{formatUsdCents(totalUsdCents, lang)}</span>
              </div>

              {pendingUnknown ? (
                <div
                  role="alert"
                  aria-live="assertive"
                  className="space-y-2 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-inset ring-amber-600/20"
                >
                  <p className="text-sm font-medium text-amber-900">
                    {t.purchases.errAmbiguous}
                  </p>
                  <p className="text-xs text-amber-800">{t.purchases.lockedHint}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      onClick={retryFrozenPurchase}
                      disabled={submitting}
                      className="px-3 py-1.5 text-xs"
                    >
                      {submitting ? t.purchases.submitting : t.purchases.retrySamePurchase}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={discardFrozenPurchase}
                      disabled={submitting}
                      className="px-3 py-1.5 text-xs"
                    >
                      {discardConfirm ? t.purchases.discardConfirm : t.purchases.discardPurchase}
                    </Button>
                  </div>
                </div>
              ) : null}

              {formError ? (
                <p role="alert" className="text-sm text-rose-600">
                  {formError}
                </p>
              ) : null}
              {successMessage ? (
                <p role="status" className="text-sm text-emerald-700">
                  {successMessage}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
                <p className="text-xs text-slate-400">{t.purchases.submitHint}</p>
                <div className="flex items-center gap-2">
                  <Button variant="secondary" onClick={resetForm} disabled={locked}>
                    {editingPurchase ? t.purchases.cancelEdit : t.purchases.reset}
                  </Button>
                  <Button type="submit" disabled={locked || noProducts}>
                    {submitting
                      ? t.purchases.submitting
                      : editingPurchase
                        ? t.purchases.saveEdit
                        : t.purchases.submit}
                  </Button>
                </div>
              </div>
            </form>
        </section>

        <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-card">
          <h2 className="text-sm font-semibold text-ink">{t.purchases.history}</h2>

          {historyError ? (
            <p role="alert" className="text-sm text-rose-600">
              {historyError}
            </p>
          ) : null}

          {historyLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }, (_, index) => (
                <div key={index} className="h-16 animate-pulse rounded-lg bg-slate-100" />
              ))}
            </div>
          ) : history.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-8 text-center text-sm text-slate-500">
              {t.purchases.historyEmpty}
            </p>
          ) : (
            <ul className="divide-y divide-border">
              {history.map((purchase) => (
                <li key={purchase.id}>
                  <button
                    type="button"
                    onClick={() => setDetailId(purchase.id)}
                    aria-label={`${t.purchases.receiptDetail} — ${purchase.supplierName}`}
                    className="group flex w-full items-center gap-3 rounded-lg px-2 py-3 text-start transition-colors hover:bg-canvas/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                  >
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary ring-1 ring-inset ring-primary/15">
                      <Icon name="purchases" className="h-4 w-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 truncate text-sm font-medium text-ink">
                          {purchase.supplierName}
                        </span>
                        <span className="whitespace-nowrap text-sm font-semibold tabular-nums text-ink">
                          {formatUsdCents(purchase.totalCostUsdCents, lang)}
                        </span>
                      </span>
                      <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                        <span className="tabular-nums">
                          {formatTimestamp(purchase.receivedAt, lang)}
                        </span>
                        {purchase.invoiceRef ? (
                          <Badge tone="neutral">
                            {t.purchases.invoice} {purchase.invoiceRef}
                          </Badge>
                        ) : null}
                        <Badge
                          tone={
                            purchase.paymentStatus === 'paid'
                              ? 'success'
                              : purchase.paymentStatus === 'partial'
                                ? 'warning'
                                : 'neutral'
                          }
                        >
                          {purchase.paymentStatus === 'paid'
                            ? t.purchases.paymentStatusPaid
                            : purchase.paymentStatus === 'partial'
                              ? t.purchases.paymentStatusPartial
                              : t.purchases.paymentStatusUnpaid}
                        </Badge>
                        {purchase.balanceUsdCents > 0 ? (
                          <span className="tabular-nums">
                            {t.purchases.remaining}: {formatUsdCents(purchase.balanceUsdCents, lang)}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    <Icon
                      name={lang === 'ar' ? 'chevron-left' : 'chevron-right'}
                      className="h-4 w-4 shrink-0 text-slate-300 transition-colors group-hover:text-slate-500"
                    />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {creatingFor !== null ? (
        <NewProductDialog
          initialCostUsdCents={
            parsedLines.find((entry) => entry.line.key === creatingFor)?.cost ?? null
          }
          onCancel={() => setCreatingFor(null)}
          onCreated={handleProductCreated}
        />
      ) : null}
    </div>
  )
}
