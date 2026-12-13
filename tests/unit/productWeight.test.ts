import { describe, expect, it } from 'vitest'
import { resolveWeightGrams } from '../../server/api/products'

describe('resolveWeightGrams', () => {
  it('keeps a requested weight for a kilogram product', () => {
    expect(resolveWeightGrams('kg', false, 1250, null)).toBe(1250)
  })

  it('forces null for every non-kilogram unit, even when a weight was sent', () => {
    expect(resolveWeightGrams('piece', false, 1250, null)).toBeNull()
    expect(resolveWeightGrams('dozen', true, undefined, 500)).toBeNull()
    expect(resolveWeightGrams('pack', false, 700, 500)).toBeNull()
  })

  it('keeps the stored weight when a kilogram product omits it', () => {
    expect(resolveWeightGrams('kg', false, undefined, 500)).toBe(500)
  })

  it('clears the weight when the unit changes to or from kilogram without a new value', () => {
    expect(resolveWeightGrams('kg', true, undefined, 500)).toBeNull()
    expect(resolveWeightGrams('piece', true, undefined, 500)).toBeNull()
  })

  it('uses an explicit weight when switching to kilogram', () => {
    expect(resolveWeightGrams('kg', true, 750, 500)).toBe(750)
  })

  it('clears the weight when null is sent explicitly', () => {
    expect(resolveWeightGrams('kg', false, null, 500)).toBeNull()
  })
})
