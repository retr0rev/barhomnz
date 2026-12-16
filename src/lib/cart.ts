/**
 * POS cart core — pure functions only: no fetch, no React (1.5).
 *
 * Every ticket line stores:
 * - `qty` in the selected selling `unit` (base unit for `kg` products),
 * - `unitPriceMinor`: the manual price per selected unit in the payment
 *   currency's minor units (`null` until the cashier types one).
 *
 * Products' costs stay USD cents per base unit; stock is held in base units.
 * The price floor is converted to the payment currency at the current rate
 * so the cashier prices directly in the currency they are charging, while
 * USD accounting values are computed server-side from the pinned sale rate.
 */
import {
  convertUsdCentsToPaymentMinor,
  netUsdCentsFromPaymentMinor,
} from '../../shared/money'
import type {
  CurrencyCode,
  FxRate,
  PaymentMethod,
  ProductUnit,
  SaleRequest,
} from '../../shared/types'
import type { ProductSummary } from './api'
import { defaultProductUnit, productBaseUnit, productUnitFactor } from './units'

export type { CurrencyCode, FxRate, PaymentMethod, SaleRequest }

/** One ticket line: product, quantity, selected unit and manual price. */
export interface CartLine {
  productId: number
  qty: number
  unit: ProductUnit
  unitPriceMinor: number | null
}

export interface CartState {
  lines: CartLine[]
}

export class CartError extends Error {
  code: string
  details?: unknown

  constructor(code: string, message?: string, details?: unknown) {
    super(message === undefined ? code : `${code}: ${message}`)
    this.name = 'CartError'
    this.code = code
    this.details = details
  }
}

export function emptyCart(): CartState {
  return { lines: [] }
}

export function clearCart(): CartState {
  return emptyCart()
}

function lineIndex(cart: CartState, productId: number): number {
  return cart.lines.findIndex((line) => line.productId === productId)
}

/** Largest quantity (in `unit`) that fits in the product's base stock. */
export function maxQtyInUnit(product: ProductSummary, unit: ProductUnit): number {
  const factor = productUnitFactor(product, unit)
  if (factor === null) return 0
  return Math.max(Math.floor(Math.max(product.onHand, 0) / factor), 0)
}

/**
 * Preferred first unit for a new line: the product's default selling unit
 * when one of it fits in stock, otherwise the base unit so an item with
 * few pieces left can still be added and sold by the piece.
 */
function initialUnitFor(product: ProductSummary): ProductUnit | null {
  const preferred = defaultProductUnit(product)
  if (maxQtyInUnit(product, preferred) >= 1) return preferred
  const base = productBaseUnit(product)
  if (base !== preferred && maxQtyInUnit(product, base) >= 1) return base
  return null
}

/**
 * Validate a manual unit price (payment-currency minor units) against the
 * converted cost floor of one selected unit. A null floor (non-USD without
 * a rate) is handled by the checkout gate before pricing.
 */
export function priceIssue(
  unitPriceMinor: number | null | undefined,
  floorMinor: number | null,
): 'PRICE_REQUIRED' | 'PRICE_NOT_ABOVE_COST' | null {
  if (unitPriceMinor === null || unitPriceMinor === undefined) return 'PRICE_REQUIRED'
  if (!Number.isSafeInteger(unitPriceMinor) || unitPriceMinor <= 0) return 'PRICE_REQUIRED'
  if (floorMinor !== null && unitPriceMinor <= Math.max(floorMinor, 0)) {
    return 'PRICE_NOT_ABOVE_COST'
  }
  return null
}

/** Floor price of one selected unit in payment-currency minor units. */
export function unitPriceFloorMinor(
  product: ProductSummary,
  unit: ProductUnit,
  currency: CurrencyCode,
  rate: FxRate | null,
): number | null {
  const factor = productUnitFactor(product, unit)
  if (factor === null) return null
  if (currency !== 'USD' && rate === null) return null
  return convertUsdCentsToPaymentMinor(
    (product.costUsdCents ?? 0) * factor,
    currency === 'USD' ? null : rate,
    currency,
  )
}

export function addToCart(cart: CartState, product: ProductSummary, qty = 1): CartState {
  if (product.onHand <= 0) return cart
  const addQty = Number.isFinite(qty) ? Math.trunc(qty) : 0
  if (addQty <= 0) return cart

  const index = lineIndex(cart, product.id)
  if (index === -1) {
    const unit = initialUnitFor(product)
    if (unit === null) return cart
    const maxQty = maxQtyInUnit(product, unit)
    const line: CartLine = {
      productId: product.id,
      qty: Math.min(addQty, maxQty),
      unit,
      unitPriceMinor: null,
    }
    return { lines: [...cart.lines, line] }
  }

  const current = cart.lines[index]
  const maxQty = maxQtyInUnit(product, current.unit)
  const nextQty = Math.min(current.qty + addQty, maxQty)
  if (nextQty === current.qty) return cart
  const lines = cart.lines.slice()
  lines[index] = { ...current, qty: nextQty }
  return { lines }
}

export function increment(cart: CartState, product: ProductSummary): CartState {
  return addToCart(cart, product, 1)
}

export function decrement(cart: CartState, productId: number): CartState {
  const index = lineIndex(cart, productId)
  if (index === -1) return cart
  if (cart.lines[index].qty <= 1) {
    return { lines: cart.lines.filter((line) => line.productId !== productId) }
  }
  const lines = cart.lines.slice()
  lines[index] = { ...cart.lines[index], qty: cart.lines[index].qty - 1 }
  return { lines }
}

export function setQty(cart: CartState, product: ProductSummary, qty: number): CartState {
  const index = lineIndex(cart, product.id)
  if (index === -1) {
    const unit = initialUnitFor(product)
    if (unit === null) return cart
    const maxQty = maxQtyInUnit(product, unit)
    const nextQty = Number.isFinite(qty)
      ? Math.min(Math.max(Math.trunc(qty), 0), maxQty)
      : 0
    if (nextQty === 0) return cart
    return {
      lines: [
        ...cart.lines,
        { productId: product.id, qty: nextQty, unit, unitPriceMinor: null },
      ],
    }
  }
  const current = cart.lines[index]
  const maxQty = maxQtyInUnit(product, current.unit)
  const nextQty = Number.isFinite(qty)
    ? Math.min(Math.max(Math.trunc(qty), 0), maxQty)
    : 0
  if (nextQty === 0) {
    return { lines: cart.lines.filter((line) => line.productId !== product.id) }
  }
  if (nextQty === current.qty) return cart
  const lines = cart.lines.slice()
  lines[index] = { ...current, qty: nextQty }
  return { lines }
}

/** Set (or clear with `null`) the manual price in payment-currency minor units. */
export function setLinePrice(
  cart: CartState,
  productId: number,
  unitPriceMinor: number | null,
): CartState {
  const index = lineIndex(cart, productId)
  if (index === -1) return cart
  if (cart.lines[index].unitPriceMinor === unitPriceMinor) return cart
  const lines = cart.lines.slice()
  lines[index] = { ...cart.lines[index], unitPriceMinor }
  return { lines }
}

/**
 * Change a line's selling unit. The entered price is cleared because it was
 * priced per old unit; the quantity number is kept and clamped to stock in
 * the new unit.
 */
export function setLineUnit(
  cart: CartState,
  product: ProductSummary,
  unit: ProductUnit,
): CartState {
  const index = lineIndex(cart, product.id)
  if (index === -1) return cart
  const factor = productUnitFactor(product, unit)
  if (factor === null) return cart
  const current = cart.lines[index]
  if (current.unit === unit) return cart
  const maxQty = maxQtyInUnit(product, unit)
  if (maxQty < 1) return cart
  const lines = cart.lines.slice()
  lines[index] = {
    ...current,
    unit,
    qty: Math.min(current.qty, maxQty),
    unitPriceMinor: null,
  }
  return { lines }
}

export function removeLine(cart: CartState, productId: number): CartState {
  if (lineIndex(cart, productId) === -1) return cart
  return { lines: cart.lines.filter((line) => line.productId !== productId) }
}

/** Entered quantity of the line for a product (in the line's unit). */
export function cartQty(cart: CartState, productId: number): number {
  return cart.lines.find((line) => line.productId === productId)?.qty ?? 0
}

export function cartItemCount(cart: CartState): number {
  return cart.lines.reduce((sum, line) => sum + line.qty, 0)
}

/** Ticket subtotal directly in the payment currency's minor units. */
export function subtotalMinor(cart: CartState): number {
  let total = 0
  for (const line of cart.lines) {
    if (line.unitPriceMinor === null) continue
    total += line.qty * line.unitPriceMinor
  }
  return total
}

/**
 * Reconciled USD subtotal in cents, one conversion per priced line at the
 * pinned rate (the same rule the server uses). Empty/unpriced lines count
 * as 0; `null` means no non-USD rate is available yet.
 */
export function subtotalUsdCents(
  cart: CartState,
  currency: CurrencyCode,
  rate: FxRate | null,
): number | null {
  if (currency !== 'USD' && rate === null) return null
  const effectiveRate = currency === 'USD' ? null : rate
  let total = 0
  for (const line of cart.lines) {
    if (line.unitPriceMinor === null) continue
    const lineTotalMinor = line.qty * line.unitPriceMinor
    total += netUsdCentsFromPaymentMinor(lineTotalMinor, effectiveRate, currency)
  }
  return total
}

/** Input for `buildSaleRequest` (see `SaleRequest` in `shared/types.ts`). */
export interface BuildSaleRequestInput {
  cart: CartState
  productsById: ReadonlyMap<number, ProductSummary>
  clientRequestId: string
  paymentMethod: PaymentMethod
  paymentCurrency: CurrencyCode
  /** Today's pinned rate for non-USD currencies; null for USD. */
  rate: FxRate | null
  tenderedMinor?: number | null
  shamcashReceiptNo?: string | null
  acknowledgeDuplicateShamcash?: boolean
}

/**
 * Validate the ticket and build the exact `SaleRequest` payload for
 * `POST /api/sales`. Throws `CartError` codes: `EMPTY_CART`,
 * `PRODUCT_NOT_FOUND`, `INSUFFICIENT_STOCK`, `INVALID_UNIT`,
 * `PRICE_REQUIRED`, `PRICE_NOT_ABOVE_COST`, `RATE_NOT_SET`,
 * `SHAMCASH_NO_REQUIRED`, `INVALID_TENDERED`.
 */
export function buildSaleRequest(input: BuildSaleRequestInput): SaleRequest {
  const { cart, productsById, paymentCurrency, rate } = input
  if (cart.lines.length === 0) {
    throw new CartError('EMPTY_CART')
  }
  if (paymentCurrency !== 'USD' && rate === null) {
    throw new CartError('RATE_NOT_SET')
  }
  const effectiveRate = paymentCurrency === 'USD' ? null : rate

  const usedBaseQty = new Map<number, number>()
  const lines = cart.lines.map((line) => {
    const product = productsById.get(line.productId)
    if (product === undefined) {
      throw new CartError('PRODUCT_NOT_FOUND', undefined, { productId: line.productId })
    }
    const factor = productUnitFactor(product, line.unit)
    if (factor === null) {
      throw new CartError('INVALID_UNIT', undefined, {
        productId: line.productId,
        unit: line.unit,
      })
    }
    const baseQty = line.qty * factor
    const cumulative = (usedBaseQty.get(line.productId) ?? 0) + baseQty
    if (
      !Number.isSafeInteger(line.qty) ||
      line.qty < 1 ||
      cumulative > product.onHand
    ) {
      throw new CartError('INSUFFICIENT_STOCK', undefined, { productId: line.productId })
    }
    usedBaseQty.set(line.productId, cumulative)

    const floorMinor = unitPriceFloorMinor(
      product,
      line.unit,
      paymentCurrency,
      effectiveRate,
    )
    const issue = priceIssue(line.unitPriceMinor, floorMinor)
    if (issue !== null) {
      throw new CartError(issue, undefined, {
        productId: line.productId,
        unitPriceMinor: line.unitPriceMinor,
        unitCostMinor: floorMinor,
      })
    }
    return {
      productId: line.productId,
      qty: line.qty,
      unit: line.unit,
      unitPriceMinor: line.unitPriceMinor as number,
    }
  })

  const request: SaleRequest = {
    clientRequestId: input.clientRequestId,
    lines,
    paymentMethod: input.paymentMethod,
    paymentCurrency: input.paymentCurrency,
  }

  if (input.paymentMethod === 'shamcash') {
    const shamcashReceiptNo = input.shamcashReceiptNo?.trim() ?? ''
    if (shamcashReceiptNo === '') {
      throw new CartError('SHAMCASH_NO_REQUIRED')
    }
    request.shamcashReceiptNo = shamcashReceiptNo
    if (input.acknowledgeDuplicateShamcash !== undefined) {
      request.acknowledgeDuplicateShamcash = input.acknowledgeDuplicateShamcash
    }
  } else if (input.paymentMethod === 'cash') {
    if (input.tenderedMinor !== undefined && input.tenderedMinor !== null) {
      if (!Number.isInteger(input.tenderedMinor) || input.tenderedMinor < 0) {
        throw new CartError('INVALID_TENDERED')
      }
      request.tenderedMinor = input.tenderedMinor
    }
  }

  return request
}
