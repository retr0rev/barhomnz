/**
 * POS cart core (Task 10a) — pure functions only: no fetch, no React.
 *
 * The cart is `{ lines: CartLine[] }`; array order is insertion order
 * (first add wins the slot, later updates keep the position), which is
 * also the order lines are sent in a `SaleRequest`. Every update is
 * immutable: inputs are never mutated and changed carts/lines are new
 * objects (unchanged carts are returned as-is).
 *
 * Quantities are clamped to the product's current `onHand` here for a
 * sane ticket UX, but the server stays authoritative at checkout —
 * `buildSaleRequest` therefore re-validates every line and throws
 * instead of clamping.
 */
import { convertUsdCentsToPaymentMinor } from '../../shared/money'
import type {
  CurrencyCode,
  FxRate,
  PaymentMethod,
  SaleRequest,
} from '../../shared/types'
import type { ProductSummary } from './api'

export type { CurrencyCode, FxRate, PaymentMethod, SaleRequest }

/** One ticket line: a product and how many units are on the ticket. */
export interface CartLine {
  productId: number
  qty: number
}

/**
 * Ticket state. `lines` order is insertion order (see module header);
 * a product appears at most once via the helpers in this module.
 */
export interface CartState {
  lines: CartLine[]
}

/**
 * Cart failure with a stable machine-readable `code` (UI maps codes to
 * localized messages). `message` defaults to the code; `details`
 * carries structured context (e.g. `{ productId }` for stock errors).
 */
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

/** Alias for `emptyCart()` — clearing a ticket is starting empty. */
export function clearCart(): CartState {
  return emptyCart()
}

function lineIndex(cart: CartState, productId: number): number {
  return cart.lines.findIndex((line) => line.productId === productId)
}

/** Truncate to an integer and clamp into `[0, product.onHand]`. */
function clampToOnHand(qty: number, product: ProductSummary): number {
  if (!Number.isFinite(qty)) return 0
  const cap = Math.max(product.onHand, 0)
  return Math.min(Math.max(Math.trunc(qty), 0), cap)
}

/**
 * Add `qty` units of `product` (default 1), clamping the resulting
 * quantity to `product.onHand`. A product with `onHand` 0 (or a
 * non-positive `qty`) leaves the cart unchanged.
 */
export function addToCart(cart: CartState, product: ProductSummary, qty = 1): CartState {
  if (product.onHand <= 0) return cart
  const addQty = Number.isFinite(qty) ? Math.trunc(qty) : 0
  if (addQty <= 0) return cart

  const index = lineIndex(cart, product.id)
  if (index === -1) {
    const line: CartLine = {
      productId: product.id,
      qty: Math.min(addQty, Math.max(product.onHand, 0)),
    }
    return { lines: [...cart.lines, line] }
  }

  const currentQty = cart.lines[index].qty
  const nextQty = Math.min(currentQty + addQty, Math.max(product.onHand, 0))
  if (nextQty === currentQty) return cart
  const lines = cart.lines.slice()
  lines[index] = { productId: product.id, qty: nextQty }
  return { lines }
}

/** Add one unit of `product`, clamped to `onHand` (creates the line if absent). */
export function increment(cart: CartState, product: ProductSummary): CartState {
  return addToCart(cart, product, 1)
}

/** Remove one unit; a line at quantity 1 is removed entirely. */
export function decrement(cart: CartState, productId: number): CartState {
  const index = lineIndex(cart, productId)
  if (index === -1) return cart
  if (cart.lines[index].qty <= 1) {
    return { lines: cart.lines.filter((line) => line.productId !== productId) }
  }
  const lines = cart.lines.slice()
  lines[index] = { productId, qty: cart.lines[index].qty - 1 }
  return { lines }
}

/**
 * Set a line's quantity, clamped to `[0, product.onHand]`; 0 removes
 * the line. Setting a product not on the ticket appends it (when the
 * clamped quantity is above 0); existing lines keep their position.
 */
export function setQty(cart: CartState, product: ProductSummary, qty: number): CartState {
  const nextQty = clampToOnHand(qty, product)
  const index = lineIndex(cart, product.id)
  if (index === -1) {
    if (nextQty === 0) return cart
    return { lines: [...cart.lines, { productId: product.id, qty: nextQty }] }
  }
  if (nextQty === 0) {
    return { lines: cart.lines.filter((line) => line.productId !== product.id) }
  }
  if (nextQty === cart.lines[index].qty) return cart
  const lines = cart.lines.slice()
  lines[index] = { productId: product.id, qty: nextQty }
  return { lines }
}

/** Remove a product's line entirely (no-op when absent). */
export function removeLine(cart: CartState, productId: number): CartState {
  if (lineIndex(cart, productId) === -1) return cart
  return { lines: cart.lines.filter((line) => line.productId !== productId) }
}

/** Quantity on the ticket for one product (0 when absent). */
export function cartQty(cart: CartState, productId: number): number {
  return cart.lines.find((line) => line.productId === productId)?.qty ?? 0
}

/** Total units on the ticket (`Σ qty` over lines). */
export function cartItemCount(cart: CartState): number {
  return cart.lines.reduce((sum, line) => sum + line.qty, 0)
}

/**
 * Ticket subtotal in integer USD cents (`Σ qty × priceUsdCents`).
 * Throws `CartError('PRODUCT_NOT_FOUND')` when a line's product is
 * missing from `productsById` — never price a line we cannot see.
 */
export function subtotalUsdCents(
  cart: CartState,
  productsById: ReadonlyMap<number, ProductSummary>,
): number {
  let total = 0
  for (const line of cart.lines) {
    const product = productsById.get(line.productId)
    if (product === undefined) {
      throw new CartError('PRODUCT_NOT_FOUND', undefined, { productId: line.productId })
    }
    total += line.qty * product.priceUsdCents
  }
  return total
}

/** Input for `previewTotals` — discount is entered in payment minor units. */
export interface PreviewTotalsInput {
  subtotalUsdCents: number
  discountPaymentMinor: number
  /** FX rate for non-USD currencies; must be `null` for USD. */
  rate: FxRate | null
  currency: CurrencyCode
}

export interface PreviewTotals {
  convertedSubtotalMinor: number
  totalDueMinor: number
}

/**
 * Client-side preview of the ticket totals in the payment currency
 * (preview only — the server recalculates authoritatively at checkout).
 * The USD subtotal is converted once via `shared/money`; the discount
 * (already in payment minor units) is subtracted from the converted
 * subtotal. Throws `INVALID_DISCOUNT` for a negative/non-integer
 * discount and `DISCOUNT_EXCEEDS_SUBTOTAL` when the discount exceeds
 * the converted subtotal.
 */
export function previewTotals(input: PreviewTotalsInput): PreviewTotals {
  const { subtotalUsdCents: subtotal, discountPaymentMinor, rate, currency } = input
  if (!Number.isInteger(discountPaymentMinor) || discountPaymentMinor < 0) {
    throw new CartError('INVALID_DISCOUNT')
  }
  const convertedSubtotalMinor = convertUsdCentsToPaymentMinor(subtotal, rate, currency)
  if (discountPaymentMinor > convertedSubtotalMinor) {
    throw new CartError('DISCOUNT_EXCEEDS_SUBTOTAL')
  }
  return {
    convertedSubtotalMinor,
    totalDueMinor: convertedSubtotalMinor - discountPaymentMinor,
  }
}

/** Input for `buildSaleRequest` (see `SaleRequest` in `shared/types.ts`). */
export interface BuildSaleRequestInput {
  cart: CartState
  productsById: ReadonlyMap<number, ProductSummary>
  clientRequestId: string
  /** Ticket discount in integer minor units of `paymentCurrency`. */
  discountPaymentMinor: number
  paymentMethod: PaymentMethod
  paymentCurrency: CurrencyCode
  /** Cash only: amount tendered, in payment-currency minor units. */
  tenderedMinor?: number | null
  /** ShamCash only: receipt number (trimmed here; leading zeros preserved). */
  shamcashReceiptNo?: string | null
  /** Retry acknowledgement after a duplicate-ShamCash warning. */
  acknowledgeDuplicateShamcash?: boolean
}

/**
 * Validate the ticket and build the exact `SaleRequest` payload for
 * `POST /api/sales`. Undefined optionals are omitted from the result
 * (never sent as `null`): cash carries `tenderedMinor` only when
 * provided, ShamCash carries the trimmed `shamcashReceiptNo` (required,
 * throws `SHAMCASH_NO_REQUIRED` when blank) and the duplicate
 * acknowledgement only when provided.
 *
 * Throws `CartError` with codes: `EMPTY_CART`, `PRODUCT_NOT_FOUND`,
 * `INSUFFICIENT_STOCK` (details `{ productId }`) for any line whose
 * quantity is not an integer in `[1, onHand]`, `INVALID_DISCOUNT` for
 * a negative/non-integer discount, `SHAMCASH_NO_REQUIRED`, and
 * `INVALID_TENDERED` for a negative/non-integer cash tender.
 */
export function buildSaleRequest(input: BuildSaleRequestInput): SaleRequest {
  const { cart, productsById } = input
  if (cart.lines.length === 0) {
    throw new CartError('EMPTY_CART')
  }
  for (const line of cart.lines) {
    const product = productsById.get(line.productId)
    if (product === undefined) {
      throw new CartError('PRODUCT_NOT_FOUND', undefined, { productId: line.productId })
    }
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > product.onHand) {
      throw new CartError('INSUFFICIENT_STOCK', undefined, { productId: line.productId })
    }
  }

  const discountPaymentMinor = input.discountPaymentMinor ?? 0
  if (!Number.isInteger(discountPaymentMinor) || discountPaymentMinor < 0) {
    throw new CartError('INVALID_DISCOUNT')
  }

  const request: SaleRequest = {
    clientRequestId: input.clientRequestId,
    lines: cart.lines.map((line) => ({ productId: line.productId, qty: line.qty })),
    discountPaymentMinor,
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
