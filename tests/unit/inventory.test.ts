import { describe, expect, it } from 'vitest'
import {
  centsToUsdInput,
  countOutOfStock,
  filterProducts,
  gramsToKgInput,
  kgInputToGrams,
  stockStatusOf,
  usdInputToCents,
  type StockProductLike,
} from '../../src/lib/inventory'

describe('kgInputToGrams / gramsToKgInput', () => {
  it.each([
    ['1', 1000],
    ['1.25', 1250],
    ['1.250', 1250],
    ['0.001', 1],
    ['0', 0],
    ['.5', 500],
    [' 2.75 ', 2750],
  ])('parses %j kg → %i grams exactly', (input, expected) => {
    expect(kgInputToGrams(input)).toBe(expected)
  })

  it.each(['', '   ', '.', 'abc', '1.2345', '-1', '1,5', '1e3'])( 
    'throws on invalid weight %j',
    (input) => {
      expect(() => kgInputToGrams(input)).toThrow()
    },
  )

  it.each([
    [1000, '1'],
    [1250, '1.25'],
    [750, '0.75'],
    [1, '0.001'],
    [0, '0'],
  ])('renders %i grams as %j', (grams, expected) => {
    expect(gramsToKgInput(grams)).toBe(expected)
  })

  it('rejects non-integer grams when formatting', () => {
    expect(() => gramsToKgInput(1.5)).toThrow()
  })
})

describe('usdInputToCents', () => {
  it.each([
    ['12', 1200],
    ['12.5', 1250],
    ['12.55', 1255],
    ['12.50', 1250],
    ['0', 0],
    ['0.0', 0],
    ['0.1', 10],
    ['0.10', 10],
    ['0.01', 1],
    ['3.07', 307],
    ['1000', 100000],
    ['.5', 50],
    ['.05', 5],
    [' 12.5 ', 1250],
  ])('parses %j → %i cents exactly', (input, expected) => {
    expect(usdInputToCents(input)).toBe(expected)
  })

  it('is exact where float math is not (0.1 + 0.2)', () => {
    expect(usdInputToCents('0.1') + usdInputToCents('0.2')).toBe(30)
  })

  it.each(['', '   ', '.', 'abc', '12a', 'a12', '1,000', '1e3', 'NaN', '12..3'])(
    'throws on non-numeric input %j',
    (input) => {
      expect(() => usdInputToCents(input)).toThrow()
    },
  )

  it.each(['-1', '-0.5', '-12.50', '+5'])('throws on signed input %j', (input) => {
    expect(() => usdInputToCents(input)).toThrow()
  })

  it.each(['1.234', '12.345', '0.001'])('throws on more than 2 decimal places %j', (input) => {
    expect(() => usdInputToCents(input)).toThrow()
  })

  it('throws when the result exceeds the safe-integer range', () => {
    expect(() => usdInputToCents('99999999999999999999')).toThrow()
  })
})

describe('centsToUsdInput', () => {
  it.each([
    [1250, '12.50'],
    [1200, '12.00'],
    [1255, '12.55'],
    [5, '0.05'],
    [10, '0.10'],
    [0, '0.00'],
    [999, '9.99'],
    [100000, '1000.00'],
  ])('formats %i cents → %j', (cents, expected) => {
    expect(centsToUsdInput(cents)).toBe(expected)
  })

  it('round-trips through usdInputToCents', () => {
    for (const cents of [0, 1, 5, 10, 99, 100, 101, 1250, 123456]) {
      expect(usdInputToCents(centsToUsdInput(cents))).toBe(cents)
    }
  })

  it('throws on non-integer cents', () => {
    expect(() => centsToUsdInput(12.5)).toThrow()
    expect(() => centsToUsdInput(Number.NaN)).toThrow()
  })
})

describe('stockStatusOf (C14 boundaries)', () => {
  it('out when onHand is 0, regardless of reorder point', () => {
    expect(stockStatusOf({ onHand: 0, reorderPoint: 5 })).toBe('out')
    expect(stockStatusOf({ onHand: 0, reorderPoint: 0 })).toBe('out')
  })

  it('low when 0 < onHand <= reorderPoint (boundary inclusive)', () => {
    expect(stockStatusOf({ onHand: 1, reorderPoint: 5 })).toBe('low')
    expect(stockStatusOf({ onHand: 5, reorderPoint: 5 })).toBe('low')
  })

  it('in when onHand > reorderPoint', () => {
    expect(stockStatusOf({ onHand: 6, reorderPoint: 5 })).toBe('in')
    expect(stockStatusOf({ onHand: 1, reorderPoint: 0 })).toBe('in')
  })
})

describe('countOutOfStock', () => {
  it('counts only onHand === 0 products', () => {
    expect(
      countOutOfStock([{ onHand: 0 }, { onHand: 3 }, { onHand: 0 }, { onHand: 1 }]),
    ).toBe(2)
    expect(countOutOfStock([])).toBe(0)
    expect(countOutOfStock([{ onHand: 5 }])).toBe(0)
  })
})

const FIXTURES: StockProductLike[] = [
  {
    sku: 'MUG-01',
    nameEn: 'Ceramic Mug',
    nameAr: 'كوب سيراميك',
    onHand: 10,
    reorderPoint: 2,
    categoryId: 1,
    binLabel: 'Shelf A1',
  },
  {
    sku: 'PAN-02',
    nameEn: 'Frying Pan',
    nameAr: 'مقلاة',
    onHand: 2,
    reorderPoint: 5,
    categoryId: 2,
    binLabel: 'Shelf A2',
  },
  {
    sku: 'PLATE-03',
    nameEn: 'Dinner Plate',
    nameAr: 'طبق عشاء',
    onHand: 0,
    reorderPoint: 4,
    categoryId: 2,
    binLabel: 'Shelf B1',
  },
  {
    sku: 'GLASS-04',
    nameEn: null,
    nameAr: 'كأس زجاج',
    onHand: 3,
    reorderPoint: 3,
    categoryId: null,
    binLabel: null,
  },
]

const skus = (products: StockProductLike[]) => products.map((p) => p.sku)

describe('filterProducts', () => {
  it('returns everything when no filters are given', () => {
    expect(filterProducts(FIXTURES, {})).toHaveLength(4)
    expect(filterProducts(FIXTURES)).toHaveLength(4)
  })

  it('matches q against SKU case-insensitively', () => {
    expect(skus(filterProducts(FIXTURES, { q: 'mug' }))).toEqual(['MUG-01'])
    expect(skus(filterProducts(FIXTURES, { q: 'plate-03' }))).toEqual(['PLATE-03'])
  })

  it('matches q against EN and AR names', () => {
    expect(skus(filterProducts(FIXTURES, { q: 'frying' }))).toEqual(['PAN-02'])
    expect(skus(filterProducts(FIXTURES, { q: 'كوب' }))).toEqual(['MUG-01'])
    expect(skus(filterProducts(FIXTURES, { q: 'كأس' }))).toEqual(['GLASS-04'])
  })

  it('filters by categoryId (and treats all/null as any)', () => {
    expect(skus(filterProducts(FIXTURES, { categoryId: 2 }))).toEqual(['PAN-02', 'PLATE-03'])
    expect(filterProducts(FIXTURES, { categoryId: 'all' })).toHaveLength(4)
    expect(filterProducts(FIXTURES, { categoryId: null })).toHaveLength(4)
  })

  it('filters by stock status', () => {
    expect(skus(filterProducts(FIXTURES, { status: 'in' }))).toEqual(['MUG-01'])
    expect(skus(filterProducts(FIXTURES, { status: 'low' }))).toEqual(['PAN-02', 'GLASS-04'])
    expect(skus(filterProducts(FIXTURES, { status: 'out' }))).toEqual(['PLATE-03'])
    expect(filterProducts(FIXTURES, { status: 'all' })).toHaveLength(4)
  })

  it('filters by bin substring case-insensitively', () => {
    expect(skus(filterProducts(FIXTURES, { bin: 'shelf a' }))).toEqual(['MUG-01', 'PAN-02'])
    expect(skus(filterProducts(FIXTURES, { bin: 'B1' }))).toEqual(['PLATE-03'])
  })

  it('combines filters with AND semantics', () => {
    expect(
      skus(filterProducts(FIXTURES, { categoryId: 2, status: 'low', bin: 'a2' })),
    ).toEqual(['PAN-02'])
    expect(filterProducts(FIXTURES, { q: 'mug', categoryId: 2 })).toEqual([])
  })

  it('does not mutate the input array', () => {
    const before = [...FIXTURES]
    filterProducts(FIXTURES, { q: 'mug' })
    expect(FIXTURES).toEqual(before)
  })
})
