/** Pure inventory helpers shared by the KPIs and movement-ledger endpoints. */
import type { StockMovementKind } from '../../../shared/types';

export const STOCK_MOVEMENT_KINDS: readonly StockMovementKind[] = [
  'sale',
  'return',
  'purchase',
  'adjustment',
  'damage',
  'opening',
  'other',
];

/**
 * Map a raw `inventory_movements` row to the v2 display kind:
 * - `sale` → sale, `refund` → return, `purchase` → purchase (edit rows stay
 *   purchase);
 * - `adjustment` reasons: damage/loss → damage, opening → opening,
 *   count_correction → adjustment, return_to_supplier → other, default
 *   adjustment.
 */
export function movementKind(
  rawType: string,
  reason: string | null | undefined,
): StockMovementKind {
  const type = (rawType ?? '').trim();
  if (type === 'sale') return 'sale';
  if (type === 'refund') return 'return';
  if (type === 'purchase') return 'purchase';
  if (type === 'adjustment') {
    const normalized = (reason ?? '').trim();
    if (normalized === 'damage') return 'damage';
    if (normalized === 'opening') return 'opening';
    if (normalized === 'count_correction') return 'adjustment';
    if (normalized === 'loss') return 'damage';
    if (normalized === 'return_to_supplier') return 'other';
    return 'adjustment';
  }
  return 'adjustment';
}

/**
 * Effective low-stock threshold for one product (SCHEMA.md):
 * `product.lowStockThreshold ?? (reorderPoint > 0 ? reorderPoint : global)`.
 */
export function effectiveLowStockThreshold(
  lowStockThreshold: number | null | undefined,
  reorderPoint: number,
  globalThreshold: number,
): number {
  if (lowStockThreshold !== null && lowStockThreshold !== undefined) {
    return lowStockThreshold;
  }
  if (reorderPoint > 0) return reorderPoint;
  return globalThreshold >= 0 ? globalThreshold : 0;
}
