/**
 * Client-side multi-unit helpers (1.5). Mirrors server `_lib/units.ts` so the
 * POS, purchases and inventory forms show the same effective factors.
 */
import type { BaseUnit, ProductUnit, SecondaryUnit } from '../../shared/types'
import type { ProductSummary } from './api'

export const SECONDARY_UNIT_KEYS: readonly SecondaryUnit[] = [
  'dozen',
  'set',
  'pack',
  'carton',
]

export const DEFAULT_UNIT_FACTORS: Record<SecondaryUnit, number> = {
  dozen: 12,
  set: 1,
  pack: 1,
  carton: 1,
}

export function productBaseUnit(product: ProductSummary): BaseUnit {
  if (product.baseUnit === 'kg' || product.baseUnit === 'piece') return product.baseUnit
  return product.unit === 'kg' ? 'kg' : 'piece'
}

export function productFactors(
  product: ProductSummary,
): Record<SecondaryUnit, number> {
  const result = { ...DEFAULT_UNIT_FACTORS }
  for (const unit of SECONDARY_UNIT_KEYS) {
    const value = product.unitFactors?.[unit]
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
      result[unit] = value
    }
  }
  return result
}

export function productUnitOptions(
  product: ProductSummary,
): Array<{ unit: ProductUnit; factor: number }> {
  const baseUnit = productBaseUnit(product)
  if (baseUnit === 'kg') return [{ unit: 'kg', factor: 1 }]
  const factors = productFactors(product)
  return [
    { unit: 'piece', factor: 1 },
    ...SECONDARY_UNIT_KEYS.map((unit) => ({ unit, factor: factors[unit] })),
  ]
}

export function isProductUnitAllowed(
  product: ProductSummary,
  unit: ProductUnit,
): boolean {
  const baseUnit = productBaseUnit(product)
  return baseUnit === 'kg' ? unit === 'kg' : unit !== 'kg'
}

/** Factor of a unit for a product, or null when the unit is not allowed. */
export function productUnitFactor(
  product: ProductSummary,
  unit: ProductUnit,
): number | null {
  if (!isProductUnitAllowed(product, unit)) return null
  const baseUnit = productBaseUnit(product)
  if (unit === baseUnit) return 1
  if (unit === 'piece' || unit === 'kg') return null
  return productFactors(product)[unit] ?? null
}

/** Minimum allowed sale price for one selected unit (base cost × factor). */
export function productUnitCostFloor(
  product: ProductSummary,
  unit: ProductUnit,
): number {
  const factor = productUnitFactor(product, unit) ?? 1
  return (product.costUsdCents ?? 0) * factor
}

/** Default selling/purchasing unit for a product when it is valid. */
export function defaultProductUnit(product: ProductSummary): ProductUnit {
  return isProductUnitAllowed(product, product.unit) ? product.unit : productBaseUnit(product)
}

/** Maximum whole units sellable from current on-hand stock. */
export function maxQtyInUnit(product: ProductSummary, unit: ProductUnit): number {
  const factor = productUnitFactor(product, unit) ?? 1
  if (factor <= 0 || product.onHand <= 0) return 0
  return Math.floor(product.onHand / factor)
}

