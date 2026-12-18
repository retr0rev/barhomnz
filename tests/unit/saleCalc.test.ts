import { describe, expect, it } from 'vitest'
import {
  allocateDiscountByLine,
  calcCartTotals,
  maxRedeemablePoints,
  pointsPaymentAmount,
  pointsPaymentMinor,
  type SaleCalcLineInput,
} from '../../src/lib/saleCalc'

const line = (overrides: Partial<SaleCalcLineInput> = {}): SaleCalcLineInput => ({
  qty: 1,
  unitPriceMinor: 1000,
  unitFactor: 1,
  unitCostUsdCents: 0,
  ...overrides,
})

describe('allocateDiscountByLine', () => {
  it('allocates 10% of 3 equal USD lines as [34,33,33]', () => {
    // d = 100 over [1000,1000,1000]: round(33.33)=33, round(33.33)=33, last = 34?
    // Contract: non-last use roundDiv(d × gross_i, Σgross) = 33 each; last gets remainder 34.
    expect(allocateDiscountByLine([1000, 1000, 1000], 100)).toEqual([33, 33, 34])
  })

  it('gives each non-last line half-up proportional share and the last the remainder', () => {
    expect(allocateDiscountByLine([2000, 500, 600], 310)).toEqual([200, 50, 60])
    expect(allocateDiscountByLine([2000, 500, 600], 1)).toEqual([1, 0, 0])
    expect(allocateDiscountByLine([1, 1, 1], 2)).toEqual([1, 1, 0])
  })

  it('clamps discount to [0, sumGross] and handles zero-weight totals', () => {
    expect(allocateDiscountByLine([100, 200], 500)).toEqual([100, 200])
    expect(allocateDiscountByLine([100, 200], -50)).toEqual([0, 0])
    expect(allocateDiscountByLine([0, 0], 100)).toEqual([0, 0])
    expect(allocateDiscountByLine([], 100)).toEqual([])
    expect(allocateDiscountByLine([75], 50)).toEqual([50])
  })

  it('always sums exactly to the clamped discount', () => {
    const cases: Array<[number[], number]> = [
      [[1000, 1000, 1000], 100],
      [[333, 333, 334], 1000],
      [[999, 1, 500, 250], 777],
      [[5], 3],
      [[10, 20, 30], 0],
    ]
    for (const [gross, discount] of cases) {
      const alloc = allocateDiscountByLine(gross, discount)
      expect(alloc.reduce((s, v) => s + v, 0)).toBe(discount)
      alloc.forEach((v, i) => {
        expect(v).toBeGreaterThanOrEqual(0)
        expect(v).toBeLessThanOrEqual(gross[i])
      })
    }
  })
})

describe('calcCartTotals — USD without tax', () => {
  it('prices 3 lines with a 10% discount', () => {
    const totals = calcCartTotals(
      [
        line({ productId: 1, qty: 2, unitPriceMinor: 1000, unitCostUsdCents: 300 }),
        line({ productId: 2, qty: 1, unitPriceMinor: 500, unitCostUsdCents: 200 }),
        line({ productId: 3, qty: 3, unitPriceMinor: 200, unitCostUsdCents: 50 }),
      ],
      { currency: 'USD', discountTotalMinor: 310 },
    )

    expect(totals.grossTotalMinor).toBe(3100)
    expect(totals.discountPaymentMinor).toBe(310)
    expect(totals.totalDueMinor).toBe(2790)
    expect(totals.convertedSubtotalMinor).toBe(3100)
    expect(totals.subtotalUsdCents).toBe(3100)
    expect(totals.discountUsdCents).toBe(310)
    expect(totals.netUsdCents).toBe(2790)
    expect(totals.taxUsdCents).toBe(0)
    expect(totals.taxPaymentMinor).toBe(0)
    expect(totals.taxInclusive).toBe(false)
    expect(totals.itemCount).toBe(3)
    expect(totals.qtyTotal).toBe(6)

    expect(totals.lines.map(l => l.grossMinor)).toEqual([2000, 500, 600])
    expect(totals.lines.map(l => l.allocatedDiscountMinor)).toEqual([200, 50, 60])
    expect(totals.lines.map(l => l.lineNetMinor)).toEqual([1800, 450, 540])
    expect(totals.lines.map(l => l.chargedMinor)).toEqual([1800, 450, 540])
    expect(totals.lines.map(l => l.netLineTotalUsdCents)).toEqual([1800, 450, 540])
    // profit = net − baseQty × unitCost
    expect(totals.lines[0].profitUsdCents).toBe(1800 - 2 * 300)
    expect(totals.lines[1].profitUsdCents).toBe(450 - 1 * 200)
    expect(totals.lines[2].profitUsdCents).toBe(540 - 3 * 50)
    expect(totals.costTotalUsdCents).toBe(2 * 300 + 200 + 3 * 50)
  })

  it('clamps an over-large discount to the gross total', () => {
    const totals = calcCartTotals([line({ qty: 2, unitPriceMinor: 500 })], {
      discountTotalMinor: 9999,
    })
    expect(totals.grossTotalMinor).toBe(1000)
    expect(totals.discountPaymentMinor).toBe(1000)
    expect(totals.totalDueMinor).toBe(0)
    expect(totals.lines[0].allocatedDiscountMinor).toBe(1000)
    expect(totals.lines[0].lineNetMinor).toBe(0)
  })

  it('returns zero totals for an empty cart', () => {
    const totals = calcCartTotals([], { discountTotalMinor: 100 })
    expect(totals.lines).toEqual([])
    expect(totals.grossTotalMinor).toBe(0)
    expect(totals.discountPaymentMinor).toBe(0)
    expect(totals.totalDueMinor).toBe(0)
    expect(totals.netUsdCents).toBe(0)
  })
})

describe('calcCartTotals — tax inclusive', () => {
  it('lineNet 1000 at 15% inclusive → tax 130, charged 1000', () => {
    const totals = calcCartTotals([line({ unitPriceMinor: 1000 })], {
      currency: 'USD',
      taxRateBp: 1500,
      taxInclusive: true,
    })
    expect(totals.lines[0].lineNetMinor).toBe(1000)
    expect(totals.lines[0].taxMinor).toBe(130)
    expect(totals.lines[0].taxRateBp).toBe(1500)
    expect(totals.lines[0].chargedMinor).toBe(1000)
    expect(totals.taxPaymentMinor).toBe(130)
    expect(totals.convertedSubtotalMinor).toBe(1000)
    expect(totals.totalDueMinor).toBe(1000)
    expect(totals.lines[0].taxUsdCents).toBe(130)
    expect(totals.taxUsdCents).toBe(130)
    // netExTax = netLineTotalUsd − taxUsd
    expect(totals.lines[0].netExTaxUsdCents).toBe(870)
    expect(totals.subtotalUsdCents).toBe(1000)
    expect(totals.netUsdCents).toBe(1000)
  })

  it('computes inclusive tax after discount allocation and per-line overrides', () => {
    const totals = calcCartTotals(
      [
        line({ productId: 1, qty: 1, unitPriceMinor: 1150, taxRateBp: null }),
        line({ productId: 2, qty: 1, unitPriceMinor: 1100, taxRateBp: 1000 }),
      ],
      { currency: 'USD', taxRateBp: 1500, taxInclusive: true, discountTotalMinor: 100 },
    )
    // gross [1150,1100] = 2250; alloc [round(100*1150/2250)=51, 49]
    expect(totals.lines[0].allocatedDiscountMinor).toBe(51)
    expect(totals.lines[1].allocatedDiscountMinor).toBe(49)
    expect(totals.lines[0].lineNetMinor).toBe(1099)
    // round(1099*1500/11500) = round(143.3478) = 143
    expect(totals.lines[0].taxMinor).toBe(143)
    expect(totals.lines[0].chargedMinor).toBe(1099)
    expect(totals.lines[1].lineNetMinor).toBe(1051)
    // round(1051*1000/11000) = round(95.5454) = 96
    expect(totals.lines[1].taxMinor).toBe(96)
    expect(totals.lines[1].taxRateBp).toBe(1000)
    expect(totals.taxPaymentMinor).toBe(239)
    expect(totals.convertedSubtotalMinor).toBe(2250)
    expect(totals.totalDueMinor).toBe(2250 - 100)
  })
})

describe('calcCartTotals — tax exclusive', () => {
  it('adds exclusive tax on top of the net line and totals', () => {
    const totals = calcCartTotals([line({ unitPriceMinor: 1000 })], {
      currency: 'USD',
      taxRateBp: 1500,
      taxInclusive: false,
    })
    expect(totals.lines[0].lineNetMinor).toBe(1000)
    expect(totals.lines[0].taxMinor).toBe(150)
    expect(totals.lines[0].chargedMinor).toBe(1150)
    expect(totals.taxPaymentMinor).toBe(150)
    expect(totals.convertedSubtotalMinor).toBe(1150)
    expect(totals.totalDueMinor).toBe(1150)
    expect(totals.lines[0].netExTaxUsdCents).toBe(1000)
    expect(totals.taxUsdCents).toBe(150)
    expect(totals.subtotalUsdCents).toBe(1150)
    expect(totals.netUsdCents).toBe(1150)
  })

  it('applies exclusive tax after discount and keeps subtotal − discount = total', () => {
    const totals = calcCartTotals(
      [
        line({ productId: 1, qty: 2, unitPriceMinor: 500 }),
        line({ productId: 2, qty: 1, unitPriceMinor: 1000, taxRateBp: 500 }),
      ],
      { currency: 'USD', taxRateBp: 1000, taxInclusive: false, discountTotalMinor: 200 },
    )
    // gross [1000,1000] = 2000; discount 200 → alloc [100,100]; nets [900,900]
    expect(totals.lines[0].taxMinor).toBe(90) // 10%
    expect(totals.lines[1].taxMinor).toBe(45) // 5% override
    expect(totals.lines[0].chargedMinor).toBe(990)
    expect(totals.lines[1].chargedMinor).toBe(945)
    expect(totals.taxPaymentMinor).toBe(135)
    expect(totals.convertedSubtotalMinor).toBe(2000 + 135)
    expect(totals.totalDueMinor).toBe(1935)
    expect(totals.convertedSubtotalMinor - totals.discountPaymentMinor).toBe(totals.totalDueMinor)
  })
})

describe('calcCartTotals — TL/SYP conversion', () => {
  it('prices the TL vector: 2310 TL at 38.50 → $60.00, profit $50.00', () => {
    const totals = calcCartTotals(
      [line({ qty: 1, unitPriceMinor: 231000, unitCostUsdCents: 1000 })],
      { currency: 'TL', rate: { unitsPerUsd: '38.50' } },
    )
    expect(totals.lines[0].unitPriceUsdCents).toBe(6000)
    expect(totals.lines[0].grossLineTotalUsdCents).toBe(6000)
    expect(totals.lines[0].profitUsdCents).toBe(5000)
    expect(totals.subtotalUsdCents).toBe(6000)
    expect(totals.netUsdCents).toBe(6000)
    expect(totals.totalDueMinor).toBe(231000)
  })

  it('prices the SYP vector: 145,000 SYP at 14,500 → $10.00, profit $6.00', () => {
    const totals = calcCartTotals(
      [line({ qty: 1, unitPriceMinor: 145000, unitCostUsdCents: 400 })],
      { currency: 'SYP', rate: '14500' },
    )
    expect(totals.lines[0].unitPriceUsdCents).toBe(1000)
    expect(totals.lines[0].profitUsdCents).toBe(600)
    expect(totals.subtotalUsdCents).toBe(1000)
    expect(totals.totalDueMinor).toBe(145000)
  })

  it('allocates the USD discount by largest remainder and converts tax back', () => {
    // TL: 3 lines of 1000 minor each at rate 38.50 → each 260c (1000/38.5=25.974→26)
    // discount 100 minor → 3c; allocate [1,1,1] over [260,260,260] → [1,1,1]
    const totals = calcCartTotals(
      [
        line({ qty: 1, unitPriceMinor: 1000 }),
        line({ qty: 1, unitPriceMinor: 1000 }),
        line({ qty: 1, unitPriceMinor: 1000 }),
      ],
      {
        currency: 'TL',
        rate: { unitsPerUsd: '38.50' },
        discountTotalMinor: 100,
        taxRateBp: 1000,
        taxInclusive: false,
      },
    )
    expect(totals.discountPaymentMinor).toBe(100)
    expect(totals.discountUsdCents).toBe(3) // round(100/38.5 = 2.597 → 3)
    expect(totals.lines.map(l => l.allocatedDiscountUsdCents)).toEqual([1, 1, 1])
    // Minor discount alloc [33, 33, 34] → line nets [967, 967, 966];
    // 10% exclusive tax rounds each to 97 → 291 total.
    expect(totals.lines.map(l => l.allocatedDiscountMinor)).toEqual([33, 33, 34])
    expect(totals.lines.map(l => l.taxMinor)).toEqual([97, 97, 97])
    expect(totals.taxPaymentMinor).toBe(291)
    expect(totals.lines[0].taxUsdCents).toBe(3) // round(97/38.5 = 2.519 → 3)
    expect(totals.totalDueMinor).toBe(3000 - 100 + 291)
  })

  it('handles SYP unit conversion rounding per unit and quantity', () => {
    // 1 SYP at rate 14500 → netUsd = round(1/14500) = 0c per unit, so 3 × 0 = 0
    const totals = calcCartTotals([line({ qty: 3, unitPriceMinor: 1 })], {
      currency: 'SYP',
      rate: '14500',
    })
    expect(totals.lines[0].unitPriceUsdCents).toBe(0)
    expect(totals.subtotalUsdCents).toBe(0)
  })
})

describe('loyalty points helpers', () => {
  it('pointsPaymentAmount multiplies points by point USD-cent value', () => {
    expect(pointsPaymentAmount(250, 10)).toBe(2500)
    expect(pointsPaymentAmount(0, 10)).toBe(0)
    expect(pointsPaymentAmount(-5, 10)).toBe(0)
    expect(pointsPaymentAmount(2.9, 10)).toBe(20)
  })

  it('pointsPaymentMinor converts to the payment currency', () => {
    expect(pointsPaymentMinor(100, 10, 'USD', null)).toBe(1000)
    expect(pointsPaymentMinor(100, 10, 'TL', { unitsPerUsd: '38.50' })).toBe(38500)
    expect(pointsPaymentMinor(100, 10, 'SYP', '14500')).toBe(145000)
  })

  it('maxRedeemablePoints caps by available points and by the amount due', () => {
    expect(maxRedeemablePoints(500, 6000, 10)).toBe(500)
    expect(maxRedeemablePoints(1000, 6000, 10)).toBe(600)
    expect(maxRedeemablePoints(500, 6000, 0)).toBe(0)
    expect(maxRedeemablePoints(0, 6000, 10)).toBe(0)
    expect(maxRedeemablePoints(500, 0, 10)).toBe(0)
    expect(maxRedeemablePoints(-3, 6000, 10)).toBe(0)
  })

  it('maxRedeemablePoints respects non-USD conversion and rounding', () => {
    // TL due 231000 = $60.00; point value 10c → 600 points exactly covers the due.
    expect(maxRedeemablePoints(1000, 231000, 10, 'TL', { unitsPerUsd: '38.50' })).toBe(600)
    expect(maxRedeemablePoints(1000, 145000, 10, 'SYP', '14500')).toBe(100)
    // 1 point more would exceed the due.
    expect(maxRedeemablePoints(1000, 231000 - 1, 10, 'TL', { unitsPerUsd: '38.50' })).toBe(599)
    // missing rate → cannot redeem
    expect(maxRedeemablePoints(1000, 231000, 10, 'TL', null)).toBe(0)
  })
})
