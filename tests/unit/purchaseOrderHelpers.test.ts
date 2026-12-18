import { describe, expect, it } from 'vitest';
import {
  determineReceivedStatus,
  formatPurchaseOrderNo,
  purchaseOrderReceiptKey,
  validateReceiveLines,
} from '../../server/api/_lib/purchaseOrders';

describe('formatPurchaseOrderNo', () => {
  it('formats PO-YYYYMMDD with a 4-digit minimum id', () => {
    expect(formatPurchaseOrderNo('2026-12-18', 1)).toBe('PO-20261218-0001');
    expect(formatPurchaseOrderNo('2026-12-18', 42)).toBe('PO-20261218-0042');
    expect(formatPurchaseOrderNo('2026-12-18', 12345)).toBe('PO-20261218-12345');
  });

  it('rejects malformed inputs', () => {
    expect(() => formatPurchaseOrderNo('2026-12', 1)).toThrow();
    expect(() => formatPurchaseOrderNo('2026-12-18', 0)).toThrow();
  });
});

describe('purchaseOrderReceiptKey', () => {
  it('derives a unique key per request and purchase order', () => {
    expect(purchaseOrderReceiptKey('recv-1', 7)).toBe('recv-1:po-7');
    expect(purchaseOrderReceiptKey('recv-1', 8)).not.toBe(
      purchaseOrderReceiptKey('recv-1', 7),
    );
  });
});

describe('validateReceiveLines', () => {
  const items = [
    { id: 11, productId: 1, qty: 5, qtyReceived: 1 },
    { id: 12, productId: 2, qty: 3, qtyReceived: 3 },
  ];

  it('accepts partial quantities and ignores zero rows', () => {
    const result = validateReceiveLines(items, [
      { purchaseOrderItemId: 11, qty: 2 },
      { purchaseOrderItemId: 12, qty: 0 },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lines).toHaveLength(1);
      expect(result.lines[0].item.id).toBe(11);
      expect(result.lines[0].qty).toBe(2);
    }
  });

  it('aggregates duplicate item ids', () => {
    const result = validateReceiveLines(items, [
      { purchaseOrderItemId: 11, qty: 2 },
      { purchaseOrderItemId: 11, qty: 2 },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.lines[0].qty).toBe(4);
    }
  });

  it('rejects quantities above the remaining amount', () => {
    const result = validateReceiveLines(items, [
      { purchaseOrderItemId: 11, qty: 5 },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PO_RECEIVE_EXCEEDS');
      expect(result.details).toEqual({
        purchaseOrderItemId: 11,
        remaining: 4,
        requested: 5,
      });
    }
  });

  it('rejects unknown item ids', () => {
    const result = validateReceiveLines(items, [
      { purchaseOrderItemId: 99, qty: 1 },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_PURCHASE_ORDER');
  });

  it('rejects an all-zero request', () => {
    const result = validateReceiveLines(items, [
      { purchaseOrderItemId: 11, qty: 0 },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PO_NOTHING_RECEIVED');
  });
});

describe('determineReceivedStatus', () => {
  it('returns received only when every line is complete', () => {
    expect(
      determineReceivedStatus([
        { qty: 5, qtyReceived: 5 },
        { qty: 3, qtyReceived: 3 },
      ]),
    ).toBe('received');
    expect(
      determineReceivedStatus([
        { qty: 5, qtyReceived: 4 },
        { qty: 3, qtyReceived: 3 },
      ]),
    ).toBe('partial');
    expect(determineReceivedStatus([])).toBe('partial');
  });
});
