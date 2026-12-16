/**
 * Pure multi-unit conversion helpers (1.5).
 *
 * Inventory is stored in a product's base unit: `piece` for count goods and
 * `kg` for kilogram products. Secondary units carry an integer factor to the
 * base unit; the base unit itself always has factor 1.
 */
import type { BaseUnit, ProductUnit, SecondaryUnit } from '../../../shared/types';

export const SECONDARY_UNIT_KEYS: readonly SecondaryUnit[] = [
  'dozen',
  'set',
  'pack',
  'carton',
];

export const DEFAULT_UNIT_FACTORS: Record<SecondaryUnit, number> = {
  dozen: 12,
  set: 1,
  pack: 1,
  carton: 1,
};

/** Parse the four global `unit_factor_*` settings with safe defaults. */
export function factorsFromSettings(
  values: Record<string, string | undefined>,
): Record<SecondaryUnit, number> {
  const result = { ...DEFAULT_UNIT_FACTORS };
  for (const unit of SECONDARY_UNIT_KEYS) {
    const raw = (values[`unit_factor_${unit}`] ?? '').trim();
    if (!/^\d+$/.test(raw)) continue;
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0 && value <= 1_000_000) {
      result[unit] = value;
    }
  }
  return result;
}

/** The base unit implied by a product's creation unit. */
export function baseUnitFor(unit: ProductUnit): BaseUnit {
  return unit === 'kg' ? 'kg' : 'piece';
}

/** Whether a selling/purchasing unit is valid for a product's base unit. */
export function isUnitAllowed(baseUnit: BaseUnit, unit: ProductUnit): boolean {
  return baseUnit === 'kg' ? unit === 'kg' : unit !== 'kg';
}

/**
 * Factor of `unit` relative to `baseUnit`, or null when the unit is not
 * allowed for this product. The base unit is always 1.
 */
export function factorForUnit(
  baseUnit: BaseUnit,
  unit: ProductUnit,
  factors: Partial<Record<SecondaryUnit, number>>,
): number | null {
  if (!isUnitAllowed(baseUnit, unit)) return null;
  if (unit === baseUnit) return 1;
  if (unit === 'piece' || unit === 'kg') return null;
  const factor = factors[unit];
  return typeof factor === 'number' && Number.isSafeInteger(factor) && factor > 0
    ? factor
    : null;
}

/** Safe product of a base cost and a unit factor (cost of one selling unit). */
export function unitCostFloor(baseCostUsdCents: number, factor: number): number {
  const value = baseCostUsdCents * factor;
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('unit cost exceeds the safe integer range');
  }
  return value;
}

/**
 * Cost per base unit from a purchase line total, rounded UP to the cent so
 * selling at the same unit price can never dip below cost through rounding.
 */
export function baseCostCeil(totalCostUsdCents: number, baseQty: number): number {
  if (baseQty <= 0) return 0;
  return Math.ceil(totalCostUsdCents / baseQty);
}

/**
 * Effective secondary-unit factors for a set of products: global settings
 * defaults merged with per-product `product_units` overrides (1.5).
 */
export async function loadProductFactors(
  db: DatabaseHandle,
  productIds: number[],
): Promise<{ global: Record<SecondaryUnit, number>; byProduct: Map<number, Record<SecondaryUnit, number>> }> {
  const { results: settingRows } = await db
    .prepare(
      `SELECT key, value FROM settings
        WHERE key IN ('unit_factor_dozen', 'unit_factor_set',
                      'unit_factor_pack', 'unit_factor_carton')`,
    )
    .bind()
    .all<{ key: string; value: string }>();
  const settingValues: Record<string, string> = {};
  for (const row of settingRows) settingValues[row.key] = row.value;
  const global = factorsFromSettings(settingValues);

  const byProduct = new Map<number, Record<SecondaryUnit, number>>();
  for (const id of productIds) byProduct.set(id, { ...global });

  for (let index = 0; index < productIds.length; index += 90) {
    const chunk = productIds.slice(index, index + 90);
    const placeholders = chunk.map(() => '?').join(', ');
    const { results } = await db
      .prepare(
        `SELECT product_id, unit, factor FROM product_units
          WHERE product_id IN (${placeholders})`,
      )
      .bind(...chunk)
      .all<{ product_id: number; unit: SecondaryUnit; factor: number }>();
    for (const row of results) {
      const current = byProduct.get(row.product_id);
      if (current && (SECONDARY_UNIT_KEYS as readonly string[]).includes(row.unit)) {
        current[row.unit] = row.factor;
      }
    }
  }
  return { global, byProduct };
}

/** List the allowed units of a product with their effective factors. */
export function unitOptions(
  baseUnit: BaseUnit,
  factors: Partial<Record<SecondaryUnit, number>>,
): Array<{ unit: ProductUnit; factor: number }> {
  if (baseUnit === 'kg') return [{ unit: 'kg', factor: 1 }];
  const options: Array<{ unit: ProductUnit; factor: number }> = [{ unit: 'piece', factor: 1 }];
  for (const unit of SECONDARY_UNIT_KEYS) {
    const factor = factorForUnit(baseUnit, unit, factors);
    if (factor !== null) options.push({ unit, factor });
  }
  return options;
}
