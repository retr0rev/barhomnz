import { describe, expect, it } from 'vitest'
import {
  computePurchaseStockDeltas,
  resolvePaymentStatus,
  resolveReceivedAt,
} from '../../server/api/_lib/purchases'

describe('computePurchaseStockDeltas', () => {
  it('aggregates per-product deltas across added, removed and changed lines', () => {
    const deltas = computePurchaseStockDeltas(
      [
        { productId: 1, qty: 2 },
        { productId: 2, qty: 1 },
      ],
      [
        { productId: 1, qty: 3 },
        { productId: 3, qty: 1 },
      ],
    )
    expect(deltas).toEqual([
      { productId: 1, delta: 1, oldQty: 2, newQty: 3 },
      { productId: 2, delta: -1, oldQty: 1, newQty: 0 },
      { productId: 3, delta: 1, oldQty: 0, newQty: 1 },
    ])
  })

  it('merges duplicate product lines on the same invoice', () => {
    const deltas = computePurchaseStockDeltas(
      [{ productId: 1, qty: 2 }, { productId: 1, qty: 1 }],
      [{ productId: 1, qty: 1 }, { productId: 1, qty: 2 }],
    )
    expect(deltas).toEqual([])
  })

  it('returns an empty list when nothing changed', () => {
    expect(computePurchaseStockDeltas([{ productId: 1, qty: 2 }], [{ productId: 1, qty: 2 }])).toEqual(
      [],
    )
  })
})

describe('resolveReceivedAt', () => {
  const tz = 'Asia/Damascus'
  const now = new Date('2026-12-16T12:00:00Z')

  it('preserves the exact existing timestamp when the edited date is unchanged', () => {
    const existing = '2026-12-01T05:00:00.000Z'
    expect(resolveReceivedAt(tz, now, '2026-12-01', existing)).toBe(existing)
  })

  it('keeps the original local time-of-day when the date changes', () => {
    // 2026-12-01T05:00Z is 08:00 in Asia/Damascus (UTC+3 in December).
    const changed = resolveReceivedAt(tz, now, '2026-12-10', '2026-12-01T05:00:00.000Z')
    expect(changed).toBe('2026-12-10T05:00:00.000Z')
  })

  it('returns the existing timestamp when editing without a date', () => {
    expect(resolveReceivedAt(tz, now, undefined, '2026-12-01T05:00:00.000Z')).toBe(
      '2026-12-01T05:00:00.000Z',
    )
    expect(resolveReceivedAt(tz, now, undefined, undefined)).toBe(now.toISOString())
  })
})

describe('resolvePaymentStatus', () => {
  it('derives unpaid, partial and paid from totals', () => {
    expect(resolvePaymentStatus(10000, 0)).toBe('unpaid')
    expect(resolvePaymentStatus(10000, 1)).toBe('partial')
    expect(resolvePaymentStatus(10000, 9999)).toBe('partial')
    expect(resolvePaymentStatus(10000, 10000)).toBe('paid')
    expect(resolvePaymentStatus(0, 0)).toBe('paid')
  })
})
