/**
 * POS browse + ticket + checkout (Tasks 5/6/10/12, wired in Task 10b).
 *
 * Catalog data comes from `productsApi`/`categoriesApi`. The ticket is the
 * real `src/lib/cart.ts` cart (`addToCart`/`increment`/`decrement` clamp to
 * `onHand`; the server stays authoritative at checkout), persisted to
 * `localStorage` under `barhomnz-cart-v1` and pruned against the catalog
 * whenever products (re)load. Each line carries a manually entered USD
 * price. Checkout rules live in `src/lib/checkout.ts`
 * (`validateCheckout` gates the Pay CTA, `parseMoneyInput` parses the
 * payment-currency tendered input, `saleErrorKey` maps server codes to
 * `checkout.*` messages). The search query is owned by App and shared with
 * the top bar.
 *
 * Idempotency-key lifecycle (`clientRequestId`, generated lazily at the
 * first submit attempt via a ref): the same key is kept across retries of
 * the same intent — including for the duplicate-ShamCash "use anyway"
 * resubmission — so the server can replay the original sale instead of
 * double-posting. The exact payload is frozen at submit. Only a
 * **definitive** 4xx rejection unlocks the ticket: a cart change after it
 * is a new intent and regenerates the key. A network/5xx/unknown failure
 * (see `isAmbiguousSaleError`) may have posted, so the ticket locks and
 * the cashier must retry the frozen payload (same key) or explicitly
 * discard (two-step inline confirm). The key is also regenerated on
 * success (ticket cleared) and on discard.
 *
 * Shift state here is a read-only mirror of `GET /api/shifts/current`:
 * the TopBar `ShiftBar` owns open/close and does not push updates, so this
 * page refetches shift + rates on mount, on window focus, via the manual
 * refresh button in the ticket header, and after a `NO_OPEN_SHIFT` /
 * `RATE_NOT_SET` rejection.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  CurrencyCode,
  FxRate,
  PaymentMethod,
  ProductUnit,
  SaleDto,
  SaleRequest,
} from '../../shared/types'
import {
  ApiRequestError,
  categoriesApi,
  fetchCurrentShift,
  fetchRates,
  newClientRequestId,
  productsApi,
  salesApi,
  type CategorySummary,
  type ProductSummary,
  type RatesResponse,
} from '../lib/api'
import {
  addToCart,
  buildSaleRequest,
  CartError,
  cartQty,
  clearCart,
  decrement,
  emptyCart,
  increment,
  maxQtyInUnit,
  priceIssue,
  removeLine,
  setLinePrice,
  setLineUnit,
  subtotalMinor,
  subtotalUsdCents,
  unitPriceFloorMinor,
  type CartState,
} from '../lib/cart'
import {
  formatMoneyInput,
  isAmbiguousSaleError,
  parseMoneyInput,
  saleErrorKey,
  validateCheckout,
} from '../lib/checkout'
import {
  productBaseUnit,
  productUnitFactor,
  productUnitOptions,
} from '../lib/units'
import { DecimalParseError, type DecimalParseReason } from '../components/ShiftBar'
import { useShiftOpen, setShiftOpen as publishShiftOpen } from '../lib/shiftStatus'
import { formatBusinessDate, formatItemCount, formatMoneyMinor, formatProductCount, formatUsdCents, formatWeightGrams } from '../lib/format'
import { generateReceiptPdf } from '../lib/pdf'
import { printReceipt } from '../lib/receipt'
import { saleToReceiptDto } from '../lib/receiptFromSale'
import { useI18n } from '../i18n'
import { saveBlob } from '../lib/download'
import type { Lang } from '../i18n/en'
import {
  Badge,
  Button,
  EmptyState,
  Icon,
  IconButton,
  PageHeader,
  useEscapeKey,
} from '../components/ui'
import { SalesHistory } from '../components/SalesHistory'

interface PosProps {
  query: string
}

type StockState = 'inStock' | 'lowStock' | 'outOfStock'

const CART_STORAGE_KEY = 'barhomnz-cart-v2'
const CURRENCY_STORAGE_KEY = 'barhomnz-pos-currency-v1'
const CURRENCIES: readonly CurrencyCode[] = ['USD', 'TL', 'SYP']
const UNIT_VALUES: readonly ProductUnit[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

function isProductUnit(value: unknown): value is ProductUnit {
  return typeof value === 'string' && (UNIT_VALUES as readonly string[]).includes(value)
}

const INPUT_CLASS =
  'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm tabular-nums text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50'

/** The 409 `details.earlier` payload of a duplicate ShamCash warning. */
interface DuplicateEarlier {
  saleId: number
  receiptNo: string
  businessDate: string
  paymentCurrency: CurrencyCode
  totalDueMinor: number
}

/** Product/category name with cross-language fallback (spec §5). */
function displayName(
  named: { nameEn: string | null; nameAr: string | null },
  lang: Lang,
  fallback: string,
): string {
  const primary = lang === 'ar' ? named.nameAr : named.nameEn
  const secondary = lang === 'ar' ? named.nameEn : named.nameAr
  return primary || secondary || fallback
}

function stockState(product: ProductSummary): StockState {
  if (product.onHand <= 0) return 'outOfStock'
  if (product.onHand <= product.reorderPoint) return 'lowStock'
  return 'inStock'
}

/** Drop lines for missing/blocked products and clamp quantities to `onHand`. */
function pruneCart(cart: CartState, products: ProductSummary[]): CartState {
  const byId = new Map(products.map((product) => [product.id, product]))
  const lines = cart.lines.flatMap((line) => {
    const product = byId.get(line.productId)
    if (!product) return []
    const factor = productUnitFactor(product, line.unit)
    if (factor === null) return []
    const maxQty = Math.floor(Math.max(product.onHand, 0) / factor)
    const qty = Number.isFinite(line.qty)
      ? Math.min(Math.max(Math.trunc(line.qty), 0), maxQty)
      : 0
    if (qty < 1) return []
    const price =
      typeof line.unitPriceMinor === 'number' &&
      Number.isSafeInteger(line.unitPriceMinor) &&
      line.unitPriceMinor > 0
        ? line.unitPriceMinor
        : null
    return [{ productId: line.productId, qty, unit: line.unit, unitPriceMinor: price }]
  })
  const unchanged =
    lines.length === cart.lines.length &&
    lines.every((line, index) => {
      const current = cart.lines[index]
      return (
        line.qty === current.qty &&
        line.unit === current.unit &&
        line.unitPriceMinor === current.unitPriceMinor
      )
    })
  return unchanged ? cart : { lines }
}

/** Lazy-load the persisted ticket; any malformed payload starts empty. */
function loadStoredCart(): CartState {
  if (typeof window === 'undefined') return emptyCart()
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY)
    if (!raw) return emptyCart()
    const parsed = JSON.parse(raw) as { lines?: unknown }
    if (!parsed || !Array.isArray(parsed.lines)) return emptyCart()
    const seen = new Set<number>()
    const lines: CartState['lines'] = []
    for (const entry of parsed.lines) {
      const row = entry as {
        productId?: unknown
        qty?: unknown
        unit?: unknown
        unitPriceMinor?: unknown
      } | null
      if (!row || typeof row !== 'object') continue
      const { productId, qty, unit, unitPriceMinor } = row
      if (!Number.isSafeInteger(productId) || (productId as number) <= 0) continue
      if (!Number.isSafeInteger(qty) || (qty as number) <= 0) continue
      if (!isProductUnit(unit)) continue
      if (seen.has(productId as number)) continue
      seen.add(productId as number)
      const price =
        typeof unitPriceMinor === 'number' &&
        Number.isSafeInteger(unitPriceMinor) &&
        unitPriceMinor > 0
          ? unitPriceMinor
          : null
      lines.push({
        productId: productId as number,
        qty: qty as number,
        unit,
        unitPriceMinor: price,
      })
    }
    return { lines }
  } catch {
    return emptyCart()
  }
}

/** Remember the currency the saved ticket's prices are entered in. */
function loadStoredCurrency(): CurrencyCode {
  if (typeof window === 'undefined') return 'USD'
  try {
    const raw = window.localStorage.getItem(CURRENCY_STORAGE_KEY)
    return raw === 'TL' || raw === 'SYP' || raw === 'USD' ? raw : 'USD'
  } catch {
    return 'USD'
  }
}

/** Raw text of the manual price inputs, keyed by product id. */
function priceTextsFromCart(
  cart: CartState,
  currency: CurrencyCode,
): Record<number, string> {
  const texts: Record<number, string> = {}
  for (const line of cart.lines) {
    if (line.unitPriceMinor !== null && line.unitPriceMinor > 0) {
      texts[line.productId] = formatMoneyInput(line.unitPriceMinor, currency)
    }
  }
  return texts
}

interface MoneyParse {
  /** Minor units, or null when the text is unparsable (or not entered). */
  minor: number | null
  reason: DecimalParseReason | null
}

/** Parse a money input without throwing into the render path. */
function tryParseMoney(text: string, currency: CurrencyCode, emptyAsNull: boolean): MoneyParse {
  if (text.trim() === '') return { minor: emptyAsNull ? null : 0, reason: null }
  try {
    return { minor: parseMoneyInput(text, currency), reason: null }
  } catch (error) {
    if (error instanceof DecimalParseError) return { minor: null, reason: error.reason }
    throw error
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/** Narrow `409 DUPLICATE_SHAMCASH` details to the modal's earlier-sale shape. */
function earlierFromDetails(details: unknown): DuplicateEarlier | null {
  const earlier = asRecord(asRecord(details)?.earlier)
  if (!earlier) return null
  const currency = earlier.paymentCurrency
  if (currency !== 'USD' && currency !== 'TL' && currency !== 'SYP') return null
  if (
    typeof earlier.saleId !== 'number' ||
    typeof earlier.receiptNo !== 'string' ||
    typeof earlier.businessDate !== 'string' ||
    typeof earlier.totalDueMinor !== 'number'
  ) {
    return null
  }
  return {
    saleId: earlier.saleId,
    receiptNo: earlier.receiptNo,
    businessDate: earlier.businessDate,
    paymentCurrency: currency,
    totalDueMinor: earlier.totalDueMinor,
  }
}

interface SegmentOption {
  value: string
  label: string
}

function SegmentedControl({
  label,
  options,
  value,
  onChange,
  disabled,
}: {
  label: string
  options: SegmentOption[]
  value: string
  onChange: (next: string) => void
  disabled?: boolean
}) {
  return (
    <div>
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <div className="mt-1.5 flex gap-1 rounded-lg bg-slate-100 p-1" role="group" aria-label={label}>
        {options.map((option) => {
          const active = option.value === value
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={active}
              disabled={disabled}
              onClick={() => onChange(option.value)}
              className={`min-h-8 flex-1 rounded-md px-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-60 ${
                active
                  ? 'bg-card text-ink shadow-sm ring-1 ring-slate-900/5'
                  : 'text-slate-600 hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function Pos({ query }: PosProps) {
  const { t, lang } = useI18n()
  const [products, setProducts] = useState<ProductSummary[]>([])
  const [categories, setCategories] = useState<CategorySummary[]>([])
  const [categoryId, setCategoryId] = useState<number | 'all'>('all')
  const [cart, setCart] = useState<CartState>(loadStoredCart)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  // Payment intent.
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('cash')
  const [currency, setCurrency] = useState<CurrencyCode>(loadStoredCurrency)
  const [priceTexts, setPriceTexts] = useState<Record<number, string>>(() =>
    priceTextsFromCart(loadStoredCart(), loadStoredCurrency()),
  )
  const [tenderedText, setTenderedText] = useState('')
  const [shamcashNo, setShamcashNo] = useState('')

  // Shift / rates mirror (TopBar ShiftBar owns open/close).
  const [shiftOpen, setShiftOpen] = useState<boolean | null>(null)
  const [openShiftDate, setOpenShiftDate] = useState<string | null>(null)
  const [ratesResponse, setRatesResponse] = useState<RatesResponse | null>(null)

  // Submission state.
  const [processing, setProcessing] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)
  const [duplicateEarlier, setDuplicateEarlier] = useState<DuplicateEarlier | null>(null)
  const [completedSale, setCompletedSale] = useState<SaleDto | null>(null)
  const [pdfBusy, setPdfBusy] = useState(false)
  const [saleActionError, setSaleActionError] = useState<string | null>(null)
  // Ambiguous-failure lifecycle (review I6): the last submit may have posted
  // but the client never learned the result. The ticket stays locked until
  // the cashier retries the frozen payload or explicitly discards it.
  const [pendingUnknown, setPendingUnknown] = useState(false)
  const [discardConfirm, setDiscardConfirm] = useState(false)

  const clientRequestIdRef = useRef<string | null>(null)
  const failedAttemptRef = useRef(false)
  // Exact payload of the in-flight/ambiguous submit. A retry resends this
  // frozen request (same clientRequestId) instead of rebuilding from state.
  const pendingRequestRef = useRef<SaleRequest | null>(null)

  // Esc dismisses the success / duplicate-warning dialogs (Task 16 a11y).
  // Both handlers are hoisted function declarations defined below.
  useEscapeKey(completedSale !== null, closeCompletedSale)
  useEscapeKey(duplicateEarlier !== null && !processing, cancelDuplicate)

  const productsById = useMemo(
    () => new Map(products.map((product) => [product.id, product])),
    [products],
  )

  /** Catalog refresh used after a sale/refund restocks products (Task 12/14). */
  const reloadProducts = useCallback(async () => {
    try {
      const next = await productsApi.list()
      setProducts(next)
      setCart((previous) => pruneCart(previous, next))
    } catch {
      // Keep the current catalog; the history panel surfaced the refund.
    }
  }, [])

  /** Refetch the shift + rates mirror (mount, focus, manual refresh). */
  const refreshShiftAndRates = useCallback(async () => {
    const [shiftResult, ratesResult] = await Promise.allSettled([fetchCurrentShift(), fetchRates()])
    if (shiftResult.status === 'fulfilled') {
      const open = shiftResult.value.open !== null
      setShiftOpen(open)
      setOpenShiftDate(shiftResult.value.open?.businessDate ?? null)
      // Publish so the top bar, the exit guard and this ticket share one truth.
      publishShiftOpen(open)
    }
    if (ratesResult.status === 'fulfilled') {
      setRatesResponse(ratesResult.value)
    }
  }, [])

  // The top bar owns open/close. When it publishes a change, re-read here so a
  // freshly opened shift unlocks Pay immediately (and a closed one locks it).
  const sharedShiftOpen = useShiftOpen()
  useEffect(() => {
    if (sharedShiftOpen === null) return
    setShiftOpen((current) => (current === sharedShiftOpen ? current : sharedShiftOpen))
    void refreshShiftAndRates()
  }, [sharedShiftOpen, refreshShiftAndRates])

  async function loadCatalog() {
    setLoading(true)
    setLoadError(false)
    try {
      const [nextProducts, nextCategories] = await Promise.all([
        productsApi.list(),
        categoriesApi.list(),
      ])
      setProducts(nextProducts)
      setCategories(nextCategories)
      setCart((previous) => pruneCart(previous, nextProducts))
    } catch {
      // A failed catalog load must never look like an empty store at the
      // register (Impeccable P0-1); show the error banner + retry instead.
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadCatalog()
  }, [])

  useEffect(() => {
    void refreshShiftAndRates()
  }, [refreshShiftAndRates])

  // The TopBar ShiftBar owns opening/closing; refetch on window focus so a
  // shift opened there is picked up when the cashier returns to this tab.
  useEffect(() => {
    const onFocus = () => void refreshShiftAndRates()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshShiftAndRates])

  // Persist the ticket across reloads (spec §5; not an offline queue).
  useEffect(() => {
    try {
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart))
    } catch {
      // Storage unavailable (private mode); the ticket still works in-memory.
    }
  }, [cart])

  useEffect(() => {
    try {
      window.localStorage.setItem(CURRENCY_STORAGE_KEY, currency)
    } catch {
      // Storage unavailable; currency still works for this session.
    }
  }, [currency])

  // A cart change after a failed attempt is a new intent: drop the pending
  // idempotency key so the next submit generates a fresh one. Retries with
  // an unchanged cart keep the same key (server replays / no-ops safely).
  const cartSignature = cart.lines
    .map((line) => `${line.productId}:${line.qty}:${line.unit}:${line.unitPriceMinor ?? ''}`)
    .join(',')
  useEffect(() => {
    if (failedAttemptRef.current) {
      clientRequestIdRef.current = null
      failedAttemptRef.current = false
    }
  }, [cartSignature])

  const search = query.trim().toLowerCase()
  const visibleProducts = products.filter((product) => {
    if (categoryId !== 'all' && product.categoryId !== categoryId) return false
    if (!search) return true
    return [product.nameEn, product.nameAr, product.sku].some((value) =>
      value ? value.toLowerCase().includes(search) : false,
    )
  })

  const ticketLines = cart.lines.flatMap((line) => {
    const product = productsById.get(line.productId)
    return product
      ? [
          {
            product,
            qty: line.qty,
            unit: line.unit,
            unitPriceMinor: line.unitPriceMinor,
          },
        ]
      : []
  })

  const ticketCount = ticketLines.length

  const selectedRate: FxRate | null =
    currency === 'USD' ? null : (ratesResponse?.rates[currency] ?? null)
  const ratePresent = currency === 'USD' || selectedRate !== null
  const showNoRateWarning = currency !== 'USD' && ratesResponse !== null && selectedRate === null
  const effectiveRate = currency === 'USD' ? null : selectedRate

  // Per-line price issues against the converted cost of one selected unit.
  // The first one blocks Pay; the ticket shows the message under the line.
  const priceIssues = new Map<number, 'PRICE_REQUIRED' | 'PRICE_NOT_ABOVE_COST'>()
  let firstPriceError: 'PRICE_REQUIRED' | 'PRICE_NOT_ABOVE_COST' | null = null
  for (const line of cart.lines) {
    const product = productsById.get(line.productId)
    if (!product) continue
    const floorMinor = unitPriceFloorMinor(product, line.unit, currency, effectiveRate)
    const issue = priceIssue(line.unitPriceMinor, floorMinor)
    if (issue !== null) {
      priceIssues.set(line.productId, issue)
      if (firstPriceError === null) firstPriceError = issue
    }
  }

  const subtotal = subtotalMinor(cart)
  const subtotalUsd = subtotalUsdCents(cart, currency, effectiveRate)
  const tenderedParsed = tryParseMoney(tenderedText, currency, true)

  const totalDueMinor =
    cart.lines.length > 0 && ratePresent ? subtotal : null
  const changeMinor =
    paymentMethod === 'cash' && tenderedParsed.minor !== null && totalDueMinor !== null
      ? tenderedParsed.minor - totalDueMinor
      : null

  const validation = validateCheckout({
    cartEmpty: cart.lines.length === 0,
    shiftOpen,
    currency,
    ratePresent,
    priceError: firstPriceError,
    tenderedMinor: tenderedParsed.minor,
    method: paymentMethod,
    shamcashNo,
    totalDueMinor,
  })
  const submitDisabled =
    processing ||
    pendingUnknown ||
    validation !== null ||
    tenderedParsed.reason !== null
  // While a sale result is unknown the whole ticket is frozen: editing it
  // would silently change the intent behind the pending idempotency key.
  const locked = processing || pendingUnknown

  function handleCurrencyChange(next: CurrencyCode) {
    if (locked || next === currency) return
    setCurrency(next)
    // Line prices are entered in the payment currency; reinterpreting old
    // digits in a new currency would silently misprice the ticket.
    setPriceTexts({})
    setCart((previous) => {
      let changed = false
      const lines = previous.lines.map((line) => {
        if (line.unitPriceMinor === null) return line
        changed = true
        return { ...line, unitPriceMinor: null }
      })
      return changed ? { lines } : previous
    })
    // Tendered is entered in the payment currency (C4); carrying the same
    // digits into another currency would silently reinterpret them.
    setTenderedText('')
    setServerError(null)
  }

  /** Type a manual unit price (in the payment currency) on a ticket line. */
  function handleLinePriceChange(productId: number, text: string) {
    setPriceTexts((previous) => ({ ...previous, [productId]: text }))
    let minor: number | null = null
    if (text.trim() !== '') {
      try {
        const parsed = parseMoneyInput(text, currency)
        minor = parsed > 0 ? parsed : null
      } catch {
        minor = null
      }
    }
    setCart((previous) => setLinePrice(previous, productId, minor))
  }

  /** Change a line's selling unit; its old-unit price is cleared. */
  function handleLineUnitChange(product: ProductSummary, unit: ProductUnit) {
    setCart((previous) => setLineUnit(previous, product, unit))
    setPriceTexts((previous) => {
      if (!(product.id in previous)) return previous
      const next = { ...previous }
      delete next[product.id]
      return next
    })
  }

  /** Add a product from the grid; a brand-new line starts with a blank price. */
  function handleAddProduct(product: ProductSummary) {
    const alreadyOnTicket = cartQty(cart, product.id) > 0
    setCart((previous) => addToCart(previous, product))
    if (!alreadyOnTicket) {
      setPriceTexts((previous) => {
        if (!(product.id in previous)) return previous
        const next = { ...previous }
        delete next[product.id]
        return next
      })
    }
  }

  function handleMethodChange(next: PaymentMethod) {
    if (locked || next === paymentMethod) return
    setPaymentMethod(next)
    setServerError(null)
  }

  function handleClearTicket() {
    if (locked) return
    setCart(clearCart())
    setPriceTexts({})
    setTenderedText('')
    setShamcashNo('')
    setServerError(null)
    clientRequestIdRef.current = null
    failedAttemptRef.current = false
    pendingRequestRef.current = null
  }

  function parseMessageFor(text: string): string {
    try {
      parseMoneyInput(text, currency)
      return t.checkout.errNumber
    } catch (error) {
      return error instanceof DecimalParseError && error.reason === 'digits'
        ? t.checkout.errDecimals
        : t.checkout.errNumber
    }
  }

  /**
   * Send one exact `SaleRequest` and route the outcome:
   * - success → clear the ticket and unlock;
   * - `DUPLICATE_SHAMCASH` (definitive 409) → existing warning dialog; the
   *   acknowledged retry resends this same frozen payload + flag;
   * - ambiguous (network / 5xx / unknown) → keep the payload frozen and
   *   lock the ticket behind the retry/discard panel;
   * - any other 4xx → definitive rejection, unlock and let edits start a
   *   new intent (key regenerated on the next cart change).
   */
  async function runSaleRequest(request: SaleRequest): Promise<void> {
    if (processing) return
    setProcessing(true)
    setServerError(null)
    try {
      const dto = await salesApi.create(request)
      // Success: fresh intent next time, ticket + payment inputs cleared.
      clientRequestIdRef.current = null
      failedAttemptRef.current = false
      pendingRequestRef.current = null
      setPendingUnknown(false)
      setDiscardConfirm(false)
      setDuplicateEarlier(null)
      setSaleActionError(null)
      setCompletedSale(dto)
      setCart(clearCart())
      setPriceTexts({})
      setTenderedText('')
      setShamcashNo('')
      void reloadProducts()
    } catch (error) {
      if (error instanceof ApiRequestError && error.code === 'DUPLICATE_SHAMCASH') {
        // Definitive rejection, but the frozen payload is kept for the
        // deliberate "use anyway" retry (same clientRequestId + ack flag).
        failedAttemptRef.current = true
        setPendingUnknown(false)
        setDiscardConfirm(false)
        const earlier = earlierFromDetails(error.details)
        if (earlier) {
          setDuplicateEarlier(earlier)
        } else {
          setServerError(t.checkout[saleErrorKey(error.code)])
        }
      } else if (isAmbiguousSaleError(error)) {
        // The sale may have posted. Freeze the payload (same key on retry)
        // and lock the ticket until the cashier retries or discards.
        pendingRequestRef.current = request
        setPendingUnknown(true)
      } else if (error instanceof ApiRequestError) {
        // Definitive 4xx: nothing was posted; editable again. The next
        // cart change is a new intent and regenerates the key.
        failedAttemptRef.current = true
        pendingRequestRef.current = null
        setPendingUnknown(false)
        setDiscardConfirm(false)
        setServerError(t.checkout[saleErrorKey(error.code)])
        if (error.code === 'INSUFFICIENT_STOCK' || error.code === 'PRODUCT_NOT_FOUND') {
          void reloadProducts()
        }
        if (error.code === 'NO_OPEN_SHIFT' || error.code === 'RATE_NOT_SET') {
          void refreshShiftAndRates()
        }
      } else {
        // Unreachable: non-API throws are classified as ambiguous above.
        setServerError(t.checkout.errGeneric)
      }
    } finally {
      setProcessing(false)
    }
  }

  async function submitSale(options?: { acknowledgeDuplicateShamcash?: boolean }): Promise<void> {
    if (processing || pendingUnknown) return

    const tenderedMinor =
      paymentMethod === 'cash' && tenderedText.trim() !== '' ? tenderedParsed.minor : null
    if (paymentMethod === 'cash' && tenderedText.trim() !== '' && tenderedMinor === null) {
      setServerError(parseMessageFor(tenderedText))
      return
    }

    if (clientRequestIdRef.current === null) {
      clientRequestIdRef.current = newClientRequestId()
    }

    let request: SaleRequest
    try {
      request = buildSaleRequest({
        cart,
        productsById,
        clientRequestId: clientRequestIdRef.current,
        paymentMethod,
        paymentCurrency: currency,
        rate: effectiveRate,
        tenderedMinor: tenderedMinor ?? undefined,
        shamcashReceiptNo: paymentMethod === 'shamcash' ? shamcashNo : undefined,
        acknowledgeDuplicateShamcash: options?.acknowledgeDuplicateShamcash,
      })
    } catch (error) {
      // A local validation failure is definitive: nothing left the browser.
      failedAttemptRef.current = true
      if (error instanceof CartError) {
        setServerError(t.checkout[saleErrorKey(error.code)])
        if (error.code === 'INSUFFICIENT_STOCK' || error.code === 'PRODUCT_NOT_FOUND') {
          void reloadProducts()
        }
        return
      }
      throw error
    }

    // Freeze the exact payload for this attempt (retry + ack use this).
    pendingRequestRef.current = request
    await runSaleRequest(request)
  }

  /** Retry the frozen payload unchanged (same clientRequestId). */
  function retryFrozenSale(): void {
    const frozen = pendingRequestRef.current
    if (frozen === null || processing) return
    setDiscardConfirm(false)
    void runSaleRequest(frozen)
  }

  /** Two-step discard: first click arms, second click drops pending + key. */
  function discardFrozenSale(): void {
    if (processing) return
    if (!discardConfirm) {
      setDiscardConfirm(true)
      return
    }
    pendingRequestRef.current = null
    setPendingUnknown(false)
    setDiscardConfirm(false)
    clientRequestIdRef.current = null
    failedAttemptRef.current = false
    setServerError(null)
  }

  /** "Use anyway" after the duplicate-ShamCash warning (same frozen intent). */
  function acknowledgeDuplicateAndRetry(): void {
    const frozen = pendingRequestRef.current
    setDuplicateEarlier(null)
    if (frozen === null || processing) return
    void runSaleRequest({ ...frozen, acknowledgeDuplicateShamcash: true })
  }

  async function handleDownloadSalePdf(dto: SaleDto) {
    setPdfBusy(true)
    setSaleActionError(null)
    try {
      const blob = await generateReceiptPdf(saleToReceiptDto(dto), { lang })
      await saveBlob(blob, `receipt-${dto.receiptNo}.pdf`)
    } catch {
      setSaleActionError(t.checkout.errDownload)
    } finally {
      setPdfBusy(false)
    }
  }

  function closeCompletedSale() {
    setCompletedSale(null)
    setSaleActionError(null)
  }

  function cancelDuplicate() {
    // Back to the ticket with every input intact; the pending idempotency
    // key is kept so an unchanged retry stays the same intent.
    setDuplicateEarlier(null)
    pendingRequestRef.current = null
  }

  const filteredOut = products.length > 0 && visibleProducts.length === 0

  return (
    <div className="grid grid-cols-1 gap-5 p-4 lg:grid-cols-[minmax(0,65fr)_minmax(0,35fr)] lg:items-start lg:p-6">
      <section className="min-w-0 space-y-4" aria-label={t.pos.title}>
        <PageHeader
          title={t.pos.title}
          subtitle={formatProductCount(visibleProducts.length, lang)}
          actions={
            <Button variant="secondary" onClick={() => setShowHistory(true)}>
              <Icon name="purchases" className="h-4 w-4" />
              {t.history.title}
            </Button>
          }
        />

        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <button
            type="button"
            onClick={() => setCategoryId('all')}
            aria-pressed={categoryId === 'all'}
            className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
              categoryId === 'all'
                ? 'bg-primary/10 text-primary ring-1 ring-inset ring-primary/20'
                : 'text-slate-600 hover:bg-slate-100 hover:text-ink'
            }`}
          >
            {t.pos.allCategories}
          </button>
          {categories.map((category) => {
            const active = categoryId === category.id
            return (
              <button
                key={category.id}
                type="button"
                onClick={() => setCategoryId(category.id)}
                aria-pressed={active}
                className={`whitespace-nowrap rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  active
                    ? 'bg-primary/10 text-primary ring-1 ring-inset ring-primary/20'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-ink'
                }`}
              >
                {displayName(category, lang, String(category.id))}
              </button>
            )
          })}
        </div>

        {loadError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700"
          >
            <p className="font-medium">{t.pos.errLoad}</p>
            <Button variant="secondary" onClick={() => void loadCatalog()}>
              {t.pos.retry}
            </Button>
          </div>
        ) : null}

        {loading ? (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
            {Array.from({ length: 8 }, (_, index) => (
              <div
                key={index}
                className="h-36 animate-pulse rounded-xl border border-border bg-card"
              />
            ))}
          </div>
        ) : visibleProducts.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card">
            <EmptyState
              icon="pos"
              title={filteredOut ? t.pos.noResults : t.pos.noProducts}
              hint={products.length === 0 ? t.pos.noProductsHint : undefined}
              action={
                filteredOut ? (
                  <Button variant="secondary" onClick={() => setCategoryId('all')}>
                    {t.pos.allCategories}
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
            {visibleProducts.map((product) => {
              const state = stockState(product)
              const name = displayName(product, lang, product.sku)
              const qty = cartQty(cart, product.id)
              const cartLine = cart.lines.find((line) => line.productId === product.id)
              const baseUnit = productBaseUnit(product)
              const addDisabled =
                locked ||
                state === 'outOfStock' ||
                (cartLine !== undefined && qty >= maxQtyInUnit(product, cartLine.unit))
              const dotClass =
                state === 'outOfStock'
                  ? 'bg-rose-500'
                  : state === 'lowStock'
                    ? 'bg-amber-500'
                    : 'bg-emerald-500'
              return (
                <article
                  key={product.id}
                  onClick={() => {
                    if (!addDisabled) handleAddProduct(product)
                  }}
                  className={`group flex cursor-pointer flex-col gap-2.5 rounded-xl border bg-card p-3.5 shadow-card transition-[border-color,box-shadow] duration-150 hover:border-primary/35 hover:shadow-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                    qty > 0 ? 'border-primary/40 ring-1 ring-inset ring-primary/10' : 'border-border'
                  } ${state === 'outOfStock' ? 'bg-canvas' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <h2
                      dir="auto"
                      className="line-clamp-2 text-sm font-semibold leading-snug text-ink"
                    >
                      {name}
                    </h2>
                    {qty > 0 ? (
                      <span
                        title={
                          cartLine
                            ? `${qty} ${t.units[cartLine.unit]}`
                            : String(qty)
                        }
                        className="grid h-6 min-w-6 shrink-0 place-items-center rounded-full bg-primary px-1.5 text-xs font-semibold tabular-nums text-white"
                      >
                        {qty}
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-slate-500">
                    <span className="tabular-nums">{product.sku}</span>
                    {', '}
                    {t.units[product.unit]}
                  </p>
                  <div className="mt-auto flex items-end justify-between gap-2 pt-1">
                    <div className="min-w-0">
                      <p className="text-[11px] text-slate-500">
                        {t.checkout.costRef}{' '}
                        <span className="font-medium tabular-nums text-slate-600">
                          {formatUsdCents(product.costUsdCents ?? 0, lang)}
                        </span>
                        <span className="text-slate-400"> / {t.units[baseUnit]}</span>
                      </p>
                      {product.unit === 'kg' && product.weightGrams != null ? (
                        <p className="text-[11px] text-slate-500">
                          {t.pos.weight}{' '}
                          <span className="tabular-nums text-slate-600">
                            {formatWeightGrams(product.weightGrams, lang)} {t.units.kg}
                          </span>
                        </p>
                      ) : null}
                      <p className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                        <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} aria-hidden="true" />
                        {t.stock[state]} · <span className="tabular-nums">{product.onHand}</span>{' '}
                        {t.units[baseUnit]}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {qty > 0 ? (
                        <>
                          <IconButton
                            aria-label={`${t.ticket.decrement}: ${name}`}
                            onClick={(event) => {
                              event.stopPropagation()
                              setCart((previous) => decrement(previous, product.id))
                            }}
                            disabled={locked}
                            className="h-9 w-9 rounded-lg border border-border bg-card hover:bg-slate-50"
                          >
                            <Icon name="minus" className="h-4 w-4" />
                          </IconButton>
                          <span className="w-5 text-center text-sm font-semibold tabular-nums text-ink">
                            {qty}
                          </span>
                        </>
                      ) : null}
                      <IconButton
                        aria-label={`${t.pos.add}: ${name}`}
                        onClick={(event) => {
                          event.stopPropagation()
                          handleAddProduct(product)
                        }}
                        disabled={addDisabled}
                        className="h-9 w-9 rounded-lg bg-primary text-white hover:bg-indigo-600 hover:text-white disabled:bg-slate-100 disabled:text-slate-400 disabled:hover:bg-slate-100"
                      >
                        <Icon name="plus" className="h-4 w-4" />
                      </IconButton>
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}
      </section>

      <aside
        className="flex flex-col overflow-hidden rounded-xl border border-border bg-card shadow-card lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:self-start lg:overflow-y-auto"
        aria-label={t.ticket.title}
      >
        <header className="space-y-1.5 border-b border-border px-4 py-3.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-ink">{t.ticket.title}</h2>
              <Badge tone="neutral">{formatItemCount(ticketCount, lang)}</Badge>
            </div>
            <div className="flex shrink-0 items-center gap-0.5">
              <IconButton
                aria-label={t.checkout.refreshStatus}
                title={t.checkout.refreshStatus}
                onClick={() => void refreshShiftAndRates()}
                disabled={processing}
                className="h-8 w-8"
              >
                <span aria-hidden="true">↻</span>
              </IconButton>
              <Button
                variant="ghost"
                onClick={handleClearTicket}
                disabled={locked || ticketLines.length === 0}
                className="h-8 px-2 text-xs"
              >
                {t.ticket.clear}
              </Button>
            </div>
          </div>
          {shiftOpen === true && openShiftDate ? (
            <p className="text-xs text-slate-500">
              {t.checkout.shiftStatusOpen},{' '}
              <span className="tabular-nums">{formatBusinessDate(openShiftDate, lang)}</span>
            </p>
          ) : shiftOpen === false ? (
            <p className="text-xs text-amber-700">{t.checkout.openShiftFirst}</p>
          ) : null}
        </header>

        <div className="px-4">
          {ticketLines.length === 0 ? (
            <EmptyState
              icon="pos"
              title={t.ticket.empty}
              hint={t.ticket.emptyHint}
              className="px-0 py-8"
            />
          ) : (
            <ul className="divide-y divide-border">
              {ticketLines.map((line) => {
                const name = displayName(line.product, lang, line.product.sku)
                const issue = priceIssues.get(line.product.id) ?? null
                const unitPrice = line.unitPriceMinor
                const baseUnit = productBaseUnit(line.product)
                const factor = productUnitFactor(line.product, line.unit) ?? 1
                const floorMinor = unitPriceFloorMinor(
                  line.product,
                  line.unit,
                  currency,
                  effectiveRate,
                )
                const lineTotal =
                  unitPrice === null ? null : unitPrice * line.qty
                const maxQty = maxQtyInUnit(line.product, line.unit)
                const unitOptions = productUnitOptions(line.product).filter(
                  (option) =>
                    option.unit === line.unit ||
                    maxQtyInUnit(line.product, option.unit) >= 1,
                )
                return (
                  <li key={line.product.id} className="space-y-2 py-3">
                    <div className="flex items-start justify-between gap-2">
                      <p className="min-w-0 truncate text-sm font-medium text-ink">{name}</p>
                      <span className="shrink-0 text-sm font-semibold tabular-nums text-ink">
                        {lineTotal === null
                          ? '—'
                          : formatMoneyMinor(lineTotal, currency, lang)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        aria-label={`${t.checkout.unit}: ${name}`}
                        value={line.unit}
                        disabled={locked}
                        onChange={(event) =>
                          handleLineUnitChange(
                            line.product,
                            event.target.value as ProductUnit,
                          )
                        }
                        className="h-8 rounded-md border border-border bg-card px-2 text-xs font-medium text-slate-700 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
                      >
                        {unitOptions.map((option) => (
                          <option key={option.unit} value={option.unit}>
                            {t.units[option.unit]}
                          </option>
                        ))}
                      </select>
                      <div className="relative">
                        <input
                          type="text"
                          inputMode="decimal"
                          dir="ltr"
                          autoComplete="off"
                          aria-label={`${t.ticket.unitPrice}: ${name}`}
                          aria-invalid={issue !== null}
                          value={priceTexts[line.product.id] ?? ''}
                          disabled={locked}
                          onChange={(event) =>
                            handleLinePriceChange(line.product.id, event.target.value)
                          }
                          placeholder={formatMoneyInput(0, currency)}
                          className={`h-8 w-28 rounded-md border bg-card ps-2 pe-9 text-end text-sm tabular-nums text-ink placeholder:text-slate-400 focus:outline-none focus:ring-2 disabled:opacity-50 ${
                            issue !== null
                              ? 'border-rose-300 focus:border-rose-400 focus:ring-rose-500/30'
                              : 'border-border focus:border-primary focus:ring-primary/30'
                          }`}
                        />
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute inset-y-0 end-2 flex items-center text-[10px] font-semibold text-slate-400"
                        >
                          {currency}
                        </span>
                      </div>
                      <span className="text-[11px] text-slate-500">
                        {t.checkout.costRef}{' '}
                        <span className="tabular-nums">
                          {floorMinor !== null
                            ? formatMoneyMinor(floorMinor, currency, lang)
                            : formatUsdCents((line.product.costUsdCents ?? 0) * factor, lang)}
                        </span>
                        <span className="text-slate-400"> / {t.units[line.unit]}</span>
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">
                        {t.pos.onHand}:{' '}
                        <span className="tabular-nums text-slate-500">
                          {line.product.onHand} {t.units[baseUnit]}
                        </span>
                        {factor > 1 ? (
                          <span className="text-slate-400">
                            {' '}
                            · 1 {t.units[line.unit]} = {factor} {t.units[baseUnit]}
                          </span>
                        ) : null}
                      </span>
                      <div className="ms-auto flex shrink-0 items-center gap-0.5">
                        <IconButton
                          aria-label={`${t.ticket.decrement}: ${name}`}
                          onClick={() => setCart((previous) => decrement(previous, line.product.id))}
                          disabled={locked}
                          className="h-8 w-8 rounded-lg border border-border bg-card hover:bg-slate-50"
                        >
                          <Icon name="minus" className="h-4 w-4" />
                        </IconButton>
                        <span className="w-5 text-center text-sm font-semibold tabular-nums text-ink">
                          {line.qty}
                        </span>
                        <IconButton
                          aria-label={`${t.ticket.increment}: ${name}`}
                          onClick={() => setCart((previous) => increment(previous, line.product))}
                          disabled={locked || line.qty >= maxQty}
                          className="h-8 w-8 rounded-lg border border-border bg-card hover:bg-slate-50"
                        >
                          <Icon name="plus" className="h-4 w-4" />
                        </IconButton>
                        <IconButton
                          aria-label={`${t.ticket.remove}: ${name}`}
                          onClick={() => {
                            setCart((previous) => removeLine(previous, line.product.id))
                            setPriceTexts((previous) => {
                              const next = { ...previous }
                              delete next[line.product.id]
                              return next
                            })
                          }}
                          disabled={locked}
                          className="h-8 w-8 rounded-lg hover:bg-rose-50 hover:text-rose-600"
                        >
                          <Icon name="trash" className="h-4 w-4" />
                        </IconButton>
                      </div>
                    </div>
                    {issue !== null ? (
                      <p className="text-[11px] font-medium text-rose-600">
                        {issue === 'PRICE_REQUIRED'
                          ? t.checkout.errPriceRequired
                          : t.checkout.errPriceNotAboveCost}
                      </p>
                    ) : null}
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <footer className="space-y-3 border-t border-border bg-card px-4 py-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <SegmentedControl
              label={t.checkout.paymentMethod}
              value={paymentMethod}
              disabled={locked}
              options={[
                { value: 'cash', label: t.checkout.cash },
                { value: 'shamcash', label: t.checkout.shamcash },
              ]}
              onChange={(next) => handleMethodChange(next as PaymentMethod)}
            />
            <SegmentedControl
              label={t.checkout.currency}
              value={currency}
              disabled={locked}
              options={CURRENCIES.map((code) => ({ value: code, label: code }))}
              onChange={(next) => handleCurrencyChange(next as CurrencyCode)}
            />
          </div>

          {showNoRateWarning ? (
            <div className="space-y-1.5 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-inset ring-amber-600/20">
              <p className="text-xs font-medium text-amber-800">
                {t.checkout.noRateToday} <span className="tabular-nums">({currency})</span>
              </p>
              <Button
                variant="secondary"
                onClick={() => void refreshShiftAndRates()}
                disabled={processing}
                className="min-h-8 px-2.5 py-1.5 text-xs"
              >
                {t.checkout.refreshRates}
              </Button>
            </div>
          ) : null}

          <div className="space-y-2 rounded-lg bg-canvas px-3 py-3">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="text-slate-600">
                {t.checkout.subtotal}{' '}
                <span className="text-xs font-medium text-slate-400">({currency})</span>
              </span>
              <span className="font-medium tabular-nums text-ink">
                {formatMoneyMinor(subtotal, currency, lang)}
              </span>
            </div>
            {currency !== 'USD' ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-500">{t.checkout.usdEquivalent}</span>
                <span className="tabular-nums text-slate-500">
                  {subtotalUsd !== null ? formatUsdCents(subtotalUsd, lang) : '—'}
                </span>
              </div>
            ) : null}
          </div>

          {paymentMethod === 'cash' ? (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-sm">
                <label htmlFor="ticket-tendered" className="text-slate-600">
                  {t.checkout.tendered} <span className="tabular-nums">({currency})</span>
                </label>
                <input
                  id="ticket-tendered"
                  inputMode="decimal"
                  autoComplete="off"
                  value={tenderedText}
                  disabled={locked}
                  onChange={(event) => setTenderedText(event.target.value)}
                  placeholder="0"
                  className="w-28 rounded-lg border border-border bg-card px-2 py-1 text-end text-sm tabular-nums text-ink placeholder:text-slate-400 focus:border-primary focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-50"
                />
              </div>
              {tenderedParsed.reason !== null ? (
                <p className="text-end text-xs text-rose-600">
                  {tenderedParsed.reason === 'digits'
                    ? t.checkout.errDecimals
                    : t.checkout.errNumber}
                </p>
              ) : null}
              {changeMinor !== null ? (
                <div className="flex items-center justify-between gap-2 text-sm">
                  <span className="text-slate-600">{t.checkout.change}</span>
                  <span
                    className={`font-medium tabular-nums ${
                      changeMinor < 0 ? 'text-rose-600' : 'text-ink'
                    }`}
                  >
                    {formatMoneyMinor(changeMinor, currency, lang)}
                  </span>
                </div>
              ) : null}
              {changeMinor !== null && changeMinor < 0 ? (
                <p className="text-end text-xs text-rose-600">{t.checkout.errInsufficientTender}</p>
              ) : null}
            </div>
          ) : (
            <div className="space-y-1.5">
              <label htmlFor="ticket-shamcash-no" className="block text-xs font-medium text-slate-600">
                {t.checkout.shamcashNo}
              </label>
              <input
                id="ticket-shamcash-no"
                type="text"
                dir="ltr"
                autoComplete="off"
                value={shamcashNo}
                disabled={locked}
                onChange={(event) => setShamcashNo(event.target.value)}
                placeholder={t.checkout.shamcashNoPlaceholder}
                className={INPUT_CLASS}
              />
              {shamcashNo.trim() === '' ? (
                <p className="text-xs text-slate-500">{t.checkout.errShamcashRequired}</p>
              ) : null}
            </div>
          )}

          <div
            aria-live="polite"
            className="flex items-center justify-between border-t border-border pt-3 text-lg font-semibold text-ink"
          >
            <span>{t.checkout.totalDue}</span>
            <span className={`tabular-nums ${totalDueMinor === null ? 'text-slate-400' : ''}`}>
              {formatMoneyMinor(totalDueMinor ?? 0, currency, lang)}
            </span>
          </div>

          {pendingUnknown ? (
            <div
              role="alert"
              aria-live="assertive"
              className="space-y-2 rounded-lg bg-amber-50 px-3 py-2 ring-1 ring-inset ring-amber-600/20"
            >
              <p className="text-sm font-medium text-amber-900">{t.checkout.errAmbiguous}</p>
              <p className="text-xs text-amber-800">{t.checkout.cartLockedHint}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  onClick={retryFrozenSale}
                  disabled={processing}
                  className="px-3 py-1.5 text-xs"
                >
                  {processing ? t.checkout.processing : t.checkout.retrySameSale}
                </Button>
                <Button
                  variant="secondary"
                  onClick={discardFrozenSale}
                  disabled={processing}
                  className="px-3 py-1.5 text-xs"
                >
                  {discardConfirm ? t.checkout.discardConfirm : t.checkout.discardSale}
                </Button>
              </div>
            </div>
          ) : null}

          {serverError ? (
            <p role="alert" className="text-sm text-rose-600">
              {serverError}
            </p>
          ) : null}

          <Button
            onClick={() => void submitSale()}
            disabled={submitDisabled}
            className="h-11 w-full text-base"
          >
            {processing
              ? t.checkout.processing
              : totalDueMinor !== null
                ? `${t.checkout.pay} ${formatMoneyMinor(totalDueMinor, currency, lang)}`
                : t.checkout.pay}
          </Button>
        </footer>
      </aside>

      {completedSale ? (
        <div
          className="fixed inset-0 z-50 flex animate-fade-in items-center justify-center bg-slate-900/45 p-4 backdrop-blur-[2px]"
          role="dialog"
          aria-modal="true"
          aria-label={t.checkout.saleDone}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) closeCompletedSale()
          }}
        >
          <div className="w-full max-w-sm animate-dialog-in space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop">
            <h3 className="text-base font-semibold text-ink">{t.checkout.saleDone}</h3>
            <dl className="space-y-1.5 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.history.receiptNo}</dt>
                <dd className="font-medium tabular-nums text-ink">{completedSale.receiptNo}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.checkout.totalDue}</dt>
                <dd className="font-medium tabular-nums text-ink">
                  {formatMoneyMinor(
                    completedSale.totalDueMinor,
                    completedSale.paymentCurrency,
                    lang,
                  )}
                </dd>
              </div>
              {completedSale.paymentMethod === 'cash' && completedSale.changeMinor !== null ? (
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-slate-600">{t.checkout.change}</dt>
                  <dd className="font-medium tabular-nums text-ink">
                    {formatMoneyMinor(
                      completedSale.changeMinor,
                      completedSale.paymentCurrency,
                      lang,
                    )}
                  </dd>
                </div>
              ) : null}
            </dl>
            {saleActionError ? (
              <p role="alert" className="text-sm text-rose-600">
                {saleActionError}
              </p>
            ) : null}
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button
                variant="secondary"
                onClick={() => printReceipt(saleToReceiptDto(completedSale), { lang })}
              >
                {t.history.print}
              </Button>
              <Button
                variant="secondary"
                onClick={() => void handleDownloadSalePdf(completedSale)}
                disabled={pdfBusy}
              >
                {t.history.downloadPdf}
              </Button>
              <Button onClick={closeCompletedSale}>{t.shift.done}</Button>
            </div>
          </div>
        </div>
      ) : null}

      {duplicateEarlier ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-label={t.checkout.duplicateTitle}
          onMouseDown={(event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget && !processing) cancelDuplicate()
          }}
        >
          <div className="w-full max-w-sm animate-dialog-in space-y-4 rounded-xl border border-border bg-card p-5 shadow-pop">
            <div>
              <h3 className="text-base font-semibold text-ink">{t.checkout.duplicateTitle}</h3>
              <p className="mt-1 text-sm text-slate-500">{t.checkout.duplicateBody}</p>
            </div>
            <dl className="space-y-1.5 rounded-lg bg-slate-50 px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.checkout.dupReceipt}</dt>
                <dd className="font-medium tabular-nums text-ink">{duplicateEarlier.receiptNo}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.checkout.dupDate}</dt>
                <dd className="font-medium tabular-nums text-ink">
                  {formatBusinessDate(duplicateEarlier.businessDate, lang)}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-slate-600">{t.checkout.dupTotal}</dt>
                <dd className="font-medium tabular-nums text-ink">
                  {formatMoneyMinor(
                    duplicateEarlier.totalDueMinor,
                    duplicateEarlier.paymentCurrency,
                    lang,
                  )}
                </dd>
              </div>
            </dl>
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button variant="secondary" onClick={cancelDuplicate} disabled={processing}>
                {t.history.cancel}
              </Button>
              <Button
                onClick={acknowledgeDuplicateAndRetry}
                disabled={processing}
              >
                {processing ? t.checkout.processing : t.checkout.useAnyway}
              </Button>
            </div>
          </div>
        </div>
      ) : null}

      <SalesHistory
        open={showHistory}
        onClose={() => setShowHistory(false)}
        onRefunded={reloadProducts}
      />
    </div>
  )
}
