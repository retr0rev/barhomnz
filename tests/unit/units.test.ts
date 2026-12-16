import { describe, expect, it } from 'vitest'
import {
  baseCostCeil,
  baseUnitFor,
  factorForUnit,
  factorsFromSettings,
  isUnitAllowed,
  unitCostFloor,
  unitOptions,
} from '../../server/api/_lib/units'

describe('multi-unit helpers', () => {
  it('derives the base unit from the creation unit', () => {
    expect(baseUnitFor('piece')).toBe('piece')
    expect(baseUnitFor('dozen')).toBe('piece')
    expect(baseUnitFor('carton')).toBe('piece')
    expect(baseUnitFor('kg')).toBe('kg')
  })

  it('allows piece-based units only for piece products and kg only for kg products', () => {
    expect(isUnitAllowed('piece', 'dozen')).toBe(true)
    expect(isUnitAllowed('piece', 'kg')).toBe(false)
    expect(isUnitAllowed('kg', 'kg')).toBe(true)
    expect(isUnitAllowed('kg', 'piece')).toBe(false)
  })

  it('parses global factors from settings with defaults', () => {
    expect(factorsFromSettings({})).toEqual({ dozen: 12, set: 1, pack: 1, carton: 1 })
    expect(
      factorsFromSettings({
        unit_factor_dozen: '12',
        unit_factor_set: '6',
        unit_factor_pack: '24',
        unit_factor_carton: 'abc',
      }),
    ).toEqual({ dozen: 12, set: 6, pack: 24, carton: 1 })
  })

  it('resolves factors and rejects invalid or disallowed units', () => {
    const factors = { dozen: 12, set: 6, pack: 24, carton: 144 }
    expect(factorForUnit('piece', 'piece', factors)).toBe(1)
    expect(factorForUnit('piece', 'dozen', factors)).toBe(12)
    expect(factorForUnit('piece', 'kg', factors)).toBeNull()
    expect(factorForUnit('kg', 'kg', {})).toBe(1)
    expect(factorForUnit('kg', 'piece', {})).toBeNull()
    expect(factorForUnit('piece', 'set', { set: 0 })).toBeNull()
  })

  it('computes unit cost floors and rounding-up base cost', () => {
    expect(unitCostFloor(84, 12)).toBe(1008)
    expect(baseCostCeil(1000, 12)).toBe(84)
    expect(baseCostCeil(1200, 12)).toBe(100)
    expect(baseCostCeil(0, 12)).toBe(0)
    expect(() => unitCostFloor(Number.MAX_SAFE_INTEGER, 2)).toThrow()
  })

  it('lists unit options in canonical order', () => {
    expect(unitOptions('piece', { dozen: 12, set: 6, pack: 24, carton: 144 })).toEqual([
      { unit: 'piece', factor: 1 },
      { unit: 'dozen', factor: 12 },
      { unit: 'set', factor: 6 },
      { unit: 'pack', factor: 24 },
      { unit: 'carton', factor: 144 },
    ])
    expect(unitOptions('kg', {})).toEqual([{ unit: 'kg', factor: 1 }])
  })
})
