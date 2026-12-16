import { describe, expect, it } from 'vitest'
import { PricingError, priceSale, type PriceLineInput } from '../../server/api/_lib/pricing'
import type { FxRate } from '../../shared/types'

const tlRate = (unitsPerUsd: string): FxRate => ({
  id: 1,
  currency: 'TL',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
})

const sypRate = (unitsPerUsd: string): FxRate => ({
  id: 2,
  currency: 'SYP',
  effectiveDate: '2026-12-09',
  unitsPerUsd,
})

function line(overrides: Partial<PriceLineInput> = {}): PriceLineInput {
  return {
    productId: 1,
    sku: 'SKU-1',
    nameEn: 'Widget',
    nameAr: 'أداة',
    qty: 1,
    unit: 'piece',
    unitFactor: 1,
    unitPriceMinor: 6000,
    unitCostUsdCents: 1000,
    onHand: 20,
    ...overrides,
  }
}

function thrownPricingError(fn: () => unknown): PricingError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(PricingError)
    return error as PricingError
  }
  throw new Error('expected the function to throw a PricingError')
}

describe('priceSale', () => {
  it('prices the TL vector from an entered TL price: 2310 TL at 38.50 → 60 USD, profit 50', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 231000 })],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    })

    expect(priced.subtotalUsdCents).toBe(6000)
    expect(priced.convertedSubtotalMinor).toBe(231000)
    expect(priced.totalDueMinor).toBe(231000)
    expect(priced.netUsdCents).toBe(6000)
    expect(priced.discountPaymentMinor).toBe(0)
    expect(priced.discountUsdCents).toBe(0)
    expect(priced.lines[0]).toMatchObject({
      unit: 'piece',
      unitFactor: 1,
      baseQty: 1,
      unitPriceMinor: 231000,
      lineTotalMinor: 231000,
      unitPriceUsdCents: 6000,
      grossUsdCents: 6000,
      discountUsdCents: 0,
      netUsdCents: 6000,
      profitUsdCents: 5000,
    })
    expect(priced.warnings).toEqual([])
  })

  it('prices the SYP vector from an entered SYP price: 145000 SYP at 14500 → 10 USD, profit 6', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      paymentCurrency: 'SYP',
      rate: sypRate('14500'),
    })

    expect(priced.subtotalUsdCents).toBe(1000)
    expect(priced.convertedSubtotalMinor).toBe(145000)
    expect(priced.totalDueMinor).toBe(145000)
    expect(priced.lines[0].profitUsdCents).toBe(600)
  })

  it('prices units in base quantities: 2 dozen → baseQty 24 and cost × 24', () => {
    // 5000 TL per dozen at 38.50: line total 10000 TL = round(1,000,000/38.5)=25974 USD cents.
    // cost 1000c × 24 = 24000c → profit 1974c.
    const priced = priceSale({
      lines: [
        line({
          qty: 2,
          unit: 'dozen',
          unitFactor: 12,
          unitPriceMinor: 500000,
          unitCostUsdCents: 1000,
          onHand: 24,
        }),
      ],
      paymentCurrency: 'TL',
      rate: tlRate('38.50'),
    })

    expect(priced.lines[0]).toMatchObject({
      unit: 'dozen',
      unitFactor: 12,
      qty: 2,
      baseQty: 24,
      lineTotalMinor: 1000000,
      grossUsdCents: 25974,
      profitUsdCents: 1974,
    })
  })

  it('sums manual prices across lines (2×1500 + 1×2500 = 5500)', () => {
    const priced = priceSale({
      lines: [
        line({ productId: 1, sku: 'A', qty: 2, unitPriceMinor: 1500 }),
        line({ productId: 2, sku: 'B', qty: 1, unitPriceMinor: 2500 }),
      ],
      paymentCurrency: 'USD',
      rate: null,
    })

    expect(priced.subtotalUsdCents).toBe(5500)
    expect(priced.convertedSubtotalMinor).toBe(5500)
    expect(priced.totalDueMinor).toBe(5500)
    expect(priced.lines.map((l) => l.profitUsdCents)).toEqual([1000, 1500])
  })

  it('rejects a price equal to cost and a price below cost (USD)', () => {
    for (const unitPriceMinor of [1000, 999]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ unitPriceMinor })],
          paymentCurrency: 'USD',
          rate: null,
        }),
      )
      expect(error.code).toBe('PRICE_NOT_ABOVE_COST')
      expect(error.details).toMatchObject({ productId: 1 })
    }
  })

  it('rejects a converted price at or below the unit cost floor', () => {
    // Cost 1000c = 385.00 TL; 38500 minor equals the floor.
    for (const unitPriceMinor of [38500, 38499]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ unitPriceMinor })],
          paymentCurrency: 'TL',
          rate: tlRate('38.50'),
        }),
      )
      expect(error.code).toBe('PRICE_NOT_ABOVE_COST')
    }
  })

  it('requires a dozen price to beat the full dozen cost (cost × factor)', () => {
    // 1000c × 12 = 12000c = 4620.00 TL = 462000 minor floor.
    const error = thrownPricingError(() =>
      priceSale({
        lines: [
          line({
            unit: 'dozen',
            unitFactor: 12,
            unitPriceMinor: 462000,
            onHand: 24,
          }),
        ],
        paymentCurrency: 'TL',
        rate: tlRate('38.50'),
      }),
    )
    expect(error.code).toBe('PRICE_NOT_ABOVE_COST')
  })

  it('accepts exactly one cent above cost', () => {
    const priced = priceSale({
      lines: [line({ unitPriceMinor: 1001 })],
      paymentCurrency: 'USD',
      rate: null,
    })
    expect(priced.lines[0].profitUsdCents).toBe(1)
  })

  it('guards stock cumulatively across duplicate lines in base units', () => {
    const error = thrownPricingError(() =>
      priceSale({
        lines: [
          line({ qty: 3, onHand: 5 }),
          line({ qty: 3, onHand: 5 }),
        ],
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('INSUFFICIENT_STOCK')
    expect(error.details).toEqual({ productId: 1 })

    const dozenError = thrownPricingError(() =>
      priceSale({
        lines: [
          line({
            qty: 2,
            unit: 'dozen',
            unitFactor: 12,
            unitPriceMinor: 20000,
            onHand: 20,
          }),
        ],
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(dozenError.code).toBe('INSUFFICIENT_STOCK')
  })

  it('rejects a non-positive or fractional quantity', () => {
    for (const qty of [0, -1, 1.5]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ qty })],
          paymentCurrency: 'USD',
          rate: null,
        }),
      )
      expect(error.code).toBe('INVALID_QTY')
    }
  })

  it('rejects an invalid unit factor', () => {
    for (const unitFactor of [0, -1, 1.5]) {
      const error = thrownPricingError(() =>
        priceSale({
          lines: [line({ unit: 'dozen', unitFactor })],
          paymentCurrency: 'USD',
          rate: null,
        }),
      )
      expect(error.code).toBe('INVALID_LINE')
    }
  })

  it('rejects a missing or sub-1 non-USD rate', () => {
    const missing = thrownPricingError(() =>
      priceSale({ lines: [line()], paymentCurrency: 'TL', rate: null }),
    )
    expect(missing.code).toBe('RATE_INVALID')

    const subOne = thrownPricingError(() =>
      priceSale({ lines: [line()], paymentCurrency: 'TL', rate: tlRate('0.99') }),
    )
    expect(subOne.code).toBe('RATE_INVALID')

    const usdWithRate = thrownPricingError(() =>
      priceSale({ lines: [line()], paymentCurrency: 'USD', rate: tlRate('38.50') }),
    )
    expect(usdWithRate.code).toBe('RATE_INVALID')
  })

  it('rejects a negative manual price (schema catches it first)', () => {
    const error = thrownPricingError(() =>
      priceSale({
        lines: [line({ unitPriceMinor: -1 })],
        paymentCurrency: 'USD',
        rate: null,
      }),
    )
    expect(error.code).toBe('INVALID_LINE')
  })
})
