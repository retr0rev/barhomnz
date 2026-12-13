import { describe, expect, it } from 'vitest'
import type { FxRate, SaleRequest } from '../../shared/types'
import type { ProductSummary } from '../../src/lib/api'
import {
  addToCart,
  buildSaleRequest,
  CartError,
  cartItemCount,
  cartQty,
  clearCart,
  decrement,
  emptyCart,
  increment,
  priceIssue,
  previewTotals,
  removeLine,
  setLinePrice,
  setQty,
  subtotalUsdCents,
  type CartState,
} from '../../src/lib/cart'

const product = (overrides: Partial<ProductSummary> & Pick<ProductSummary, 'id'>): ProductSummary => ({
  sku: `SKU-${overrides.id}`,
  nameEn: `Product ${overrides.id}`,
  nameAr: `منتج ${overrides.id}`,
  costUsdCents: 1000,
  onHand: 10,
  reorderPoint: 1,
  unit: 'piece',
  categoryId: null,
  binLabel: null,
  ...overrides,
})

const byId = (...products: ProductSummary[]): ReadonlyMap<number, ProductSummary> =>
  new Map(products.map((p) => [p.id, p]))

/** Run `fn`, assert it throws a CartError, and return it for code checks. */
function thrownCartError(fn: () => unknown): CartError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(CartError)
    return error as CartError
  }
  throw new Error('expected the function to throw a CartError')
}

const tlRate = (unitsPerUsd: string): FxRate => ({
  id: 1,
  currency: 'TL',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
})

/** A cart with manually entered USD prices. */
const pricedCart = (lines: Array<{ id: number; qty: number; price: number }>): CartState => ({
  lines: lines.map((line) => ({
    productId: line.id,
    qty: line.qty,
    unitPriceUsdCents: line.price,
  })),
})

describe('addToCart / increment', () => {
  it('clamps the resulting quantity to onHand (onHand=2, add×3 → qty 2)', () => {
    const scarce = product({ id: 1, onHand: 2 })
    let cart = emptyCart()
    cart = addToCart(cart, scarce)
    cart = addToCart(cart, scarce)
    cart = addToCart(cart, scarce)
    expect(cart.lines).toEqual([{ productId: 1, qty: 2, unitPriceUsdCents: null }])
    expect(cartQty(cart, 1)).toBe(2)
  })

  it('clamps increment the same way', () => {
    const scarce = product({ id: 1, onHand: 2 })
    let cart = increment(emptyCart(), scarce)
    cart = increment(cart, scarce)
    cart = increment(cart, scarce)
    expect(cartQty(cart, 1)).toBe(2)
  })

  it('adds no line for a product with onHand=0 and returns the cart unchanged', () => {
    const empty = product({ id: 1, onHand: 0 })
    const cart = emptyCart()
    const result = addToCart(cart, empty)
    expect(result.lines).toEqual([])
    expect(result).toBe(cart)
    expect(increment(cart, empty)).toBe(cart)
  })

  it('appends a multi-unit add clamped to stock, preserving insertion order', () => {
    const a = product({ id: 1, onHand: 3 })
    const b = product({ id: 2, onHand: 10 })
    let cart = emptyCart()
    cart = addToCart(cart, b)
    cart = addToCart(cart, a, 99)
    expect(cart.lines).toEqual([
      { productId: 2, qty: 1, unitPriceUsdCents: null },
      { productId: 1, qty: 3, unitPriceUsdCents: null },
    ])
  })

  it('keeps a manually entered price when adding more units', () => {
    const p = product({ id: 1, onHand: 10 })
    let cart = addToCart(emptyCart(), p)
    cart = setLinePrice(cart, 1, 2500)
    cart = addToCart(cart, p, 2)
    expect(cart.lines).toEqual([{ productId: 1, qty: 3, unitPriceUsdCents: 2500 }])
  })

  it('never mutates the input cart or its lines', () => {
    const p = product({ id: 1, onHand: 10 })
    const cart: CartState = { lines: [{ productId: 1, qty: 1, unitPriceUsdCents: 1500 }] }
    const lineRef = cart.lines[0]
    const next = addToCart(cart, p)
    expect(next).not.toBe(cart)
    expect(next.lines).not.toBe(cart.lines)
    expect(next.lines[0]).not.toBe(lineRef)
    expect(cart.lines).toEqual([{ productId: 1, qty: 1, unitPriceUsdCents: 1500 }])
  })
})

describe('decrement / setQty / removeLine / clearCart', () => {
  it('decrements by one and removes the line at quantity 1', () => {
    const p = product({ id: 1 })
    let cart = addToCart(emptyCart(), p, 2)
    cart = decrement(cart, 1)
    expect(cart.lines).toEqual([{ productId: 1, qty: 1, unitPriceUsdCents: null }])
    cart = decrement(cart, 1)
    expect(cart.lines).toEqual([])
  })

  it('decrementing an absent product leaves the cart unchanged', () => {
    const cart = emptyCart()
    expect(decrement(cart, 99)).toBe(cart)
  })

  it('setQty clamps to onHand and removes the line at 0', () => {
    const p = product({ id: 1, onHand: 4 })
    let cart = addToCart(emptyCart(), p, 1)
    cart = setQty(cart, p, 99)
    expect(cartQty(cart, 1)).toBe(4)
    cart = setQty(cart, p, 0)
    expect(cart.lines).toEqual([])
  })

  it('setQty creates an unpriced line for a product not yet on the ticket', () => {
    const p = product({ id: 7, onHand: 5 })
    const cart = setQty(emptyCart(), p, 3)
    expect(cart.lines).toEqual([{ productId: 7, qty: 3, unitPriceUsdCents: null }])
  })

  it('removeLine drops only the named line; clearCart is an empty cart', () => {
    let cart = addToCart(emptyCart(), product({ id: 1 }))
    cart = addToCart(cart, product({ id: 2 }))
    cart = removeLine(cart, 1)
    expect(cart.lines).toEqual([{ productId: 2, qty: 1, unitPriceUsdCents: null }])
    expect(removeLine(cart, 99)).toBe(cart)
    expect(clearCart()).toEqual({ lines: [] })
    expect(clearCart()).toEqual(emptyCart())
  })
})

describe('setLinePrice / priceIssue', () => {
  it('sets and clears the manual price, returning the same cart when unchanged', () => {
    let cart = addToCart(emptyCart(), product({ id: 1 }))
    cart = setLinePrice(cart, 1, 1500)
    expect(cart.lines[0].unitPriceUsdCents).toBe(1500)
    expect(setLinePrice(cart, 1, 1500)).toBe(cart)
    cart = setLinePrice(cart, 1, null)
    expect(cart.lines[0].unitPriceUsdCents).toBeNull()
    expect(setLinePrice(cart, 99, 100)).toBe(cart)
  })

  it('requires a positive integer price', () => {
    expect(priceIssue(null, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(0, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(1.5, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(500, 500)).toBe('PRICE_NOT_ABOVE_COST')
    expect(priceIssue(499, 500)).toBe('PRICE_NOT_ABOVE_COST')
    expect(priceIssue(501, 500)).toBeNull()
    expect(priceIssue(100, 0)).toBeNull()
  })
})

describe('cartQty / cartItemCount', () => {
  it('reads per-product quantity and total units', () => {
    let cart = addToCart(emptyCart(), product({ id: 1 }), 2)
    cart = addToCart(cart, product({ id: 2 }), 3)
    expect(cartQty(cart, 1)).toBe(2)
    expect(cartQty(cart, 99)).toBe(0)
    expect(cartItemCount(cart)).toBe(5)
    expect(cartItemCount(emptyCart())).toBe(0)
  })
})

describe('subtotalUsdCents', () => {
  it('sums qty × manual price in integer cents (2×1500 + 1×499 = 3499)', () => {
    const cart = pricedCart([
      { id: 1, qty: 2, price: 1500 },
      { id: 2, qty: 1, price: 499 },
    ])
    expect(subtotalUsdCents(cart)).toBe(3499)
    expect(subtotalUsdCents(emptyCart())).toBe(0)
  })

  it('counts unpriced lines as zero until the cashier types a price', () => {
    const cart = pricedCart([{ id: 1, qty: 2, price: 1500 }])
    cart.lines.push({ productId: 2, qty: 3, unitPriceUsdCents: null })
    expect(subtotalUsdCents(cart)).toBe(3000)
  })
})

describe('previewTotals', () => {
  it('matches the TL vector: 6000c at 38.50 → 231000 converted and due', () => {
    const totals = previewTotals({
      subtotalUsdCents: 6000,
      rate: tlRate('38.50'),
      currency: 'TL',
    })
    expect(totals).toEqual({ convertedSubtotalMinor: 231000, totalDueMinor: 231000 })
  })

  it('is the identity for USD with a null rate', () => {
    expect(
      previewTotals({
        subtotalUsdCents: 3499,
        rate: null,
        currency: 'USD',
      }),
    ).toEqual({ convertedSubtotalMinor: 3499, totalDueMinor: 3499 })
  })
})

describe('buildSaleRequest', () => {
  const mug = product({ id: 1, costUsdCents: 900, onHand: 10 })
  const towel = product({ id: 2, costUsdCents: 300, onHand: 5 })
  const productsById = byId(mug, towel)

  const stockedCart = (): CartState =>
    pricedCart([
      { id: 1, qty: 2, price: 1500 },
      { id: 2, qty: 1, price: 499 },
    ])

  it('builds the exact SaleRequest shape for a cash sale (deepEqual)', () => {
    const request = buildSaleRequest({
      cart: stockedCart(),
      productsById,
      clientRequestId: 'req-cash-1',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      tenderedMinor: 10000,
    })
    const expected: SaleRequest = {
      clientRequestId: 'req-cash-1',
      lines: [
        { productId: 1, qty: 2, unitPriceUsdCents: 1500 },
        { productId: 2, qty: 1, unitPriceUsdCents: 499 },
      ],
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      tenderedMinor: 10000,
    }
    expect(request).toEqual(expected)
    // Undefined optionals are omitted, never sent as null/undefined keys.
    expect('shamcashReceiptNo' in request).toBe(false)
    expect('acknowledgeDuplicateShamcash' in request).toBe(false)
    expect(Object.keys(request).sort()).toEqual(Object.keys(expected).sort())
  })

  it('omits tenderedMinor entirely for a cash sale without a tender', () => {
    const request = buildSaleRequest({
      cart: stockedCart(),
      productsById,
      clientRequestId: 'req-cash-2',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
    })
    expect('tenderedMinor' in request).toBe(false)
  })

  it('trims the ShamCash receipt number, preserving leading zeros', () => {
    const request = buildSaleRequest({
      cart: stockedCart(),
      productsById,
      clientRequestId: 'req-sham-1',
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      shamcashReceiptNo: ' 00123 ',
    })
    const expected: SaleRequest = {
      clientRequestId: 'req-sham-1',
      lines: [
        { productId: 1, qty: 2, unitPriceUsdCents: 1500 },
        { productId: 2, qty: 1, unitPriceUsdCents: 499 },
      ],
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      shamcashReceiptNo: '00123',
    }
    expect(request).toEqual(expected)
    expect(request.shamcashReceiptNo).toBe('00123')
    expect('tenderedMinor' in request).toBe(false)
  })

  it('passes the duplicate acknowledgement through only when provided', () => {
    const base = {
      cart: stockedCart(),
      productsById,
      clientRequestId: 'req-sham-2',
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      shamcashReceiptNo: '00123',
    } as const
    expect('acknowledgeDuplicateShamcash' in buildSaleRequest(base)).toBe(false)
    const retried = buildSaleRequest({ ...base, acknowledgeDuplicateShamcash: true })
    expect(retried.acknowledgeDuplicateShamcash).toBe(true)
  })

  it('throws SHAMCASH_NO_REQUIRED when the receipt number is missing or blank', () => {
    for (const shamcashReceiptNo of [undefined, null, '', '   ']) {
      const error = thrownCartError(() =>
        buildSaleRequest({
          cart: stockedCart(),
          productsById,
          clientRequestId: 'req-sham-3',
          paymentMethod: 'shamcash',
          paymentCurrency: 'TL',
          shamcashReceiptNo,
        }),
      )
      expect(error.code).toBe('SHAMCASH_NO_REQUIRED')
    }
  })

  it('throws EMPTY_CART for an empty ticket', () => {
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart: emptyCart(),
        productsById,
        clientRequestId: 'req-empty',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
      }),
    )
    expect(error.code).toBe('EMPTY_CART')
  })

  it('throws INSUFFICIENT_STOCK with the productId when a quantity exceeds onHand', () => {
    // A hand-built cart bypassing addToCart's clamp (stock may also have
    // dropped since the line was added) — the builder must refuse it.
    const cart = pricedCart([{ id: 2, qty: 6, price: 499 }]) // towel onHand is 5
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart,
        productsById,
        clientRequestId: 'req-stock',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
      }),
    )
    expect(error.code).toBe('INSUFFICIENT_STOCK')
    expect(error.details).toEqual({ productId: 2 })
  })

  it('throws PRODUCT_NOT_FOUND for a line missing from productsById', () => {
    const cart = pricedCart([{ id: 99, qty: 1, price: 1500 }])
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart,
        productsById,
        clientRequestId: 'req-missing',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
      }),
    )
    expect(error.code).toBe('PRODUCT_NOT_FOUND')
    expect(error.details).toEqual({ productId: 99 })
  })

  it('throws PRICE_REQUIRED for an unpriced line', () => {
    const cart = stockedCart()
    cart.lines[1] = { ...cart.lines[1], unitPriceUsdCents: null }
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart,
        productsById,
        clientRequestId: 'req-price',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
      }),
    )
    expect(error.code).toBe('PRICE_REQUIRED')
    expect(error.details).toMatchObject({ productId: 2 })
  })

  it('rejects a price at or below cost (equal to cost included)', () => {
    for (const price of [300, 299]) {
      // towel cost is 300c.
      const cart = pricedCart([
        { id: 1, qty: 1, price: 1500 },
        { id: 2, qty: 1, price },
      ])
      const error = thrownCartError(() =>
        buildSaleRequest({
          cart,
          productsById,
          clientRequestId: 'req-cost',
          paymentMethod: 'cash',
          paymentCurrency: 'USD',
        }),
      )
      expect(error.code).toBe('PRICE_NOT_ABOVE_COST')
      expect(error.details).toMatchObject({ productId: 2 })
    }
  })

  it('copies lines instead of aliasing cart line objects', () => {
    const cart = stockedCart()
    const request = buildSaleRequest({
      cart,
      productsById,
      clientRequestId: 'req-copy',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
    })
    expect(request.lines).toEqual([
      { productId: 1, qty: 2, unitPriceUsdCents: 1500 },
      { productId: 2, qty: 1, unitPriceUsdCents: 499 },
    ])
    expect(request.lines[0]).not.toBe(cart.lines[0])
  })
})
