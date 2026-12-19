import { describe, expect, it } from 'vitest'
import {
  applyPromotions,
  isPromotionActiveNow,
  type PromotionLineInput,
  type PromotionRule,
} from '../../shared/promotions'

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

const line = (overrides: Partial<PromotionLineInput> = {}): PromotionLineInput => ({
  productId: 1,
  qty: 1,
  unitPriceMinor: 1000,
  grossMinor: 1000,
  ...overrides,
})

const usd = { currency: 'USD' as const, rate: null }
const tlRate = {
  id: 1,
  currency: 'TL' as const,
  effectiveDate: '2026-12-19',
  unitsPerUsd: '38.50',
}
const sypRate = {
  id: 2,
  currency: 'SYP' as const,
  effectiveDate: '2026-12-19',
  unitsPerUsd: '14500',
}

describe('isPromotionActiveNow', () => {
  const now = 1_000_000

  it('requires active flag and inclusive [startsAt, endsAt] window', () => {
    expect(isPromotionActiveNow(rule(), now)).toBe(true)
    expect(isPromotionActiveNow(rule({ active: false }), now)).toBe(false)
    expect(isPromotionActiveNow(rule({ startsAt: now, endsAt: now }), now)).toBe(true)
    expect(isPromotionActiveNow(rule({ startsAt: now + 1 }), now)).toBe(false)
    expect(isPromotionActiveNow(rule({ endsAt: now - 1 }), now)).toBe(false)
    expect(isPromotionActiveNow(rule({ startsAt: now - 10, endsAt: now - 1 }), now)).toBe(false)
    expect(isPromotionActiveNow(rule({ startsAt: null, endsAt: now + 10 }), now)).toBe(true)
  })
})

describe('applyPromotions — empty / no promos', () => {
  it('returns zeros for empty lines and promotions', () => {
    expect(applyPromotions([], [], usd)).toEqual({
      lines: [],
      totalPromoDiscountMinor: 0,
      appliedPromotions: [],
    })
    expect(applyPromotions([line()], [], usd)).toEqual({
      lines: [
        {
          promoDiscountMinor: 0,
          promotionId: null,
          promotionName: null,
          promotionType: null,
        },
      ],
      totalPromoDiscountMinor: 0,
      appliedPromotions: [],
    })
  })

  it('treats zero-value or ineligible promos as not applied', () => {
    const result = applyPromotions(
      [line()],
      [
        rule({ id: 1, percentBp: 0 }),
        rule({ id: 2, type: 'amount_off', amountUsdCents: 0 }),
        rule({ id: 3, percentBp: 1000, minQty: 2 }),
        rule({ id: 4, active: false, percentBp: 5000 }),
        rule({ id: 5, startsAt: Date.now() + 60_000, percentBp: 5000 }),
        rule({ id: 6, endsAt: Date.now() - 60_000, percentBp: 5000 }),
      ],
      usd,
    )
    expect(result.totalPromoDiscountMinor).toBe(0)
    expect(result.appliedPromotions).toEqual([])
    expect(result.lines[0]).toEqual({
      promoDiscountMinor: 0,
      promotionId: null,
      promotionName: null,
      promotionType: null,
    })
  })
})

describe('applyPromotions — percent_off', () => {
  it('rounds half-up on gross × percentBp / 10000', () => {
    expect(applyPromotions([line({ grossMinor: 1000 })], [rule({ percentBp: 1000 })], usd).lines[0])
      .toMatchObject({ promoDiscountMinor: 100, promotionId: 1, promotionType: 'percent_off' })
    // 999 × 15% = 149.85 → 150
    expect(applyPromotions([line({ grossMinor: 999 })], [rule({ percentBp: 1500 })], usd).lines[0]
      .promoDiscountMinor).toBe(150)
    // 5 × 10% = 0.5 → 1 (half-up)
    expect(applyPromotions([line({ grossMinor: 5 })], [rule({ percentBp: 1000 })], usd).lines[0]
      .promoDiscountMinor).toBe(1)
    // 3 × 15% = 0.45 → 0
    expect(applyPromotions([line({ grossMinor: 3 })], [rule({ percentBp: 1500 })], usd).lines[0]
      .promoDiscountMinor).toBe(0)
  })

  it('clamps percent discounts to the line gross', () => {
    const result = applyPromotions(
      [line({ grossMinor: 1000 })],
      [rule({ percentBp: 15000 })],
      usd,
    )
    expect(result.lines[0].promoDiscountMinor).toBe(1000)
    expect(result.totalPromoDiscountMinor).toBe(1000)
  })

  it('enforces minQty', () => {
    const promo = rule({ percentBp: 1000, minQty: 2 })
    const below = applyPromotions([line({ qty: 1, grossMinor: 1000 })], [promo], usd)
    expect(below.lines[0].promoDiscountMinor).toBe(0)
    const at = applyPromotions([line({ qty: 2, grossMinor: 2000 })], [promo], usd)
    expect(at.lines[0].promoDiscountMinor).toBe(200)
  })
})

describe('applyPromotions — amount_off', () => {
  it('multiplies the converted per-unit amount by qty and clamps to gross', () => {
    const promo = rule({ type: 'amount_off', amountUsdCents: 150 })
    const result = applyPromotions([line({ qty: 2, grossMinor: 1000 })], [promo], usd)
    expect(result.lines[0].promoDiscountMinor).toBe(300)

    const clamped = applyPromotions(
      [line({ qty: 2, grossMinor: 200 })],
      [rule({ type: 'amount_off', amountUsdCents: 500 })],
      usd,
    )
    expect(clamped.lines[0].promoDiscountMinor).toBe(200)
  })

  it('enforces minQty', () => {
    const promo = rule({ type: 'amount_off', amountUsdCents: 100, minQty: 3 })
    expect(
      applyPromotions([line({ qty: 2, grossMinor: 2000 })], [promo], usd).lines[0]
        .promoDiscountMinor,
    ).toBe(0)
    expect(
      applyPromotions([line({ qty: 3, grossMinor: 3000 })], [promo], usd).lines[0]
        .promoDiscountMinor,
    ).toBe(300)
  })

  it('converts USD cents into TL and SYP payment minor units', () => {
    // $1.00 at 38.50 = 3850 TL minor (kuruş)
    const tl = applyPromotions(
      [line({ qty: 1, unitPriceMinor: 231000, grossMinor: 231000 })],
      [rule({ type: 'amount_off', amountUsdCents: 100 })],
      { currency: 'TL', rate: tlRate },
    )
    expect(tl.lines[0].promoDiscountMinor).toBe(3850)
    // $1.00 at 14500 = 14500 SYP (whole pounds), qty 2 → 29000 capped to gross
    const syp = applyPromotions(
      [line({ qty: 2, unitPriceMinor: 10000, grossMinor: 20000 })],
      [rule({ type: 'amount_off', amountUsdCents: 100 })],
      { currency: 'SYP', rate: sypRate },
    )
    expect(syp.lines[0].promoDiscountMinor).toBe(20000)
    const sypBig = applyPromotions(
      [line({ qty: 2, unitPriceMinor: 50000, grossMinor: 100000 })],
      [rule({ type: 'amount_off', amountUsdCents: 100 })],
      { currency: 'SYP', rate: sypRate },
    )
    expect(sypBig.lines[0].promoDiscountMinor).toBe(29000)
  })
})

describe('applyPromotions — buy_x_get_y', () => {
  const promo = rule({ type: 'buy_x_get_y', buyQty: 2, getQty: 1 })

  it('grants floor(qty / (buy + get)) × get free units', () => {
    const discountFor = (qty: number) =>
      applyPromotions(
        [line({ qty, unitPriceMinor: 1000, grossMinor: qty * 1000 })],
        [promo],
        usd,
      ).lines[0].promoDiscountMinor
    expect(discountFor(1)).toBe(0)
    expect(discountFor(2)).toBe(0)
    expect(discountFor(3)).toBe(1000)
    expect(discountFor(5)).toBe(1000)
    expect(discountFor(6)).toBe(2000)
    expect(discountFor(7)).toBe(2000)
    expect(discountFor(9)).toBe(3000)
  })

  it('never exceeds the line gross', () => {
    const result = applyPromotions(
      [line({ qty: 3, unitPriceMinor: 200, grossMinor: 600 })],
      [promo],
      usd,
    )
    expect(result.lines[0].promoDiscountMinor).toBe(200)
  })
})

describe('applyPromotions — targets', () => {
  it('all matches every line', () => {
    const result = applyPromotions(
      [line({ productId: 1 }), line({ productId: 2 })],
      [rule({ targetType: 'all', percentBp: 1000 })],
      usd,
    )
    expect(result.lines.map((l) => l.promoDiscountMinor)).toEqual([100, 100])
  })

  it('product matches only the chosen product id', () => {
    const result = applyPromotions(
      [line({ productId: 1 }), line({ productId: 2 })],
      [rule({ targetType: 'product', productId: 2, percentBp: 1000 })],
      usd,
    )
    expect(result.lines.map((l) => l.promoDiscountMinor)).toEqual([0, 100])
    expect(result.lines[0].promotionId).toBeNull()
    expect(result.lines[1].promotionId).toBe(1)
    expect(result.totalPromoDiscountMinor).toBe(100)
  })

  it('category matches only the chosen category id', () => {
    const result = applyPromotions(
      [line({ productId: 1, categoryId: 5 }), line({ productId: 2, categoryId: 6 }), line({ productId: 3 })],
      [rule({ targetType: 'category', categoryId: 5, percentBp: 2000 })],
      usd,
    )
    expect(result.lines.map((l) => l.promoDiscountMinor)).toEqual([200, 0, 0])
  })

  it('product/category rules with a null key never match', () => {
    const result = applyPromotions(
      [line({ productId: 1, categoryId: 5 })],
      [
        rule({ id: 1, targetType: 'product', productId: null }),
        rule({ id: 2, targetType: 'category', categoryId: null }),
      ],
      usd,
    )
    expect(result.totalPromoDiscountMinor).toBe(0)
    expect(result.appliedPromotions).toEqual([])
  })
})

describe('applyPromotions — best promo selection & aggregation', () => {
  it('picks the single best discount per line', () => {
    const result = applyPromotions(
      [line({ grossMinor: 1000 })],
      [
        rule({ id: 1, name: 'Ten', percentBp: 1000 }),
        rule({ id: 2, name: 'Fixed', type: 'amount_off', amountUsdCents: 200 }),
      ],
      usd,
    )
    expect(result.lines[0]).toEqual({
      promoDiscountMinor: 200,
      promotionId: 2,
      promotionName: 'Fixed',
      promotionType: 'amount_off',
    })
    expect(result.appliedPromotions).toEqual([
      { promotionId: 2, name: 'Fixed', type: 'amount_off', discountMinor: 200 },
    ])
  })

  it('breaks ties by lowest promotion id regardless of input order', () => {
    const rules = [
      rule({ id: 7, name: 'B', percentBp: 1000 }),
      rule({ id: 3, name: 'A', percentBp: 1000 }),
    ]
    const result = applyPromotions([line({ grossMinor: 1000 })], rules, usd)
    expect(result.lines[0].promotionId).toBe(3)
    expect(result.lines[0].promotionName).toBe('A')
    expect(result.appliedPromotions.map((p) => p.promotionId)).toEqual([3])
  })

  it('aggregates applied promotions by promotionId ascending', () => {
    const result = applyPromotions(
      [
        line({ productId: 1, qty: 1, unitPriceMinor: 1000, grossMinor: 1000 }),
        line({ productId: 1, qty: 2, unitPriceMinor: 1000, grossMinor: 2000 }),
        line({ productId: 2, qty: 1, unitPriceMinor: 500, grossMinor: 500 }),
      ],
      [
        rule({ id: 9, name: 'Other', targetType: 'product', productId: 2, percentBp: 2000 }),
        rule({ id: 4, name: 'Ten', percentBp: 1000 }),
      ],
      usd,
    )
    expect(result.lines.map((l) => l.promoDiscountMinor)).toEqual([100, 200, 100])
    expect(result.lines.map((l) => l.promotionName)).toEqual(['Ten', 'Ten', 'Other'])
    expect(result.totalPromoDiscountMinor).toBe(400)
    expect(result.appliedPromotions).toEqual([
      { promotionId: 4, name: 'Ten', type: 'percent_off', discountMinor: 300 },
      { promotionId: 9, name: 'Other', type: 'percent_off', discountMinor: 100 },
    ])
  })

  it('respects time windows relative to now', () => {
    const now = Date.now()
    const result = applyPromotions(
      [line(), line()],
      [
        rule({ id: 1, name: 'Live', startsAt: now - 10_000, endsAt: now + 10_000 }),
        rule({ id: 2, name: 'Future', startsAt: now + 60_000 }),
        rule({ id: 3, name: 'Past', endsAt: now - 60_000 }),
      ],
      usd,
    )
    expect(result.lines.map((l) => l.promotionId)).toEqual([1, 1])
    expect(result.appliedPromotions.map((p) => p.promotionId)).toEqual([1])
  })
})
