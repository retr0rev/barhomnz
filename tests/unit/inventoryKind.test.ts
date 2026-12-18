import { describe, expect, it } from 'vitest';
import {
  STOCK_MOVEMENT_KINDS,
  effectiveLowStockThreshold,
  movementKind,
} from '../../server/api/_lib/inventory';

describe('movementKind', () => {
  it('maps direct stock movement types', () => {
    expect(movementKind('sale', null)).toBe('sale');
    expect(movementKind('refund', null)).toBe('return');
    expect(movementKind('purchase', null)).toBe('purchase');
    expect(movementKind('purchase', 'purchase edit')).toBe('purchase');
  });

  it('maps adjustment reasons to display kinds', () => {
    expect(movementKind('adjustment', 'damage')).toBe('damage');
    expect(movementKind('adjustment', 'loss')).toBe('damage');
    expect(movementKind('adjustment', 'opening')).toBe('opening');
    expect(movementKind('adjustment', 'count_correction')).toBe('adjustment');
    expect(movementKind('adjustment', 'return_to_supplier')).toBe('other');
    expect(movementKind('adjustment', 'other')).toBe('adjustment');
    expect(movementKind('adjustment', null)).toBe('adjustment');
    expect(movementKind('adjustment', 'something_else')).toBe('adjustment');
  });

  it('covers every documented kind', () => {
    expect([...STOCK_MOVEMENT_KINDS]).toEqual([
      'sale',
      'return',
      'purchase',
      'adjustment',
      'damage',
      'opening',
      'other',
    ]);
  });
});

describe('effectiveLowStockThreshold', () => {
  it('uses the product override when set (including 0)', () => {
    expect(effectiveLowStockThreshold(3, 5, 2)).toBe(3);
    expect(effectiveLowStockThreshold(0, 5, 2)).toBe(0);
  });

  it('falls back to reorder point, then global threshold', () => {
    expect(effectiveLowStockThreshold(null, 5, 2)).toBe(5);
    expect(effectiveLowStockThreshold(undefined, 0, 4)).toBe(4);
    expect(effectiveLowStockThreshold(null, 0, 0)).toBe(0);
  });
});
