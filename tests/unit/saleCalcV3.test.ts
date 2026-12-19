import { describe, expect, it } from 'vitest'
import { calcCartTotals, type SaleCalcLineInput } from '../../src/lib/saleCalc'
import { roundToStep } from '../../src/lib/rates'
import type { PromotionRule } from '../../shared/promotions'

const line = (overrides: Partial<SaleCalcLineInput> = {}): SaleCalcLineInput => ({
  qty: 1,
  unitPriceMinor: 1000,
  unitFactor: 1,
  unitCostUsdCents: 0,
  ...overrides,
})

const rule = (overrides: Partial<PromotionRule> = {}): PromotionRule => ({
  id: 1,
  name: 'Promo',
  type: 'percent_off',
  targetType: 'all',
  productId: null,
  categoryId: null,
  percentBp: 1000,
  amountUsdCents: 0,
  minQty: 1,
  buyQty: 1,
  getQty: 1,
  active: true,
  startsAt: null,
  endsAt: null,
  ...overrides,
})

describe('roundToStep', () => {
  it('returns the truncated amount when step is disabled or invalid', () => {
    expect(roundToStep(1234.9, 0)).toBe(1234)
    expect(roundToStep(1234, -50)).toBe(1234)
    expect(roundToStep(-1234.9, 0)).toBe(-1234)
    expect(roundToStep(1234, Number.NaN)).toBe(1234)
    expect(roundToStep(1234, Number.POSITIVE_INFINITY)).toBe(1234)
    expect(roundToStep(1234, 0.5)).toBe(1234)
  })

  it('rounds half-up to the nearest multiple of step', () => {
    expect(roundToStep(1234, 50)).toBe(1250)
    expect(roundToStep(1225, 50)).toBe(1250)
    expect(roundToStep(1224, 50)).toBe(1200)
    expect(roundToStep(1200, 50)).toBe(1200)
    expect(roundToStep(150, 100)).toBe(200)
    expect(roundToStep(149, 100)).toBe(100)
    expect(roundToStep(12345, 500)).toBe(12500)
    expect(roundToStep(12250, 500)).toBe(12500)
    expect(roundToStep(1234, 1)).toBe(1234)
  })

  it('rounds negatives symmetrically', () => {
    expect(roundToStep(-1234, 50)).toBe(-1250)
    expect(roundToStep(-1225, 50)).toBe(-1250)
    expect(roundToStep(-1224, 50)).toBe(-1200)
    expect(roundToStep(-150, 100)).toBe(-200)
    expect(roundToStep(-149, 100)).toBe(-100)
    expect(roundToStep(-12250, 500)).toBe(-12500)
  })
})

describe('calcCartTotals — no-promotion parity with v2', () => {
  it('equals v2 output and adds zero promo fields when promotions are empty', () => {
    const lines = [
      line({ productId: 1, qty: 2, unitPriceMinor: 1000, unitCostUsdCents: 300 }),
      line({ productId: 2, qty: 1, unitPriceMinor: 500, unitCostUsdCents: 200 }),
      line({ productId: 3, qty: 3, unitPriceMinor: 200, unitCostUsdCents: 50 }),
    ]
    const opts = { currency: 'USD' as const, discountTotalMinor: 310 }
    const a = calcCartTotals(lines, opts)
    const b = calcCartTotals(lines, { ...opts, promotions: [] })
    expect(b).toEqual(a)
    expect(a.grossTotalMinor).toBe(3100)
    expect(a.discountPaymentMinor).toBe(310)
    expect(a.totalDueMinor).toBe(2790)
    expect(a.netUsdCents).toBe(2790)
    expect(a.promoDiscountPaymentMinor).toBe(0)
    expect(a.promoDiscountUsdCents).toBe(0)
    expect(a.appliedPromotions).toEqual([])
    for (const l of a.lines) {
      expect(l.promoDiscountMinor).toBe(0)
      expect(l.promoDiscountUsdCents).toBe(0)
      expect(l.promotionId).toBeNull()
      expect(l.promotionName).toBeNull()
      expect(l.promotionType).toBeNull()
    }
  })

  it('keeps the TL tax-exclusive discount vector identical', () => {
    const lines = [
      line({ productId: 1, qty: 1, unitPriceMinor: 1000 }),
      line({ productId: 2, qty: 1, unitPriceMinor: 1000 }),
      line({ productId: 3, qty: 1, unitPriceMinor: 1000 }),
    ]
    const opts = {
      currency: 'TL' as const,
      rate: { unitsPerUsd: '38.50' },
      discountTotalMinor: 100,
      taxRateBp: 1000,
      taxInclusive: false,
    }
    const totals = calcCartTotals(lines, opts)
    expect(calcCartTotals(lines, { ...opts, promotions: [] })).toEqual(totals)
    expect(totals.discountPaymentMinor).toBe(100)
    expect(totals.discountUsdCents).toBe(3)
    expect(totals.lines.map((l) => l.allocatedDiscountUsdCents)).toEqual([1, 1, 1])
    expect(totals.lines.map((l) => l.allocatedDiscountMinor)).toEqual([33, 33, 34])
    expect(totals.lines.map((l) => l.taxMinor)).toEqual([97, 97, 97])
    expect(totals.taxPaymentMinor).toBe(291)
    expect(totals.totalDueMinor).toBe(3191)
    expect(totals.promoDiscountPaymentMinor).toBe(0)
    expect(totals.promoDiscountUsdCents).toBe(0)
    expect(totals.appliedPromotions).toEqual([])
  })

  it('keeps the tax-inclusive vector identical', () => {
    const lines = [
      line({ productId: 1, qty: 1, unitPriceMinor: 1150, taxRateBp: null }),
      line({ productId: 2, qty: 1, unitPriceMinor: 1100, taxRateBp: 1000 }),
    ]
    const opts = {
      currency: 'USD' as const,
      taxRateBp: 1500,
      taxInclusive: true,
      discountTotalMinor: 100,
    }
    const totals = calcCartTotals(lines, opts)
    expect(calcCartTotals(lines, { ...opts, promotions: [] })).toEqual(totals)
    expect(totals.lines.map((l) => l.allocatedDiscountMinor)).toEqual([51, 49])
    expect(totals.lines.map((l) => l.taxMinor)).toEqual([143, 96])
    expect(totals.taxPaymentMinor).toBe(239)
    expect(totals.totalDueMinor).toBe(2150)
    expect(totals.promoDiscountPaymentMinor).toBe(0)
  })
})

describe('calcCartTotals — promotions', () => {
  it('applies percent_off before manual discount on a USD line', () => {
    const totals = calcCartTotals(
      [line({ productId: 1, qty: 2, unitPriceMinor: 1000, unitCostUsdCents: 300 })],
      {
        currency: 'USD',
        discountTotalMinor: 100,
        promotions: [rule({ id: 5, name: '10%', percentBp: 1000 })],
      },
    )
    expect(totals.grossTotalMinor).toBe(2000)
    expect(totals.discountPaymentMinor).toBe(300)
    expect(totals.promoDiscountPaymentMinor).toBe(200)
    expect(totals.totalDueMinor).toBe(1700)
    expect(totals.convertedSubtotalMinor).toBe(2000)
    expect(totals.subtotalUsdCents).toBe(2000)
    expect(totals.discountUsdCents).toBe(300)
    expect(totals.promoDiscountUsdCents).toBe(200)
    expect(totals.netUsdCents).toBe(1700)
    expect(totals.appliedPromotions).toEqual([
      { promotionId: 5, name: '10%', type: 'percent_off', discountMinor: 200 },
    ])

    const l = totals.lines[0]
    expect(l.promoDiscountMinor).toBe(200)
    expect(l.allocatedDiscountMinor).toBe(300)
    expect(l.lineNetMinor).toBe(1700)
    expect(l.promoDiscountUsdCents).toBe(200)
    expect(l.allocatedDiscountUsdCents).toBe(300)
    expect(l.netLineTotalUsdCents).toBe(1700)
    expect(l.profitUsdCents).toBe(1100)
    expect(l.promotionId).toBe(5)
    expect(l.promotionName).toBe('10%')
    expect(l.promotionType).toBe('percent_off')
  })

  it('allocates manual discount over post-promo bases', () => {
    const totals = calcCartTotals(
      [
        line({ productId: 1, qty: 1, unitPriceMinor: 1000 }),
        line({ productId: 2, qty: 1, unitPriceMinor: 1000 }),
      ],
      {
        currency: 'USD',
        discountTotalMinor: 150,
        promotions: [
          rule({
            id: 1,
            name: 'Half',
            targetType: 'product',
            productId: 1,
            percentBp: 5000,
          }),
        ],
      },
    )
    expect(totals.lines.map((l) => l.promoDiscountMinor)).toEqual([500, 0])
    expect(totals.lines.map((l) => l.allocatedDiscountMinor)).toEqual([550, 100])
    expect(totals.lines.map((l) => l.lineNetMinor)).toEqual([450, 900])
    expect(totals.lines.map((l) => l.promoDiscountUsdCents)).toEqual([500, 0])
    expect(totals.lines.map((l) => l.allocatedDiscountUsdCents)).toEqual([575, 75])
    expect(totals.lines.map((l) => l.netLineTotalUsdCents)).toEqual([425, 925])
    expect(totals.lines.map((l) => l.promotionId)).toEqual([1, null])
    expect(totals.discountPaymentMinor).toBe(650)
    expect(totals.promoDiscountPaymentMinor).toBe(500)
    expect(totals.totalDueMinor).toBe(1350)
    expect(totals.subtotalUsdCents).toBe(2000)
    expect(totals.discountUsdCents).toBe(650)
    expect(totals.promoDiscountUsdCents).toBe(500)
    expect(totals.netUsdCents).toBe(1350)
    expect(totals.appliedPromotions).toEqual([
      { promotionId: 1, name: 'Half', type: 'percent_off', discountMinor: 500 },
    ])
  })

  it('converts amount_off to TL and accounts in USD', () => {
    const totals = calcCartTotals(
      [line({ productId: 1, qty: 1, unitPriceMinor: 231000, unitCostUsdCents: 1000 })],
      {
        currency: 'TL',
        rate: '38.50',
        promotions: [rule({ id: 2, name: '$1 off', type: 'amount_off', amountUsdCents: 100 })],
      },
    )
    expect(totals.promoDiscountPaymentMinor).toBe(3850)
    expect(totals.discountPaymentMinor).toBe(3850)
    expect(totals.promoDiscountUsdCents).toBe(100)
    expect(totals.discountUsdCents).toBe(100)
    expect(totals.totalDueMinor).toBe(227150)
    expect(totals.subtotalUsdCents).toBe(6000)
    expect(totals.netUsdCents).toBe(5900)
    const l = totals.lines[0]
    expect(l.promoDiscountMinor).toBe(3850)
    expect(l.promoDiscountUsdCents).toBe(100)
    expect(l.allocatedDiscountUsdCents).toBe(100)
    expect(l.netLineTotalUsdCents).toBe(5900)
    expect(l.profitUsdCents).toBe(4900)
    expect(l.promotionType).toBe('amount_off')
  })

  it('applies buy_x_get_y in SYP and accounts in USD', () => {
    const totals = calcCartTotals(
      [line({ productId: 1, qty: 3, unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      {
        currency: 'SYP',
        rate: '14500',
        promotions: [
          rule({ id: 3, name: '2+1', type: 'buy_x_get_y', buyQty: 2, getQty: 1 }),
        ],
      },
    )
    expect(totals.lines[0].promoDiscountMinor).toBe(145000)
    expect(totals.lines[0].promoDiscountUsdCents).toBe(1000)
    expect(totals.promoDiscountPaymentMinor).toBe(145000)
    expect(totals.promoDiscountUsdCents).toBe(1000)
    expect(totals.totalDueMinor).toBe(290000)
    expect(totals.subtotalUsdCents).toBe(3000)
    expect(totals.discountUsdCents).toBe(1000)
    expect(totals.netUsdCents).toBe(2000)
    expect(totals.lines[0].profitUsdCents).toBe(800)
    expect(totals.lines[0].promotionType).toBe('buy_x_get_y')
    expect(totals.appliedPromotions).toEqual([
      { promotionId: 3, name: '2+1', type: 'buy_x_get_y', discountMinor: 145000 },
    ])
  })

  it('computes tax inclusive on the post-promo net', () => {
    const totals = calcCartTotals([line({ productId: 1, unitPriceMinor: 1000 })], {
      currency: 'USD',
      taxRateBp: 1500,
      taxInclusive: true,
      promotions: [rule({ id: 1, percentBp: 1000 })],
    })
    expect(totals.lines[0].promoDiscountMinor).toBe(100)
    expect(totals.lines[0].lineNetMinor).toBe(900)
    expect(totals.lines[0].taxMinor).toBe(117)
    expect(totals.lines[0].chargedMinor).toBe(900)
    expect(totals.lines[0].netExTaxUsdCents).toBe(783)
    expect(totals.convertedSubtotalMinor).toBe(1000)
    expect(totals.totalDueMinor).toBe(900)
    expect(totals.discountPaymentMinor).toBe(100)
    expect(totals.promoDiscountPaymentMinor).toBe(100)
    expect(totals.subtotalUsdCents).toBe(1000)
    expect(totals.discountUsdCents).toBe(100)
    expect(totals.netUsdCents).toBe(900)
    expect(totals.taxUsdCents).toBe(117)
    expect(totals.taxPaymentMinor).toBe(117)
  })

  it('computes tax exclusive on the post-promo, post-manual net', () => {
    const totals = calcCartTotals([line({ productId: 1, unitPriceMinor: 1000 })], {
      currency: 'USD',
      taxRateBp: 1000,
      taxInclusive: false,
      discountTotalMinor: 100,
      promotions: [rule({ id: 1, percentBp: 1000 })],
    })
    expect(totals.lines[0].promoDiscountMinor).toBe(100)
    expect(totals.lines[0].allocatedDiscountMinor).toBe(200)
    expect(totals.lines[0].lineNetMinor).toBe(800)
    expect(totals.lines[0].taxMinor).toBe(80)
    expect(totals.lines[0].chargedMinor).toBe(880)
    expect(totals.lines[0].netExTaxUsdCents).toBe(800)
    expect(totals.convertedSubtotalMinor).toBe(1080)
    expect(totals.discountPaymentMinor).toBe(200)
    expect(totals.promoDiscountPaymentMinor).toBe(100)
    expect(totals.totalDueMinor).toBe(880)
    expect(totals.subtotalUsdCents).toBe(1080)
    expect(totals.discountUsdCents).toBe(200)
    expect(totals.promoDiscountUsdCents).toBe(100)
    expect(totals.netUsdCents).toBe(880)
    expect(totals.taxUsdCents).toBe(80)
    expect(totals.taxPaymentMinor).toBe(80)
  })

  it('matches category-targeted promotions and ignores other categories', () => {
    const totals = calcCartTotals(
      [
        line({ productId: 1, categoryId: 5, unitPriceMinor: 1000 }),
        line({ productId: 2, categoryId: 6, unitPriceMinor: 1000 }),
      ],
      {
        currency: 'USD',
        promotions: [
          rule({ id: 4, name: 'Cat', targetType: 'category', categoryId: 5, percentBp: 2000 }),
        ],
      },
    )
    expect(totals.lines.map((l) => l.promoDiscountMinor)).toEqual([200, 0])
    expect(totals.appliedPromotions).toEqual([
      { promotionId: 4, name: 'Cat', type: 'percent_off', discountMinor: 200 },
    ])
  })

  it('clamps the manual discount to the post-promo total', () => {
    const totals = calcCartTotals([line({ productId: 1, unitPriceMinor: 1000 })], {
      currency: 'USD',
      discountTotalMinor: 9999,
      promotions: [rule({ id: 1, percentBp: 5000 })],
    })
    expect(totals.lines[0].promoDiscountMinor).toBe(500)
    expect(totals.lines[0].allocatedDiscountMinor).toBe(1000)
    expect(totals.lines[0].lineNetMinor).toBe(0)
    expect(totals.discountPaymentMinor).toBe(1000)
    expect(totals.promoDiscountPaymentMinor).toBe(500)
    expect(totals.totalDueMinor).toBe(0)
    expect(totals.netUsdCents).toBe(0)
  })

  it('clamps amount_off to the line gross', () => {
    const totals = calcCartTotals([line({ productId: 1, unitPriceMinor: 500 })], {
      currency: 'USD',
      promotions: [rule({ id: 1, type: 'amount_off', amountUsdCents: 10_000 })],
    })
    expect(totals.lines[0].promoDiscountMinor).toBe(500)
    expect(totals.lines[0].lineNetMinor).toBe(0)
    expect(totals.promoDiscountPaymentMinor).toBe(500)
    expect(totals.totalDueMinor).toBe(0)
    expect(totals.netUsdCents).toBe(0)
    expect(totals.lines[0].netLineTotalUsdCents).toBe(0)
  })

  it('picks the best single promotion per line', () => {
    const totals = calcCartTotals([line({ productId: 1, unitPriceMinor: 1000 })], {
      currency: 'USD',
      promotions: [
        rule({ id: 1, name: 'Ten', percentBp: 1000 }),
        rule({ id: 2, name: 'Two', type: 'amount_off', amountUsdCents: 200 }),
      ],
    })
    expect(totals.lines[0].promoDiscountMinor).toBe(200)
    expect(totals.lines[0].promotionId).toBe(2)
    expect(totals.lines[0].promotionName).toBe('Two')
    expect(totals.lines[0].promotionType).toBe('amount_off')
    expect(totals.appliedPromotions).toEqual([
      { promotionId: 2, name: 'Two', type: 'amount_off', discountMinor: 200 },
    ])
  })

  it('returns zero totals for an empty cart with promotions', () => {
    const totals = calcCartTotals([], {
      currency: 'USD',
      discountTotalMinor: 100,
      promotions: [rule()],
    })
    expect(totals.lines).toEqual([])
    expect(totals.grossTotalMinor).toBe(0)
    expect(totals.discountPaymentMinor).toBe(0)
    expect(totals.promoDiscountPaymentMinor).toBe(0)
    expect(totals.promoDiscountUsdCents).toBe(0)
    expect(totals.appliedPromotions).toEqual([])
    expect(totals.totalDueMinor).toBe(0)
    expect(totals.netUsdCents).toBe(0)
  })
})
