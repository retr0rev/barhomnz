/**
 * POS-local helpers (v2) — pure functions only: no fetch, no React.
 *
 * Extends the legacy `src/lib/cart.ts` helpers with default pricing from the
 * product's USD sale price, discount state, held-cart payload parsing, safe
 * totals calculation (a missing non-USD rate must never white-screen the
 * register), duplicate-ShamCash detail narrowing and API error-code mapping.
 */
import type { CurrencyCode, ProductUnit } from '../../shared/types'
import type { HeldCartInput, ProductSummary } from './api'
import { convertUsdCentsToCurrencyMinor, roundToStep, type RateInput } from './rates'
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

/**
 * Convert a directly entered line total into the integer unit price stored by
 * the sales contract. Returns `null` rather than silently rounding when the
 * total cannot be divided exactly by the quantity.
 */
export function unitPriceFromTotalMinor(totalMinor: number, qty: number): number | null {
  if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) return null
  if (!Number.isSafeInteger(qty) || qty <= 0) return null
  if (totalMinor % qty !== 0) return null
  const unitPrice = totalMinor / qty
  return Number.isSafeInteger(unitPrice) && unitPrice > 0 ? unitPrice : null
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

/** Build the versioned JSON payload stored with a held cart. */
export function buildHeldPayload(input: Omit<HeldPayload, 'v'>): HeldPayload {
  return { v: 1, ...input }
}

/** Build both the persisted snapshot and the server record for a held cart. */
export function buildHeldCartRequest(input: {
  label: string
  lines: HeldPayload['lines']
  customerId: number | null
  discount: DiscountState
  currency: CurrencyCode
  note: string
  totalMinor: number
}): HeldCartInput {
  const payload = buildHeldPayload({
    lines: input.lines,
    customerId: input.customerId,
    discount: input.discount,
    currency: input.currency,
    note: input.note,
  })
  return {
    label: input.label.trim(),
    customerId: payload.customerId,
    payload: JSON.stringify(payload),
    totalMinor: input.totalMinor,
    currency: input.currency,
    itemCount: input.lines.length,
  }
}

/**
 * Customer to restore with a held cart. New payloads carry `customerId`;
 * older payloads omitted it, so prefer the server's held-cart DTO fallback
 * when only that copy was recorded.
 */
export function heldCartCustomerId(
  payload: HeldPayload | null,
  savedCustomerId?: number | null,
): number | null {
  const candidate = payload?.customerId ?? savedCustomerId ?? null
  return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0
    ? candidate
    : null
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

/** POS price list mode (Feature 6): retail or wholesale defaults. */
export type PricingMode = 'retail' | 'wholesale'

/** Today's SYP rate input used for price resolution/display. */
export interface PricingRates {
  SYP?: RateInput
}

/** Inputs controlling how default/display prices are resolved. */
export interface PricingOptions {
  mode?: PricingMode
  rates?: PricingRates | null
  roundingStepSyp?: number
}

/** Resolved base-unit prices in minor units of each active currency. */
export interface ResolvedBasePrices {
  usdMinor: number | null
  sypMinor: number | null
}

function positiveMinor(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Mode-specific base USD cents for one base unit (`null` when unset). */
function baseUsdMinor(product: ProductSummary, mode: PricingMode): number | null {
  const sale = positiveMinor(product.salePriceUsdCents)
  if (mode === 'wholesale') {
    return positiveMinor(product.wholesalePriceUsdCents) ?? sale
  }
  return sale
}

function resolvePriceForFactor(
  product: ProductSummary,
  factor: number,
  currency: CurrencyCode,
  options: PricingOptions,
): number | null {
  const mode: PricingMode = options.mode === 'wholesale' ? 'wholesale' : 'retail'
  const usd = baseUsdMinor(product, mode)

  if (currency === 'USD') {
    if (usd === null) return null
    const scaled = usd * factor
    return Number.isSafeInteger(scaled) ? scaled : null
  }
  // Active pricing supports SYP only; legacy TL fixed prices are ignored
  // and TL is not offered for new pricing.
  if (currency !== 'SYP') return null

  // Fixed per-currency retail price wins over USD conversion in retail mode.
  if (mode === 'retail') {
    const fixed = positiveMinor(product.salePriceSypMinor)
    if (fixed !== null) {
      const scaled = fixed * factor
      return Number.isSafeInteger(scaled) ? scaled : null
    }
  }

  if (usd === null) return null
  const scaledUsd = usd * factor
  if (!Number.isSafeInteger(scaledUsd)) return null
  const rate = options.rates?.SYP
  const units = rateUnits(rate ?? null)
  if (!units) return null
  try {
    const converted = convertUsdCentsToCurrencyMinor(scaledUsd, currency, units)
    const step = options.roundingStepSyp ?? 0
    return roundToStep(converted, step)
  } catch {
    return null
  }
}

/**
 * Default selling price of one `unit` in the chosen currency under the
 * active pricing mode: retail fixed SYP price when set (× unit factor),
 * otherwise the mode's USD price converted at today's SYP rate and rounded to
 * the configured rounding step. Legacy fixed TL prices are ignored; TL is
 * not offered for new pricing. Returns `null` when no price can be
 * resolved — the cashier must then type a manual price.
 */
export function resolveUnitPriceMinor(
  product: ProductSummary,
  unit: ProductUnit,
  currency: CurrencyCode,
  options: PricingOptions = {},
): number | null {
  const factor = productUnitFactor(product, unit)
  if (factor === null) return null
  return resolvePriceForFactor(product, factor, currency, options)
}

/**
 * Resolved base-unit prices for active currencies: `usdMinor` is the
 * mode's base USD price; SYP uses the retail fixed price when present and
 * otherwise converts + rounds the USD base.
 */
export function resolveBasePrices(
  product: ProductSummary,
  options: PricingOptions = {},
): ResolvedBasePrices {
  const factor = productUnitFactor(product, productBaseUnit(product)) ?? 1
  return {
    usdMinor: resolvePriceForFactor(product, factor, 'USD', options),
    sypMinor: resolvePriceForFactor(product, factor, 'SYP', options),
  }
}

/**
 * Default selling price of one `unit` in payment-currency minor units
 * (legacy signature kept for callers that pass only the chosen rate).
 */
export function defaultUnitPriceMinor(
  product: ProductSummary,
  unit: ProductUnit,
  currency: CurrencyCode,
  rate: RateInput,
  options: { mode?: PricingMode; roundingStepMinor?: number } = {},
): number | null {
  const roundingStep = options.roundingStepMinor ?? 0
  return resolveUnitPriceMinor(product, unit, currency, {
    mode: options.mode ?? 'retail',
    rates: currency === 'SYP' ? { SYP: rate } : null,
    roundingStepSyp: currency === 'SYP' ? roundingStep : 0,
  })
}

/**
 * Display price of the product's base unit in the chosen currency (legacy
 * signature; resolves fixed retail prices / converted + rounded USD prices).
 */
export function displayBasePriceMinor(
  product: ProductSummary,
  currency: CurrencyCode,
  rate: RateInput,
  options: { mode?: PricingMode; roundingStepMinor?: number } = {},
): number | null {
  const roundingStep = options.roundingStepMinor ?? 0
  const prices = resolveBasePrices(product, {
    mode: options.mode ?? 'retail',
    rates: currency === 'SYP' ? { SYP: rate } : null,
    roundingStepSyp: currency === 'SYP' ? roundingStep : 0,
  })
  return currency === 'USD' ? prices.usdMinor : currency === 'SYP' ? prices.sypMinor : null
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
  const activeFallback: CurrencyCode = fallbackCurrency === 'SYP' ? 'SYP' : 'USD'
  const currency: CurrencyCode =
    currencyRaw === 'USD' || currencyRaw === 'SYP' ? currencyRaw : activeFallback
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
  | 'customerNotFound'
  | 'creditLimitExceeded'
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
  CUSTOMER_NOT_FOUND: 'customerNotFound',
  CREDIT_LIMIT_EXCEEDED: 'creditLimitExceeded',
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
