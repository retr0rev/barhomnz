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
  maxQtyInUnit,
  priceIssue,
  removeLine,
  setLinePrice,
  setLineUnit,
  setQty,
  subtotalMinor,
  subtotalUsdCents,
  unitPriceFloorMinor,
  type CartState,
} from '../../src/lib/cart'

const product = (
  overrides: Partial<ProductSummary> & Pick<ProductSummary, 'id'>,
): ProductSummary => ({
  sku: `SKU-${overrides.id}`,
  nameEn: `Product ${overrides.id}`,
  nameAr: `منتج ${overrides.id}`,
  costUsdCents: 1000,
  onHand: 10,
  reorderPoint: 1,
  unit: 'piece',
  baseUnit: 'piece',
  unitFactors: { dozen: 12, set: 1, pack: 1, carton: 1 },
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

/** A cart with manually entered prices in the given unit. */
const pricedCart = (
  lines: Array<{ id: number; qty: number; price: number; unit?: ProductSummary['unit'] }>,
): CartState => ({
  lines: lines.map((line) => ({
    productId: line.id,
    qty: line.qty,
    unit: line.unit ?? 'piece',
    unitPriceMinor: line.price,
  })),
})

describe('addToCart / increment', () => {
  it('clamps the resulting quantity to onHand', () => {
    const scarce = product({ id: 1, onHand: 2 })
    let cart = emptyCart()
    cart = addToCart(cart, scarce)
    cart = addToCart(cart, scarce)
    cart = addToCart(cart, scarce)
    expect(cart.lines).toEqual([
      { productId: 1, qty: 2, unit: 'piece', unitPriceMinor: null },
    ])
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
      { productId: 2, qty: 1, unit: 'piece', unitPriceMinor: null },
      { productId: 1, qty: 3, unit: 'piece', unitPriceMinor: null },
    ])
  })

  it('uses the default unit and clamps in that unit (2 dozen max from 24 pieces)', () => {
    const eggs = product({ id: 3, onHand: 24, unit: 'dozen' })
    let cart = addToCart(emptyCart(), eggs, 5)
    expect(cart.lines).toEqual([
      { productId: 3, qty: 2, unit: 'dozen', unitPriceMinor: null },
    ])
    expect(cartQty(cart, 3)).toBe(2)
    expect(maxQtyInUnit(eggs, 'dozen')).toBe(2)
  })

  it('falls back to the base unit when the default unit does not fit stock', () => {
    const few = product({ id: 4, onHand: 5, unit: 'dozen' })
    const cart = addToCart(emptyCart(), few)
    expect(cart.lines).toEqual([
      { productId: 4, qty: 1, unit: 'piece', unitPriceMinor: null },
    ])
  })

  it('keeps a manually entered price when adding more units', () => {
    const p = product({ id: 1, onHand: 10 })
    let cart = addToCart(emptyCart(), p)
    cart = setLinePrice(cart, 1, 2500)
    cart = addToCart(cart, p, 2)
    expect(cart.lines).toEqual([
      { productId: 1, qty: 3, unit: 'piece', unitPriceMinor: 2500 },
    ])
  })

  it('never mutates the input cart or its lines', () => {
    const p = product({ id: 1, onHand: 10 })
    const cart: CartState = {
      lines: [{ productId: 1, qty: 1, unit: 'piece', unitPriceMinor: 1500 }],
    }
    const lineRef = cart.lines[0]
    const next = addToCart(cart, p)
    expect(next).not.toBe(cart)
    expect(next.lines).not.toBe(cart.lines)
    expect(next.lines[0]).not.toBe(lineRef)
    expect(cart.lines).toEqual([
      { productId: 1, qty: 1, unit: 'piece', unitPriceMinor: 1500 },
    ])
  })
})

describe('decrement / setQty / setLineUnit / removeLine / clearCart', () => {
  it('decrements by one and removes the line at quantity 1', () => {
    const p = product({ id: 1 })
    let cart = addToCart(emptyCart(), p, 2)
    cart = decrement(cart, 1)
    expect(cart.lines).toEqual([
      { productId: 1, qty: 1, unit: 'piece', unitPriceMinor: null },
    ])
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
    expect(cart.lines).toEqual([
      { productId: 7, qty: 3, unit: 'piece', unitPriceMinor: null },
    ])
  })

  it('setLineUnit clears the old-unit price and clamps quantity to new unit stock', () => {
    const p = product({ id: 1, onHand: 20, unit: 'piece' })
    let cart = addToCart(emptyCart(), p, 5)
    cart = setLinePrice(cart, 1, 1500)
    cart = setLineUnit(cart, p, 'dozen') // 20 pieces allows 1 dozen
    expect(cart.lines).toEqual([
      { productId: 1, qty: 1, unit: 'dozen', unitPriceMinor: null },
    ])
    // A unit that cannot hold even one unit is rejected.
    const tiny = product({ id: 1, onHand: 5 })
    expect(setLineUnit(cart, tiny, 'dozen')).toBe(cart)
  })

  it('removeLine drops only the named line; clearCart is an empty cart', () => {
    let cart = addToCart(emptyCart(), product({ id: 1 }))
    cart = addToCart(cart, product({ id: 2 }))
    cart = removeLine(cart, 1)
    expect(cart.lines).toEqual([
      { productId: 2, qty: 1, unit: 'piece', unitPriceMinor: null },
    ])
    expect(removeLine(cart, 99)).toBe(cart)
    expect(clearCart()).toEqual({ lines: [] })
    expect(clearCart()).toEqual(emptyCart())
  })
})

describe('setLinePrice / priceIssue', () => {
  it('sets and clears the manual price, returning the same cart when unchanged', () => {
    let cart = addToCart(emptyCart(), product({ id: 1 }))
    cart = setLinePrice(cart, 1, 1500)
    expect(cart.lines[0].unitPriceMinor).toBe(1500)
    expect(setLinePrice(cart, 1, 1500)).toBe(cart)
    cart = setLinePrice(cart, 1, null)
    expect(cart.lines[0].unitPriceMinor).toBeNull()
    expect(setLinePrice(cart, 99, 100)).toBe(cart)
  })

  it('requires a positive integer price and enforces the floor', () => {
    expect(priceIssue(null, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(0, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(1.5, 500)).toBe('PRICE_REQUIRED')
    expect(priceIssue(500, 500)).toBe('PRICE_NOT_ABOVE_COST')
    expect(priceIssue(499, 500)).toBe('PRICE_NOT_ABOVE_COST')
    expect(priceIssue(501, 500)).toBeNull()
    expect(priceIssue(100, 0)).toBeNull()
    expect(priceIssue(100, null)).toBeNull()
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

describe('subtotalMinor / subtotalUsdCents', () => {
  it('sums qty × entered payment-currency price (2×1500 + 1×499 = 3499)', () => {
    const cart = pricedCart([
      { id: 1, qty: 2, price: 1500 },
      { id: 2, qty: 1, price: 499 },
    ])
    expect(subtotalMinor(cart)).toBe(3499)
    expect(subtotalUsdCents(cart, 'USD', null)).toBe(3499)
    expect(subtotalMinor(emptyCart())).toBe(0)
  })

  it('counts unpriced lines as zero until the cashier types a price', () => {
    const cart = pricedCart([{ id: 1, qty: 2, price: 1500 }])
    cart.lines.push({
      productId: 2,
      qty: 3,
      unit: 'piece',
      unitPriceMinor: null,
    })
    expect(subtotalMinor(cart)).toBe(3000)
    expect(subtotalUsdCents(cart, 'USD', null)).toBe(3000)
  })

  it('reports the USD equivalent for TL lines at the pinned rate', () => {
    // 2310.00 TL at 38.50 = 60.00 USD.
    const cart = pricedCart([{ id: 1, qty: 1, price: 231000 }])
    expect(subtotalMinor(cart)).toBe(231000)
    expect(subtotalUsdCents(cart, 'TL', tlRate('38.50'))).toBe(6000)
    expect(subtotalUsdCents(cart, 'TL', null)).toBeNull()
  })
})

describe('unitPriceFloorMinor', () => {
  it('converts base cost × unit factor into the payment currency', () => {
    const p = product({ id: 1, costUsdCents: 1000 })
    expect(unitPriceFloorMinor(p, 'piece', 'USD', null)).toBe(1000)
    expect(unitPriceFloorMinor(p, 'dozen', 'USD', null)).toBe(12000)
    // 120.00 USD × 38.50 = 4620.00 TL = 462000 minor.
    expect(unitPriceFloorMinor(p, 'dozen', 'TL', tlRate('38.50'))).toBe(462000)
    expect(unitPriceFloorMinor(p, 'dozen', 'TL', null)).toBeNull()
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
      rate: null,
      tenderedMinor: 10000,
    })
    const expected: SaleRequest = {
      clientRequestId: 'req-cash-1',
      lines: [
        { productId: 1, qty: 2, unit: 'piece', unitPriceMinor: 1500 },
        { productId: 2, qty: 1, unit: 'piece', unitPriceMinor: 499 },
      ],
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      tenderedMinor: 10000,
    }
    expect(request).toEqual(expected)
    expect('shamcashReceiptNo' in request).toBe(false)
    expect('acknowledgeDuplicateShamcash' in request).toBe(false)
  })

  it('omits tenderedMinor entirely for a cash sale without a tender', () => {
    const request = buildSaleRequest({
      cart: stockedCart(),
      productsById,
      clientRequestId: 'req-cash-2',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      rate: null,
    })
    expect('tenderedMinor' in request).toBe(false)
  })

  it('sends a TL-entered price directly and trims the ShamCash receipt number', () => {
    const request = buildSaleRequest({
      cart: pricedCart([
          { id: 1, qty: 2, price: 150000 },
          { id: 2, qty: 1, price: 49900 },
        ]),
      productsById,
      clientRequestId: 'req-sham-1',
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
      shamcashReceiptNo: ' 00123 ',
    })
    const expected: SaleRequest = {
      clientRequestId: 'req-sham-1',
      lines: [
        { productId: 1, qty: 2, unit: 'piece', unitPriceMinor: 150000 },
        { productId: 2, qty: 1, unit: 'piece', unitPriceMinor: 49900 },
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
      cart: pricedCart([
          { id: 1, qty: 2, price: 150000 },
          { id: 2, qty: 1, price: 49900 },
        ]),
      productsById,
      clientRequestId: 'req-sham-2',
      paymentMethod: 'shamcash',
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
      shamcashReceiptNo: '00123',
    } as const
    expect('acknowledgeDuplicateShamcash' in buildSaleRequest(base)).toBe(false)
    const retried = buildSaleRequest({ ...base, acknowledgeDuplicateShamcash: true })
    expect(retried.acknowledgeDuplicateShamcash).toBe(true)
  })

  it('throws SHAMCASH_NO_REQUIRED when the receipt number is missing or blank', () => {
    const tlCart = pricedCart([
      { id: 1, qty: 1, price: 150000 },
      { id: 2, qty: 1, price: 49900 },
    ])
    for (const shamcashReceiptNo of [undefined, null, '', '   ']) {
      const error = thrownCartError(() =>
        buildSaleRequest({
          cart: tlCart,
          productsById,
          clientRequestId: 'req-sham-3',
          paymentMethod: 'shamcash',
          paymentCurrency: 'TL',
          rate: tlRate('38.50'),
          shamcashReceiptNo,
        }),
      )
      expect(error.code).toBe('SHAMCASH_NO_REQUIRED')
    }
  })

  it('throws RATE_NOT_SET for a non-USD sale without a rate', () => {
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart: pricedCart([{ id: 1, qty: 1, price: 150000 }]),
        productsById,
        clientRequestId: 'req-no-rate',
        paymentMethod: 'cash',
        paymentCurrency: 'TL',
        rate: null,
      }),
    )
    expect(error.code).toBe('RATE_NOT_SET')
  })

  it('throws EMPTY_CART for an empty ticket', () => {
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart: emptyCart(),
        productsById,
        clientRequestId: 'req-empty',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('EMPTY_CART')
  })

  it('guards stock in base units, including unit factors and duplicate lines', () => {
    const cart = pricedCart([
      { id: 2, qty: 6, price: 499 },
    ]) // towel onHand is 5 pieces
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart,
        productsById,
        clientRequestId: 'req-stock',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('INSUFFICIENT_STOCK')
    expect(error.details).toEqual({ productId: 2 })

    const dozens = product({ id: 3, onHand: 20, unit: 'dozen' })
    const tooMany = thrownCartError(() =>
      buildSaleRequest({
        cart: pricedCart([{ id: 3, qty: 2, unit: 'dozen', price: 50000 }]),
        productsById: byId(dozens),
        clientRequestId: 'req-stock-2',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(tooMany.code).toBe('INSUFFICIENT_STOCK')
  })

  it('throws INVALID_UNIT for a unit not allowed for the product base unit', () => {
    const rice = product({ id: 4, baseUnit: 'kg', unit: 'kg', onHand: 50 })
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart: pricedCart([{ id: 4, qty: 1, unit: 'dozen', price: 5000 }]),
        productsById: byId(rice),
        clientRequestId: 'req-unit',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('INVALID_UNIT')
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
        rate: null,
      }),
    )
    expect(error.code).toBe('PRODUCT_NOT_FOUND')
    expect(error.details).toEqual({ productId: 99 })
  })

  it('throws PRICE_REQUIRED for an unpriced line', () => {
    const cart = stockedCart()
    cart.lines[1] = { ...cart.lines[1], unitPriceMinor: null }
    const error = thrownCartError(() =>
      buildSaleRequest({
        cart,
        productsById,
        clientRequestId: 'req-price',
        paymentMethod: 'cash',
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('PRICE_REQUIRED')
    expect(error.details).toMatchObject({ productId: 2 })
  })

  it('rejects a price at or below the converted unit cost', () => {
    // towel cost 300c; mug dozen floor = 900c × 12 = 10800c = 415.80 TL = 41580 minor.
    for (const price of [300, 299]) {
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
          rate: null,
        }),
      )
      expect(error.code).toBe('PRICE_NOT_ABOVE_COST')
      expect(error.details).toMatchObject({ productId: 2 })
    }

    // mug cost 900c; dozen floor = 900c × 12 × 38.50 = 415800 TL minor.
    const rate = tlRate('38.50')
    const dozenMug = product({ id: 1, costUsdCents: 900, onHand: 24 })
    const dozenError = thrownCartError(() =>
      buildSaleRequest({
        cart: pricedCart([{ id: 1, qty: 1, unit: 'dozen', price: 415800 }]),
        productsById: byId(dozenMug),
        clientRequestId: 'req-cost-2',
        paymentMethod: 'cash',
        paymentCurrency: 'TL',
        rate,
      }),
    )
    expect(dozenError.code).toBe('PRICE_NOT_ABOVE_COST')
  })

  it('copies lines instead of aliasing cart line objects', () => {
    const cart = stockedCart()
    const request = buildSaleRequest({
      cart,
      productsById,
      clientRequestId: 'req-copy',
      paymentMethod: 'cash',
      paymentCurrency: 'USD',
      rate: null,
    })
    expect(request.lines).toEqual([
      { productId: 1, qty: 2, unit: 'piece', unitPriceMinor: 1500 },
      { productId: 2, qty: 1, unit: 'piece', unitPriceMinor: 499 },
    ])
    expect(request.lines[0]).not.toBe(cart.lines[0])
  })
})
