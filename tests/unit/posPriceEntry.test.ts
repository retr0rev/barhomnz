import { describe, expect, it } from 'vitest'
import { unitPriceFromTotalMinor } from '../../src/lib/cartV2'

describe('POS total-price entry', () => {
  it('derives the exact unit price when the line total divides by quantity', () => {
    expect(unitPriceFromTotalMinor(900, 3)).toBe(300)
    expect(unitPriceFromTotalMinor(999, 3)).toBe(333)
    expect(unitPriceFromTotalMinor(25000, 1)).toBe(25000)
  })

  it('rejects totals that cannot be represented exactly in currency minor units', () => {
    expect(unitPriceFromTotalMinor(1000, 3)).toBeNull()
    expect(unitPriceFromTotalMinor(100, 6)).toBeNull()
  })

  it('rejects invalid totals and quantities instead of rounding silently', () => {
    expect(unitPriceFromTotalMinor(0, 3)).toBeNull()
    expect(unitPriceFromTotalMinor(-900, 3)).toBeNull()
    expect(unitPriceFromTotalMinor(900.5, 3)).toBeNull()
    expect(unitPriceFromTotalMinor(900, 0)).toBeNull()
    expect(unitPriceFromTotalMinor(900, 1.5)).toBeNull()
    expect(unitPriceFromTotalMinor(Number.NaN, 3)).toBeNull()
  })
})
