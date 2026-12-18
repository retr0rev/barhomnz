/**
 * POS-local helpers (v2) — pure functions only: no fetch, no React.
 *
 * Extends the legacy `src/lib/cart.ts` helpers with default pricing from the
 * product's USD sale price, discount state, held-cart payload parsing, safe
 * totals calculation (a missing non-USD rate must never white-screen the
 * register), duplicate-ShamCash detail narrowing and API error-code mapping.
 */
import type { CurrencyCode, ProductUnit } from '../../shared/types'
import type { ProductSummary } from './api'
import { convertUsdCentsToCurrencyMinor, type RateInput } from './rates'
import { maxQtyInUnit } from './cart'
import {
  calcCartTotals,
  type CartCalcOptions,
  type CartTotals,
  type SaleCalcLineInput,
} from './saleCalc'
import {
  defaultProductUnit,
  productBaseUnit,
  productUnitFactor,
  productUnitOptions,
} from './units'

/* ------------------------------------------------------------------ */
/* Cart line / discount shapes                                         */
/* ------------------------------------------------------------------ */

/** One POS cart line (same shape as `CartLine`, priced in payment minor). */
export interface PosLine {
  productId: number
  qty: number
  unit: ProductUnit
  unitPriceMinor: number | null
}

/** Invoice-level discount in the payment currency. */
export type DiscountState =
  | { kind: 'percent'; percent: number }
  | { kind: 'amount'; minor: number }
  | null

/** Parsed held-cart payload (`v: 1`). Tolerant: bad entries are dropped. */
export interface HeldPayload {
  v: 1
  lines: Array<{
    productId: number
    qty: number
    unit: ProductUnit | null
    unitPriceMinor: number | null
  }>
  customerId: number | null
  discount: DiscountState
  currency: CurrencyCode
  note: string
}

/** `409 DUPLICATE_SHAMCASH` `details.earlier` payload. */
export interface DuplicateEarlier {
  saleId: number
  receiptNo: string
  businessDate: string
  paymentCurrency: CurrencyCode
  totalMinor: number
}

/* ------------------------------------------------------------------ */
/* Rate + default-price helpers                                        */
/* ------------------------------------------------------------------ */

/** Decimal `unitsPerUsd` text from a `RateInput` (null when absent). */
export function rateUnits(rate: RateInput): string | null {
  if (rate === null || rate === undefined) return null
  if (typeof rate === 'string') return rate.trim() || null
  const text = rate.unitsPerUsd
  return typeof text === 'string' && text.trim() ? text : null
}

/**
 * Default selling price of one `unit` in payment-currency minor units:
 * `convertUsdCentsToCurrencyMinor(salePriceUsdCents × unitFactor, currency, rate)`.
 * Returns `null` when the product has no USD sale price (`<= 0`) or the rate
 * needed for a non-USD currency is missing/invalid — the cashier must then
 * type a manual price.
 */
export function defaultUnitPriceMinor(
  product: ProductSummary,
  unit: ProductUnit,
  currency: CurrencyCode,
  rate: RateInput,
): number | null {
  const sale = product.salePriceUsdCents ?? 0
  if (!(sale > 0)) return null
  const factor = productUnitFactor(product, unit)
  if (factor === null) return null
  const usdCents = sale * factor
  if (!Number.isSafeInteger(usdCents)) return null
  try {
    return convertUsdCentsToCurrencyMinor(
      usdCents,
      currency,
      currency === 'USD' ? null : rateUnits(rate),
    )
  } catch {
    return null
  }
}

/**
 * Display price of the product's base unit in the payment currency from
 * `salePriceUsdCents` (null when `salePriceUsdCents <= 0` or rate missing).
 */
export function displayBasePriceMinor(
  product: ProductSummary,
  currency: CurrencyCode,
  rate: RateInput,
): number | null {
  const sale = product.salePriceUsdCents ?? 0
  if (!(sale > 0)) return null
  try {
    return convertUsdCentsToCurrencyMinor(
      sale,
      currency,
      currency === 'USD' ? null : rateUnits(rate),
    )
  } catch {
    return null
  }
}

/**
 * Preferred first selling unit for a new line: the product's default unit
 * when one fits in stock, otherwise the base unit when one base unit fits.
 */
export function initialUnitForProduct(product: ProductSummary): ProductUnit | null {
  const preferred = defaultProductUnit(product)
  if (maxQtyInUnit(product, preferred) >= 1) return preferred
  const base = productBaseUnit(product)
  if (base !== preferred && maxQtyInUnit(product, base) >= 1) return base
  return null
}

/** Unit options that currently have at least one unit of stock (plus current). */
export function unitOptionsForLine(
  product: ProductSummary,
  currentUnit: ProductUnit,
): Array<{ unit: ProductUnit; factor: number }> {
  return productUnitOptions(product).filter(
    (option) => option.unit === currentUnit || maxQtyInUnit(product, option.unit) >= 1,
  )
}

/* ------------------------------------------------------------------ */
/* Discount + totals                                                   */
/* ------------------------------------------------------------------ */

function clampInt(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

/** Applied discount in payment-currency minor units (clamped to gross). */
export function computeDiscountTotalMinor(
  discount: DiscountState,
  grossTotalMinor: number,
): number {
  const gross =
    typeof grossTotalMinor === 'number' && Number.isFinite(grossTotalMinor) && grossTotalMinor > 0
      ? Math.trunc(grossTotalMinor)
      : 0
  if (gross === 0 || discount === null) return 0
  if (discount.kind === 'percent') {
    const percent = Number.isFinite(discount.percent)
      ? clampInt(discount.percent, 0, 100)
      : 0
    return clampInt(Math.round((gross * percent) / 100), 0, gross)
  }
  if (!Number.isFinite(discount.minor)) return 0
  return clampInt(Math.trunc(discount.minor), 0, gross)
}

function emptyTotals(currency: CurrencyCode): CartTotals {
  return {
    lines: [],
    currency,
    taxInclusive: false,
    grossTotalMinor: 0,
    convertedSubtotalMinor: 0,
    discountPaymentMinor: 0,
    totalDueMinor: 0,
    subtotalUsdCents: 0,
    discountUsdCents: 0,
    netUsdCents: 0,
    taxUsdCents: 0,
    taxPaymentMinor: 0,
    itemCount: 0,
    qtyTotal: 0,
    costTotalUsdCents: 0,
  }
}

/**
 * `calcCartTotals` that never throws into render: a non-USD currency with a
 * missing rate cannot convert USD accounting fields, so the payment-currency
 * arithmetic falls back to a USD-neutral pass (payment minor totals stay
 * correct; USD equivalents are hidden by the caller while the rate is absent).
 */
export function calcTotalsSafe(
  lines: SaleCalcLineInput[],
  options: CartCalcOptions,
): CartTotals {
  try {
    return calcCartTotals(lines, options)
  } catch {
    try {
      return calcCartTotals(lines, { ...options, currency: 'USD', rate: null })
    } catch {
      return emptyTotals(options.currency ?? 'USD')
    }
  }
}

/* ------------------------------------------------------------------ */
/* Held cart payload                                                   */
/* ------------------------------------------------------------------ */

const UNIT_VALUES: readonly ProductUnit[] = ['piece', 'dozen', 'set', 'pack', 'kg', 'carton']

function isProductUnitValue(value: unknown): value is ProductUnit {
  return typeof value === 'string' && (UNIT_VALUES as readonly string[]).includes(value)
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function parseDiscountState(value: unknown): DiscountState {
  const row = asRecord(value)
  if (!row) return null
  if (row.kind === 'percent' && typeof row.percent === 'number' && Number.isFinite(row.percent)) {
    const percent = clampInt(row.percent, 0, 100)
    return percent > 0 ? { kind: 'percent', percent } : null
  }
  if (
    row.kind === 'amount' &&
    typeof row.minor === 'number' &&
    Number.isFinite(row.minor) &&
    row.minor > 0
  ) {
    return { kind: 'amount', minor: Math.max(0, Math.trunc(row.minor)) }
  }
  return null
}

/**
 * Tolerant parser for a held-cart payload. Accepts `lines` (v2) or `items`
 * (legacy shape), `currency` or `currencyCode`, and drops malformed rows.
 * Returns `null` only when the JSON itself is unusable or has no line array.
 */
export function parseHeldPayload(
  raw: string,
  fallbackCurrency: CurrencyCode = 'USD',
): HeldPayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  const root = asRecord(parsed)
  if (!root) return null
  const rawLines = Array.isArray(root.lines)
    ? root.lines
    : Array.isArray(root.items)
      ? root.items
      : null
  if (!rawLines) return null

  const lines: HeldPayload['lines'] = []
  const seen = new Set<number>()
  for (const entry of rawLines) {
    const row = asRecord(entry)
    if (!row) continue
    const { productId, qty, unit, unitPriceMinor } = row
    if (typeof productId !== 'number' || !Number.isSafeInteger(productId) || productId <= 0) {
      continue
    }
    if (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0) continue
    if (seen.has(productId)) continue
    seen.add(productId)
    const price =
      typeof unitPriceMinor === 'number' &&
      Number.isSafeInteger(unitPriceMinor) &&
      unitPriceMinor > 0
        ? unitPriceMinor
        : null
    lines.push({
      productId,
      qty: Math.max(1, Math.trunc(qty)),
      unit: isProductUnitValue(unit) ? unit : null,
      unitPriceMinor: price,
    })
  }

  const currencyRaw = root.currency ?? root.currencyCode
  const currency: CurrencyCode =
    currencyRaw === 'USD' || currencyRaw === 'TL' || currencyRaw === 'SYP'
      ? currencyRaw
      : fallbackCurrency
  const customerIdRaw = root.customerId
  const customerId =
    typeof customerIdRaw === 'number' && Number.isSafeInteger(customerIdRaw) && customerIdRaw > 0
      ? customerIdRaw
      : null

  return {
    v: 1,
    lines,
    customerId,
    discount: parseDiscountState(root.discount),
    currency,
    note: typeof root.note === 'string' ? root.note : '',
  }
}

/* ------------------------------------------------------------------ */
/* Error helpers                                                       */
/* ------------------------------------------------------------------ */

/** Narrow `409 DUPLICATE_SHAMCASH` `details.earlier` to the confirm shape. */
export function parseDuplicateEarlier(details: unknown): DuplicateEarlier | null {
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
    totalMinor: earlier.totalDueMinor,
  }
}

/** Keys of the `pos.ts` `errors` block. */
export type SaleErrorStringKey =
  | 'noOpenShift'
  | 'rateNotSet'
  | 'insufficientTender'
  | 'priceRequired'
  | 'priceNotAboveCost'
  | 'duplicateShamcash'
  | 'shamcashNoRequired'
  | 'insufficientPayment'
  | 'nonCashExceedsTotal'
  | 'invalidPayment'
  | 'customerRequired'
  | 'zeroTotalShamcash'
  | 'insufficientStock'
  | 'productNotFound'
  | 'invalidUnit'
  | 'validationError'
  | 'zeroTotal'
  | 'network'
  | 'generic'

const SALE_ERROR_KEYS: Readonly<Record<string, SaleErrorStringKey>> = {
  NO_OPEN_SHIFT: 'noOpenShift',
  RATE_NOT_SET: 'rateNotSet',
  RATE_INVALID: 'rateNotSet',
  INSUFFICIENT_TENDER: 'insufficientTender',
  PRICE_REQUIRED: 'priceRequired',
  PRICE_NOT_ABOVE_COST: 'priceNotAboveCost',
  DUPLICATE_SHAMCASH: 'duplicateShamcash',
  SHAMCASH_NO_REQUIRED: 'shamcashNoRequired',
  INSUFFICIENT_PAYMENT: 'insufficientPayment',
  NON_CASH_EXCEEDS_TOTAL: 'nonCashExceedsTotal',
  INVALID_PAYMENT: 'invalidPayment',
  CUSTOMER_REQUIRED: 'customerRequired',
  ZERO_TOTAL_SHAMCASH: 'zeroTotalShamcash',
  INSUFFICIENT_STOCK: 'insufficientStock',
  PRODUCT_NOT_FOUND: 'productNotFound',
  INVALID_UNIT: 'invalidUnit',
  VALIDATION_ERROR: 'validationError',
  INVALID_QTY: 'validationError',
  INVALID_LINE: 'validationError',
  INVALID_TENDERED: 'validationError',
  NETWORK_ERROR: 'network',
}

/** Map a server/client error code to a `pos.ts` `errors` key. */
export function saleErrorStringKey(code: string): SaleErrorStringKey {
  return SALE_ERROR_KEYS[code] ?? 'generic'
}

/** Best-effort human text for an unknown thrown value. */
export function apiErrorText(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string' && error) return error
  return fallback
}
